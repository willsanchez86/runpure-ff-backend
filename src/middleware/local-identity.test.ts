/** Local test identity: every way in except the one test account is closed (planning spec ff-mcp-and-agent-spec
 * §5, MA-18). No database and no Firebase. REMOVED IN PHASE 6 with local-identity.ts. */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type Request, type Response } from 'express';
import type { AppUser } from '../modules/account/model/user.model.js';
import { createAuthenticate, InvalidTokenError } from './auth.js';
import { authenticateLocal, readLocalIdentitySettings, verifyLocalToken, LOCAL_AUDIENCE, LOCAL_ISSUER } from './local-identity.js';

const SECRET = 'test-only-secret-0123456789-abcdefghij';
const SETTINGS = { secret: SECRET, testUserId: 'zv-test' };
const NOW = Math.floor(Date.now() / 1000);
const ACCOUNTS: Record<string, AppUser> = {
  'zv-test': { id: 'zv-test', isOperator: false },
  'zv-owner': { id: 'zv-owner', isOperator: false },
  'zv-operator': { id: 'zv-operator', isOperator: true },
};

const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

/** Signs a token; every part can be overridden. */
function token(claims: Record<string, unknown> = {}, { secret = SECRET, header = { alg: 'HS256', typ: 'JWT' } as unknown } = {}): string {
  const body = `${encode(header)}.${encode({ iss: LOCAL_ISSUER, aud: LOCAL_AUDIENCE, sub: 'zv-test', iat: NOW, exp: NOW + 120, ...claims })}`;
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}

let server: Server;
let base: string;
let firebaseChecks = 0;

/** A host whose /whoami answers with the account the middleware chose. */
function mount(app: express.Express, path: string, settings: typeof SETTINGS | null): void {
  app.use(path, createAuthenticate({
    authDisabled: false,
    verifyToken: (given) => {
      firebaseChecks += 1;
      return given === 'firebase-ok' ? Promise.resolve({ uid: 'zv-owner', authTime: 1 }) : Promise.reject(new InvalidTokenError());
    },
    findAccount: (uid) => Promise.resolve(ACCOUNTS[uid]),
    localIdentity: settings,
  }), (req: Request, res: Response) => void res.json({ id: req.user?.id }));
}

before(async () => {
  const app = express();
  mount(app, '/on', SETTINGS);
  mount(app, '/off', null);
  mount(app, '/operator', { secret: SECRET, testUserId: 'zv-operator' });
  mount(app, '/missing', { secret: SECRET, testUserId: 'zv-missing' });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});
after(() => {
  server.close();
});

const call = async (path: string, bearer: string): Promise<[number, unknown]> => {
  const response = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${bearer}` } });
  return [response.status, ((await response.json()) as { id?: string }).id];
};

test('the configured test account is accepted, and nothing else about the request can change it', async () => {
  assert.deepEqual(await call('/on', token()), [200, 'zv-test']);
});

test('every other token is refused and never reaches the Firebase check', async () => {
  firebaseChecks = 0;
  const refused: Record<string, string> = {
    'another account': token({ sub: 'zv-owner' }),
    'no account': token({ sub: undefined }),
    'wrong audience': token({ aud: 'runpure-ff-ai-mcp' }),
    expired: token({ iat: NOW - 200, exp: NOW - 1 }),
    'lives too long': token({ exp: NOW + 301 }),
    'issued in the future': token({ iat: NOW + 60, exp: NOW + 120 }),
    'no expiry': token({ exp: undefined }),
    'expiry as text': token({ exp: String(NOW + 60) }),
    'wrong secret': token({}, { secret: `${SECRET}x` }),
    'unsigned (alg none)': `${encode({ alg: 'none' })}.${encode({ iss: LOCAL_ISSUER, aud: LOCAL_AUDIENCE, sub: 'zv-test', iat: NOW, exp: NOW + 60 })}.`,
    'signed, but another algorithm named': token({}, { header: { alg: 'none' } }),
    'payload swapped': token().replace(/\.[^.]+\./, `.${encode({ iss: LOCAL_ISSUER, aud: LOCAL_AUDIENCE, sub: 'zv-owner', iat: NOW, exp: NOW + 60 })}.`),
    'extra part': `${token()}.x`,
  };
  for (const [name, bearer] of Object.entries(refused)) assert.deepEqual(await call('/on', bearer), [401, undefined], name);
  assert.equal(firebaseChecks, 0);
});

test('off, an operator, or a missing account: refused', async () => {
  assert.deepEqual(await call('/off', token()), [401, undefined]);
  assert.deepEqual(await call('/operator', token({ sub: 'zv-operator' })), [401, undefined]);
  assert.deepEqual(await call('/missing', token({ sub: 'zv-missing' })), [401, undefined]);
});

test('Firebase requests are unaffected, on or off', async () => {
  for (const path of ['/on', '/off']) {
    assert.deepEqual(await call(path, 'firebase-ok'), [200, 'zv-owner']);
    assert.deepEqual(await call(path, 'anything-else'), [401, undefined]);
    // claiming another issuer sends it to Firebase, which refuses it
    assert.deepEqual(await call(path, token({ iss: 'https://securetoken.google.com/x' })), [401, undefined]);
  }
});

test('a request from another machine is refused', async () => {
  const remote = { socket: { remoteAddress: '192.168.1.20' } } as Request;
  assert.equal(await authenticateLocal(SETTINGS, remote, token(), (uid) => Promise.resolve(ACCOUNTS[uid])), null);
  assert.ok(verifyLocalToken(SETTINGS, token(), NOW));
});

test('unsafe settings stop the server from starting; off is the default', () => {
  const safe = { LOCAL_MCP_IDENTITY: 'true', LOCAL_MCP_SECRET: SECRET, LOCAL_MCP_TEST_USER: 'zv-test' };
  assert.equal(readLocalIdentitySettings({}), null);
  assert.equal(readLocalIdentitySettings({ ...safe, LOCAL_MCP_IDENTITY: '1' }), null);
  assert.deepEqual(readLocalIdentitySettings(safe), SETTINGS);
  for (const unsafe of [{ NODE_ENV: 'production' }, { AUTH_MODE: 'disabled' }, { LOCAL_MCP_SECRET: 'short' }, { LOCAL_MCP_SECRET: undefined }, { LOCAL_MCP_TEST_USER: '' }]) {
    assert.throws(() => readLocalIdentitySettings({ ...safe, ...unsafe }), JSON.stringify(unsafe));
  }
});
