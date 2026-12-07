/**
 * Sign-in over HTTP: token check, account gate, signIn (ADR-0040 to ADR-0042; accounts spec §8).
 * Tokens are faked; the database is the test database. Uses uids zz-*, removed afterwards.
 */
import test, { after, before, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express, { type Request, type Response } from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import { createGraphQLServer } from '../../graphql/server.js';
import { createAuthenticate, InvalidTokenError } from '../../middleware/auth.js';
import { closePool, getPool } from '../../db/pool.js';
import { findUser } from './model/user.model.js';
import { signIn } from './service/sign-in.service.js';

const testUrl = process.env.TEST_DATABASE_URL;
const onTestDb = Boolean(testUrl) && process.env.DATABASE_URL === testUrl;
const AUTH_TIME = 1_790_000_000;

describe('sign-in', { skip: onTestDb ? false : 'set DATABASE_URL=TEST_DATABASE_URL to run' }, () => {
  let server: Server;
  let url: string;

  const count = async (table: 'users' | 'user_logins'): Promise<number> => {
    const [rows] = await getPool().query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id LIKE 'zz-%'`);
    return Number(rows[0]!.n);
  };
  const clean = async (): Promise<void> => void (await getPool().query("DELETE FROM users WHERE user_id LIKE 'zz-%'"));
  const send = async (query: string, token?: string): Promise<{ status: number; body: any }> => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ query }),
    });
    return { status: res.status, body: await res.json() };
  };

  before(async () => {
    const app = express();
    const yoga = createGraphQLServer({ allowArbitraryOperations: true });
    const authenticate = createAuthenticate({
      authDisabled: false,
      verifyToken: (token) => (token.startsWith('zz-') ? Promise.resolve({ uid: token, authTime: AUTH_TIME }) : Promise.reject(new InvalidTokenError())),
      findAccount: (uid) => findUser(getPool(), uid),
    });
    app.use(yoga.graphqlEndpoint, authenticate, async (req: Request, res: Response) => {
      await yoga(req, res);
    });
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}${yoga.graphqlEndpoint}`;
  });
  beforeEach(clean);
  after(async () => {
    server.close();
    await clean();
    await closePool();
  });

  test('the first sign-in adds one account and one login; a new sign-in adds only a login', async () => {
    const first = await send('mutation { signIn { id isOperator } }', 'zz-a');
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual(first.body.data.signIn, { id: 'zz-a', isOperator: false });
    await signIn(getPool(), { uid: 'zz-a', authTime: AUTH_TIME + 60 });
    assert.deepEqual([await count('users'), await count('user_logins')], [1, 2]);
    const [rows] = await getPool().query<RowDataPacket[]>("SELECT signed_in_at FROM user_logins WHERE user_id = 'zz-a' ORDER BY signed_in_at");
    assert.equal((rows[0]!.signed_in_at as Date).getTime(), AUTH_TIME * 1000);
  });

  test('the same sign-in sent 8 times at once leaves one account and one login', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => send('mutation { signIn { id } }', 'zz-b')));
    assert.ok(results.every((result) => result.status === 200), JSON.stringify(results.map((result) => result.body)));
    assert.deepEqual([await count('users'), await count('user_logins')], [1, 1]);
  });

  test('a failed login insert leaves no account', async () => {
    await assert.rejects(signIn(getPool(), { uid: 'zz-c', authTime: Number.NaN }));
    assert.deepEqual([await count('users'), await count('user_logins')], [0, 0]);
  });

  test('with no account, only signIn runs', async () => {
    const stored = readdirSync('persisted/operator').map((file) => readFileSync(`persisted/operator/${file}`, 'utf8'));
    const crafted = [
      '{ me { id } }',
      'query signIn { me { id } }',
      '{ __schema { types { name } } }',
      'mutation { signIn { id } disconnectPlatform(connectionId: "1") { id } }',
      'mutation { signIn: disconnectPlatform(connectionId: "1") { id } }',
      'mutation { ...f } fragment f on Mutation { signIn { id } }',
      'mutation { ... on Mutation { signIn { id } } }',
    ];
    for (const query of crafted) {
      const { status, body } = await send(query, 'zz-d');
      assert.equal(status, 403, `${query} -> ${JSON.stringify(body)}`);
      assert.equal(body.errors[0].extensions.code, 'ACCOUNT_REQUIRED');
    }
    for (const query of stored) {
      // variables are missing, so validation may refuse first; nothing may return data
      const { body } = await send(query, 'zz-d');
      assert.ok(body.errors?.length, query);
      assert.equal(body.data ?? null, null);
    }
    assert.deepEqual([await count('users'), await count('user_logins')], [0, 0]);
  });

  test('no token or a bad token is 401 and writes nothing', async () => {
    assert.equal((await send('mutation { signIn { id } }')).status, 401);
    assert.equal((await send('mutation { signIn { id } }', 'forged')).status, 401);
    assert.equal(await count('users'), 0);
  });

  test('a request cannot choose its ID or become an operator; SQL in a uid is plain text', async () => {
    const extra = await send('mutation { signIn(id: "zz-other", isOperator: true) { id } }', 'zz-e');
    assert.ok(extra.body.errors?.length);
    assert.equal(await count('users'), 0);
    const hostile = "zz-'; DROP TABLE users; --";
    const { body } = await send('mutation { signIn { id isOperator } }', hostile);
    assert.deepEqual(body.data.signIn, { id: hostile, isOperator: false });
  });

  test('a uid over 50 characters is refused, never cut short', async () => {
    const uid = `zz-${'x'.repeat(48)}`;
    const lines: string[] = [];
    const original = { log: console.log, warn: console.warn, error: console.error };
    const capture = (...parts: unknown[]): void => void lines.push(parts.map((part) => (part instanceof Error ? `${part.stack ?? ''}${JSON.stringify(part)}` : typeof part === 'string' ? part : JSON.stringify(part))).join(' '));
    Object.assign(console, { log: capture, warn: capture, error: capture });
    try {
      const { status, body } = await send('mutation { signIn { id } }', uid);
      assert.equal(status, 500);
      assert.equal(body.errors[0].extensions.code, 'SIGN_IN_FAILED');
    } finally {
      Object.assign(console, original);
    }
    assert.ok(lines.some((line) => line.includes('account.sign_in_failed')), lines.join('|'));
    assert.ok(!lines.some((line) => line.includes(uid)), 'the log must not hold the uid');
    assert.equal(await count('users'), 0);
  });

  test('with an account, other operations run', async () => {
    await send('mutation { signIn { id } }', 'zz-f');
    assert.deepEqual((await send('{ me { id } }', 'zz-f')).body.data, { me: { id: 'zz-f' } });
  });
});
