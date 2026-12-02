/** Firebase ID-token check in front of the GraphQL endpoint (ADR-0015, ADR-0040; ADR-0017 item 2). A local test
 * token (Phases 3 to 5 only) is recognized by its issuer and never reaches the Firebase check. */
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { applicationDefault, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { env } from '../config/env.js';
import { getPool } from '../db/pool.js';
import { findUser, type AppUser } from '../modules/account/model/user.model.js';
import { authenticateLocal, claimsLocalIssuer, type LocalIdentitySettings } from './local-identity.js';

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
  /** Local test identity; absent or null = off. Removed in Phase 6. */
  localIdentity?: LocalIdentitySettings | null;
}

const defaults: AuthDeps = {
  authDisabled: env.authDisabled,
  verifyToken: async (token) => {
    // Credentials come from GOOGLE_APPLICATION_CREDENTIALS, a key file outside the repo (ADR-0015).
    if (getApps().length === 0) initializeApp({ credential: applicationDefault() });
    const decoded = await getAuth().verifyIdToken(token);
    return { uid: decoded.uid, authTime: decoded.auth_time };
  },
  findAccount: (uid) => findUser(getPool(), uid),
  localIdentity: env.localIdentity,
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
      res.status(401).json({ error: 'missing bearer token' });
      return;
    }
    if (claimsLocalIssuer(match[1])) {
      const local = await authenticateLocal(deps.localIdentity ?? null, req, match[1], deps.findAccount);
      if (!local) {
        res.status(401).json({ error: 'invalid token' });
        return;
      }
      req.identity = local.identity;
      req.user = local.user;
      next();
      return;
    }
    try {
      req.identity = await deps.verifyToken(match[1]);
    } catch {
      res.status(401).json({ error: 'invalid token' });
      return;
    }
    req.user = await deps.findAccount(req.identity.uid);
    next();
  };
}
