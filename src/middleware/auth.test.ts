/** The token check's failure split (ADR-0015): a bad token is 401, a server fault is 500. No database and
 * no Firebase: every dependency is injected. */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type Request, type Response } from 'express';
import { FirebaseAuthError } from 'firebase-admin/auth';
import type { AppUser } from '../modules/account/model/user.model.js';
import { createAuthenticate, InvalidTokenError, isFirebaseTokenRejection, type AuthDeps } from './auth.js';
import { errorHandler } from './error-handler.js';

let server: Server;
let base: string;
let verifyCalls = 0;

/** Tokens the stub verifier knows; each one picks an outcome. */
const verifyToken: AuthDeps['verifyToken'] = (token) => {
  verifyCalls += 1;
  if (token === 'good' || token === 'good-lookup-fails') return Promise.resolve({ uid: token, authTime: 1 });
  if (token === 'server-down') return Promise.reject(new Error('FIREBASE_SERVICE_ACCOUNT is missing or is not valid JSON'));
  if (token === 'expired-secret-token') return Promise.reject(new InvalidTokenError(new Error('Firebase ID token has expired.')));
  return Promise.reject(new InvalidTokenError());
};

/** What the middleware wrote with console.warn during the last call(). */
let warnings: string[] = [];

/** The account lookup: one account, one lookup that fails like a database outage. */
const findAccount: AuthDeps['findAccount'] = (uid) => {
  if (uid === 'good-lookup-fails') return Promise.reject(new Error('connect ECONNREFUSED'));
  return Promise.resolve<AppUser>({ id: uid, isOperator: false });
};

before(async () => {
  const app = express();
  app.use('/whoami', createAuthenticate({ verifyToken, findAccount, localIdentity: null }), (req: Request, res: Response) => {
    res.json({ user: req.user?.id ?? null });
  });
  app.use(errorHandler);
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/whoami`;
});
after(() => void server.close());

/** Calls /whoami with an optional Authorization header, keeping the console quiet and collecting its warnings. */
async function call(authorization?: string): Promise<{ status: number; body: unknown }> {
  const original = { error: console.error, warn: console.warn };
  warnings = [];
  console.error = () => undefined;
  console.warn = (...parts: unknown[]) => void warnings.push(parts.map(String).join(' '));
  try {
    const res = await fetch(base, { headers: authorization ? { authorization } : {} });
    return { status: res.status, body: await res.json() };
  } finally {
    Object.assign(console, original);
  }
}

test('a good token goes on with the account', async () => {
  assert.deepEqual(await call('Bearer good'), { status: 200, body: { user: 'good' } });
});

test('no header, another scheme or an empty Bearer is 401 and never reaches the verifier', async () => {
  const before = verifyCalls;
  for (const header of [undefined, 'Basic abc', 'Bearer ', 'bearer good']) {
    assert.deepEqual(await call(header), { status: 401, body: { error: 'missing bearer token' } }, String(header));
  }
  assert.equal(verifyCalls, before);
});

test('a bad token is 401 with the same body whatever the reason', async () => {
  assert.deepEqual(await call('Bearer forged'), { status: 401, body: { error: 'invalid token' } });
});

test("a refused token logs Firebase's reason, never the token", async () => {
  assert.deepEqual(await call('Bearer expired-secret-token'), { status: 401, body: { error: 'invalid token' } });
  assert.deepEqual(warnings, ['Token refused: Firebase ID token has expired.']);
});

test('a missing token logs the method and path', async () => {
  await call();
  assert.deepEqual(warnings, ['Missing bearer token: GET /whoami']);
});

test('a verifier that cannot run is 500, not 401, and the body says nothing about why', async () => {
  assert.deepEqual(await call('Bearer server-down'), { status: 500, body: { error: 'internal error' } });
});

test('an account lookup that fails is 500', async () => {
  assert.deepEqual(await call('Bearer good-lookup-fails'), { status: 500, body: { error: 'internal error' } });
});

test('Firebase token errors count as bad tokens; other Firebase and non-Firebase errors do not', () => {
  for (const code of ['argument-error', 'id-token-expired', 'id-token-revoked', 'user-disabled', 'user-not-found']) {
    assert.equal(isFirebaseTokenRejection(new FirebaseAuthError({ code, message: code })), true, code);
  }
  for (const code of ['internal-error', 'invalid-credential']) {
    assert.equal(isFirebaseTokenRejection(new FirebaseAuthError({ code, message: code })), false, code);
  }
  assert.equal(isFirebaseTokenRejection(new Error('argument-error')), false);
  assert.equal(isFirebaseTokenRejection('argument-error'), false);
});
