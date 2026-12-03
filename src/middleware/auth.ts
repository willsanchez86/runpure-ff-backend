/** Firebase ID-token check in front of the GraphQL endpoint (ADR-0015, ADR-0040; ADR-0017 item 2). */
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { env } from '../config/env.js';
import { logEvent } from '../lib/log.js';
import { getPool } from '../db/pool.js';
import { findUser, type AppUser } from '../modules/account/model/user.model.js';

/** Who the verified token says is calling. */
export interface Identity {
  uid: string;
  /** When the person signed in, in seconds since 1970 (the token's auth_time). */
  authTime: number;
}

declare global {
  namespace Express {
    interface Request {
      /** Set for every verified token. */
      identity?: Identity;
      /** Set only when the caller has an account. */
      user?: AppUser;
    }
  }
}

/** The stand-in user of AUTH_MODE=disabled. It has no users row. */
export const LOCAL_DEV_USER: AppUser = { id: 'local-dev', isOperator: true };

/** What the middleware needs; tests pass their own, so none needs Firebase. */
export interface AuthDeps {
  authDisabled: boolean;
  verifyToken: (token: string) => Promise<Identity>;
  findAccount: (uid: string) => Promise<AppUser | undefined>;
}

/** Firebase uses one code for several refusals; its fixed wording tells them apart. */
const REFUSALS: [RegExp, string][] = [
  [/incorrect "(aud|iss)"/, 'wrong_firebase_project'],
  [/invalid signature/, 'bad_signature'],
  [/does not correspond to a known public key/, 'unknown_signing_key'],
  [/^Decoding |no "kid" claim|incorrect algorithm/, 'not_a_firebase_token'],
];

/** Why a token was refused, as fixed words safe to log: never the message, which quotes parts of the token. */
export function refusalFields(error: unknown): { code: string | null; reason: string } {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  const text = typeof message === 'string' ? message : '';
  return {
    code: typeof code === 'string' && /^[a-z]+\/[a-z-]{1,60}$/.test(code) ? code : null,
    reason: REFUSALS.find(([pattern]) => pattern.test(text))?.[1] ?? 'other',
  };
}

/** Starts Firebase from the service-account key. A failure is the server's fault, not the caller's, so it has its own event. */
function startFirebase(): void {
  if (getApps().length > 0) return;
  try {
    initializeApp({ credential: cert(env.firebaseServiceAccount()) });
  } catch (error) {
    logEvent('auth.firebase_setup_failed', { setting: 'FIREBASE_SERVICE_ACCOUNT', code: refusalFields(error).code }, 'error');
    throw error;
  }
}

const defaults: AuthDeps = {
  authDisabled: env.authDisabled,
  verifyToken: async (token) => {
    // The service-account key comes from the FIREBASE_SERVICE_ACCOUNT setting (ADR-0015).
    startFirebase();
    const decoded = await getAuth().verifyIdToken(token);
    return { uid: decoded.uid, authTime: decoded.auth_time };
  },
  findAccount: (uid) => findUser(getPool(), uid),
};

/**
 * Verifies the token, then looks up the account. No valid token: 401. No account: the request goes on
 * with no `user`, and the account gate allows only signIn (src/graphql/account-gate.ts).
 */
export function createAuthenticate(deps: AuthDeps = defaults): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (deps.authDisabled) {
      req.identity = { uid: LOCAL_DEV_USER.id, authTime: 0 };
      req.user = LOCAL_DEV_USER;
      next();
      return;
    }
    const match = /^Bearer (.+)$/.exec(req.get('authorization') ?? '');
    if (!match) {
      logEvent('auth.token_missing', {}, 'warn');
      res.status(401).json({ error: 'missing bearer token' });
      return;
    }
    try {
      req.identity = await deps.verifyToken(match[1]);
    } catch (error) {
      logEvent('auth.token_refused', refusalFields(error), 'warn');
      res.status(401).json({ error: 'invalid token' });
      return;
    }
    req.user = await deps.findAccount(req.identity.uid);
    next();
  };
}
