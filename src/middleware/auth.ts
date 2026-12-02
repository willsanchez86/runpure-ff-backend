/** Firebase ID-token check in front of the GraphQL endpoint (ADR-0015, ADR-0040; ADR-0017 item 2; accounts spec §4.2). */
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { applicationDefault, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { env } from '../config/env.js';
import { getPool } from '../db/pool.js';
import { logEvent } from '../lib/log.js';
import { findUser, LOCAL_DEV_USER, type AppUser, type Identity } from '../modules/account/model/user.model.js';
import { isBadToken } from './token-error.js';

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

/** What the middleware needs; tests pass their own, so none needs Firebase. */
export interface AuthDeps {
  /** Local development only: skip the token check (env.ts refuses it in production). */
  authDisabled: boolean;
  /** Rejects when the token is invalid or expired, or when it can't be checked (isBadToken tells which). */
  verifyToken: (token: string) => Promise<Identity>;
  /** Undefined when the uid has no account. */
  findAccount: (uid: string) => Promise<AppUser | undefined>;
}

/** Firebase and the database, as deployed. */
const defaults: AuthDeps = {
  authDisabled: env.authDisabled,
  verifyToken: async (token) => {
    // Credentials come from GOOGLE_APPLICATION_CREDENTIALS, a key file outside the repo (ADR-0015).
    if (getApps().length === 0) initializeApp({ credential: applicationDefault() });
    const decoded = await getAuth().verifyIdToken(token);
    return { uid: decoded.uid, authTime: decoded.auth_time };
  },
  findAccount: (uid) => findUser(getPool(), uid),
};

/**
 * Verifies the token, then looks up the account. No valid token: 401. The check itself or the lookup
 * failed: 500. No account: the request goes on with no `user`, and the account gate allows only signIn
 * (src/graphql/account-gate.ts).
 */
export function createAuthenticate(deps: AuthDeps = defaults): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    // a fixed user stands in for a verified sign-in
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
    try {
      req.identity = await deps.verifyToken(match[1]);
    } catch (error) {
      if (isBadToken(error, match[1])) {
        res.status(401).json({ error: 'invalid token' });
        return;
      }
      // our fault (credentials, project, key download): log only the code, never the message
      logEvent('auth.verify_failed', { code: (error as { code?: string } | undefined)?.code ?? null }, 'error');
      res.status(500).json({ error: 'internal error' });
      return;
    }
    try {
      req.user = await deps.findAccount(req.identity.uid);
    } catch (error) {
      // a database error carries the SQL, and so the uid: log only its number (accounts spec §4.3)
      logEvent('account.lookup_failed', { errno: (error as { errno?: number }).errno ?? null }, 'error');
      res.status(500).json({ error: 'internal error' });
      return;
    }
    next();
  };
}
