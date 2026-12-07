/** Firebase ID-token check in front of the GraphQL endpoint (ADR-0015, ADR-0040; ADR-0017 item 2). A local test
 * token (Phases 3 to 5 only) is recognized by its issuer and never reaches the Firebase check. */
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { FirebaseAuthError, getAuth } from 'firebase-admin/auth';
import { env } from '../config/env.js';
import { getPool } from '../db/pool.js';
import { findUser, type AppUser } from '../modules/account/model/user.model.js';
import { authenticateLocal, claimsLocalIssuer, type LocalIdentitySettings } from './local-identity.js';

/**
 * Who is calling, as established by the middleware.
 *
 * Where the values come from depends on how the request got in:
 * - Firebase token: `uid` and `authTime` are the token's `uid` and `auth_time` claims.
 * - Local test token: `uid` is the configured test account, `authTime` is the token's `iat`.
 * - AUTH_MODE=disabled: `uid` is `'local-dev'`, `authTime` is 0.
 */
export interface Identity {
  /** Firebase UID: the same id across sessions and sign-in providers. The users table's `user_id`. */
  uid: string;
  /**
   * When the person signed in, in seconds since 1970. For a Firebase token this is the original sign-in
   * time, which stays the same when Firebase refreshes the token. sign-in.service.ts stores it as the
   * login time.
   */
  authTime: number;
}

declare global {
  namespace Express {
    interface Request {
      /** Set on every request the middleware lets through. */
      identity?: Identity;
      /**
       * The caller's account: the users row for `identity.uid`, or LOCAL_DEV_USER under AUTH_MODE=disabled.
       * Undefined when the caller has a valid token but no users row yet; the account gate then allows
       * only signIn (src/graphql/account-gate.ts).
       */
      user?: AppUser;
    }
  }
}

/**
 * The user every request becomes under AUTH_MODE=disabled. It has no users row. Services that write
 * per-user data (watch list, platform connections) refuse it with ACCOUNT_REQUIRED; signIn returns it
 * without writing.
 */
export const LOCAL_DEV_USER: AppUser = { id: 'local-dev', isOperator: true };

/**
 * Thrown by `AuthDeps.verifyToken` when the token is bad: malformed, wrongly signed, expired or revoked.
 * The middleware answers 401 for this error and 500 for any other.
 */
export class InvalidTokenError extends Error {
  /** Builds the error with the fixed message `'invalid token'`. */
  constructor() {
    super('invalid token');
    this.name = 'InvalidTokenError';
  }
}

/**
 * The firebase-admin error codes that mean the token is bad.
 *
 * - `argument-error`: malformed token, wrong signature, algorithm, audience, issuer or subject. firebase-admin
 *   also uses this code when it cannot fetch Google's public keys, so that failure lands here too.
 * - `id-token-expired`: past its `exp`.
 * - `id-token-revoked`, `user-disabled`, `user-not-found`: thrown only when `verifyIdToken` checks revocation,
 *   which it does with `checkRevoked` true (this file leaves it false) or against the Auth emulator.
 */
const TOKEN_REJECTION_CODES = ['argument-error', 'id-token-expired', 'id-token-revoked', 'user-disabled', 'user-not-found'];

/**
 * Tells whether a `verifyIdToken` failure is a bad token.
 *
 * @param error - Whatever `verifyIdToken` rejected with.
 * @returns True for a FirebaseAuthError with one of TOKEN_REJECTION_CODES; false for any other Firebase error
 *   (such as `internal-error` or `invalid-credential`) and for anything that is not a FirebaseAuthError.
 */
export function isFirebaseTokenRejection(error: unknown): boolean {
  if (!(error instanceof FirebaseAuthError)) return false;
  // hasCode matches the code with or without its "auth/" prefix.
  return TOKEN_REJECTION_CODES.some((code) => error.hasCode(code));
}

/** The middleware's dependencies. Production uses `defaults` below; tests pass their own. */
export interface AuthDeps {
  /** True under AUTH_MODE=disabled: every request becomes LOCAL_DEV_USER without a token. */
  authDisabled: boolean;
  /** Checks a Firebase ID token and returns who it names. Rejects with InvalidTokenError when the token is bad. */
  verifyToken: (token: string) => Promise<Identity>;
  /** Returns the account for a UID, or undefined when there is no users row. */
  findAccount: (uid: string) => Promise<AppUser | undefined>;
  /** Local test identity; absent or null = off. Removed in Phase 6. */
  localIdentity?: LocalIdentitySettings | null;
}

/** Production dependencies: Firebase Admin SDK and the database pool. */
const defaults: AuthDeps = {
  authDisabled: env.authDisabled,
  verifyToken: async (token) => {
    // Starts the Firebase app on the first call. The key comes from FIREBASE_SERVICE_ACCOUNT (ADR-0015);
    // a missing or malformed key throws here, outside the try below, so it is not turned into InvalidTokenError.
    if (getApps().length === 0) initializeApp({ credential: cert(env.firebaseServiceAccount()) });
    try {
      // Checks the signature against Google's public keys, the expiry, the algorithm (RS256), that the
      // audience and issuer are this Firebase project, and that the subject (the UID) is present.
      // Revocation is not checked outside the Auth emulator. Throws a FirebaseAuthError on any failure.
      const decoded = await getAuth().verifyIdToken(token);
      return { uid: decoded.uid, authTime: decoded.auth_time };
    } catch (error) {
      // A bad token becomes InvalidTokenError; any other error is passed on unchanged.
      if (isFirebaseTokenRejection(error)) throw new InvalidTokenError();
      throw error;
    }
  },
  // Reads user_id and is_operator from users by primary key; undefined when there is no row.
  findAccount: (uid) => findUser(getPool(), uid),
  localIdentity: env.localIdentity,
};

/**
 * Builds the authentication middleware.
 *
 * On success it sets `req.identity` and, when the caller has an account, `req.user`, then calls `next()`.
 *
 * Responses it sends itself:
 * - 401 `{ error: 'missing bearer token' }`: the Authorization header is missing or is not `Bearer <token>`.
 * - 401 `{ error: 'invalid token' }`: the token failed verification, or a local token was refused.
 *
 * Any other failure (Firebase cannot be started, the account lookup fails) goes to errorHandler, which logs
 * it and answers 500 `{ error: 'internal error' }`.
 *
 * @param deps - Production dependencies by default; tests pass their own.
 * @returns The middleware mounted on the GraphQL route in src/routes/index.ts.
 */
export function createAuthenticate(deps: AuthDeps = defaults): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    // AUTH_MODE=disabled: no token is read; every request is LOCAL_DEV_USER.
    if (deps.authDisabled) {
      req.identity = { uid: LOCAL_DEV_USER.id, authTime: 0 };
      req.user = LOCAL_DEV_USER;
      next();
      return;
    }

    // Matches "Bearer <token>" exactly (case-sensitive scheme, one space); the token is everything after it.
    const bearerMatch = /^Bearer (.+)$/.exec(req.get('authorization') ?? '');
    if (!bearerMatch) {
      res.status(401).json({ error: 'missing bearer token' });
      return;
    }
    const token = bearerMatch[1];

    // claimsLocalIssuer reads the token's `iss` claim without verifying anything; true means the token says
    // it is a local test token. authenticateLocal then refuses it unless the feature is on, the request came
    // from this machine, the signature and claims check out, and the account exists and is not an operator.
    if (claimsLocalIssuer(token)) {
      const local = await authenticateLocal(deps.localIdentity ?? null, req, token, deps.findAccount);
      if (!local) {
        res.status(401).json({ error: 'invalid token' });
        return;
      }
      req.identity = local.identity;
      req.user = local.user;
      next();
      return;
    }

    // Firebase path. InvalidTokenError is answered 401 with the same body whatever the reason;
    // any other error goes to errorHandler.
    try {
      req.identity = await deps.verifyToken(token);
    } catch (error) {
      if (error instanceof InvalidTokenError) {
        res.status(401).json({ error: 'invalid token' });
        return;
      }
      next(error);
      return;
    }

    // Undefined when the caller has no users row yet. If the lookup rejects, Express 5 passes the
    // rejection to errorHandler.
    req.user = await deps.findAccount(req.identity.uid);
    next();
  };
}
