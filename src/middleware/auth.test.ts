/**
 * Bad token -> 401, our own fault -> 500 (accounts spec §4.2). Runs the real firebase-admin verifier offline:
 * tokens are signed with a key made here, and an HTTP agent that refuses connections stands in for the network.
 */
import test, { after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Agent } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import type { Request, Response } from 'express';
import { applicationDefault, cert, deleteApp, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { createAuthenticate } from './auth.js';
import { isBadToken } from './token-error.js';

const PROJECT = 'zz-project';
const UID = 'zz-secret-uid';
const ownKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const otherKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const nowSeconds = Math.floor(Date.now() / 1000);

/** One part of a token; text is used as it is. */
const encode = (value: unknown): string => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

/** A token like Firebase's, with the given parts changed. */
function makeToken(claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}, signer = ownKeys): string {
  const payload = {
    iss: `https://securetoken.google.com/${PROJECT}`,
    aud: PROJECT,
    sub: UID,
    auth_time: nowSeconds - 60,
    iat: nowSeconds - 60,
    exp: nowSeconds + 600,
    ...claims,
  };
  const signed = `${encode({ alg: 'RS256', typ: 'JWT', kid: 'zz-key', ...header })}.${encode(payload)}`;
  return `${signed}.${createSign('RSA-SHA256').update(signed).sign(signer.privateKey, 'base64url')}`;
}

/** An agent that never reaches the network: every connection is refused. */
class RefusingAgent extends Agent {
  override createConnection(): Duplex {
    throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  }
}

/** Runs the middleware on a token with the app's real verifier. */
async function authenticate(app: App, token: string): Promise<{ status: number | undefined; uid: string | undefined; logs: string }> {
  const logs: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  const capture = (...parts: unknown[]): void => void logs.push(parts.map(String).join(' '));
  let status: number | undefined;
  const response = {
    status: (code: number) => {
      status = code;
      return response;
    },
    json: () => response,
  } as unknown as Response;
  const request = { get: () => `Bearer ${token}` } as unknown as Request;
  const middleware = createAuthenticate({
    authDisabled: false,
    verifyToken: async (raw) => {
      const decoded = await getAuth(app).verifyIdToken(raw);
      return { uid: decoded.uid, authTime: decoded.auth_time };
    },
    findAccount: () => Promise.resolve(undefined),
  });
  Object.assign(console, { log: capture, warn: capture, error: capture });
  try {
    await middleware(request, response, () => undefined);
  } finally {
    Object.assign(console, original);
  }
  return { status, uid: request.identity?.uid, logs: logs.join('\n') };
}

/** An app whose key download is already done: its verifier holds our public key. */
function appWithKeys(): App {
  const app = initializeApp({ projectId: PROJECT, httpAgent: new RefusingAgent() }, 'with-keys');
  const { idTokenVerifier } = getAuth(app) as unknown as { idTokenVerifier: { signatureVerifier: { keyFetcher: object } } };
  Object.assign(idTokenVerifier.signatureVerifier.keyFetcher, {
    publicKeys: { 'zz-key': ownKeys.publicKey.export({ type: 'spki', format: 'pem' }) },
    publicKeysExpireAt: Date.now() + 600_000,
  });
  return app;
}

/** Runs `work` without any project or key-file setting of this machine. */
async function withEnv(values: Record<string, string>, work: () => Promise<void>): Promise<void> {
  const names = ['GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT', 'FIREBASE_CONFIG'];
  const saved = names.map((name) => [name, process.env[name]] as const);
  for (const name of names) delete process.env[name];
  Object.assign(process.env, values);
  try {
    await work();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

describe('token check: bad token or our fault', () => {
  const folder = mkdtempSync(join(tmpdir(), 'zz-auth-'));
  const keyed = appWithKeys();
  after(async () => {
    await Promise.all(getApps().map((app) => deleteApp(app)));
    rmSync(folder, { recursive: true });
  });

  /** Asserts our fault: 500, one log line holding the code only, nothing about the caller. */
  const assertOurFault = async (app: App, code: string | null): Promise<void> => {
    const token = makeToken();
    const { status, uid, logs } = await authenticate(app, token);
    assert.equal(status, 500, logs);
    assert.equal(uid, undefined);
    const line = JSON.parse(logs) as Record<string, unknown>;
    assert.deepEqual(Object.keys(line), ['ts', 'level', 'event', 'code']);
    assert.deepEqual([line.event, line.code], ['auth.verify_failed', code]);
    for (const secret of [UID, ...token.split('.')]) assert.ok(!logs.includes(secret));
  };

  test('a good token passes', async () => {
    const { status, uid } = await authenticate(keyed, makeToken());
    assert.deepEqual([status, uid], [undefined, UID]);
  });

  const [header, payload, signature] = makeToken().split('.') as [string, string, string];
  const badTokens: Record<string, string> = {
    'not a token': 'hello',
    'two parts': `${header}.${payload}`,
    'no signature': `${header}.${payload}.`,
    'header not JSON': `${encode('{oops')}.${payload}.${signature}`,
    'header null': `${encode('null')}.${payload}.${signature}`,
    'payload not JSON': `${header}.${encode('{oops')}.${signature}`,
    'payload null': `${header}.${encode('null')}.${signature}`,
    'no key id': makeToken({}, { kid: undefined }),
    'empty key id, other signature': makeToken({}, { kid: '' }, otherKeys),
    'legacy custom token without data': makeToken({ v: 0, d: null }, { alg: 'HS256', kid: undefined }),
    'wrong algorithm': makeToken({}, { alg: 'HS256' }),
    'unsigned algorithm': makeToken({}, { alg: 'none' }),
    'unknown key id': makeToken({}, { kid: 'zz-other' }),
    expired: makeToken({ exp: nowSeconds - 10 }),
    'not valid yet': makeToken({ nbf: nowSeconds + 600 }),
    'wrong audience': makeToken({ aud: 'zz-other' }),
    'wrong issuer': makeToken({ iss: 'https://securetoken.google.com/zz-other' }),
    'no subject': makeToken({ sub: undefined }),
    'empty subject': makeToken({ sub: '' }),
    'subject too long': makeToken({ sub: 'x'.repeat(129) }),
    'other signature': makeToken({}, {}, otherKeys),
    'changed payload': `${header}.${makeToken({ sub: 'zz-other' }).split('.')[1]!}.${signature}`,
  };
  for (const [name, token] of Object.entries(badTokens)) {
    test(`401: ${name}`, async () => {
      const { status, uid, logs } = await authenticate(keyed, token);
      assert.deepEqual([status, uid, logs], [401, undefined, '']);
    });
  }

  test('500: the Google key download fails (same error code as a bad token)', async () => {
    const app = initializeApp({ projectId: PROJECT, httpAgent: new RefusingAgent() }, 'no-keys');
    await assertOurFault(app, 'auth/argument-error');
    // the other download path in firebase-admin: an empty key id tries every key
    assert.equal((await authenticate(app, makeToken({}, { kid: '' }))).status, 500);
  });

  test('500: the key file is missing; a malformed token is still 401', () =>
    withEnv({ GOOGLE_APPLICATION_CREDENTIALS: join(folder, 'missing.json') }, async () => {
      const app = initializeApp({ credential: applicationDefault() }, 'missing-file');
      await assertOurFault(app, 'ENOENT');
      assert.equal((await authenticate(app, 'hello')).status, 401);
    }));

  test('500: no project id', () =>
    withEnv({}, async () => {
      // a credential of no known kind, so firebase-admin doesn't look for a project on the network
      const credential = { getAccessToken: () => Promise.reject(new Error('not used')) };
      await assertOurFault(initializeApp({ credential }, 'no-project'), 'auth/invalid-credential');
    }));

  test('an app or credential error, and any unknown error, is ours', () => {
    const token = makeToken();
    const thrownBy = (work: () => unknown): unknown => {
      try {
        work();
      } catch (error) {
        return error;
      }
      return assert.fail('expected an error');
    };
    writeFileSync(join(folder, 'broken.json'), '{oops');
    const fileError = thrownBy(() => cert(join(folder, 'broken.json')));
    const credentialError = thrownBy(() => cert({ projectId: PROJECT, clientEmail: 'zz@example.com', privateKey: 'broken' }));
    const appError = thrownBy(() => getAuth());
    assert.equal((fileError as { code?: string }).code, 'app/invalid-credential');
    assert.equal((credentialError as { code?: string }).code, 'app/invalid-credential');
    assert.equal((appError as { code?: string }).code, 'app/no-app');
    for (const error of [fileError, credentialError, appError, new SyntaxError('Unexpected token'), new Error('Firebase ID token has '), new TypeError('fetch failed'), 'text', undefined]) {
      assert.equal(isBadToken(error, token), false, String(error));
    }
  });
});
