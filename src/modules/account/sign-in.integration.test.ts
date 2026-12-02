/**
 * Sign-in over HTTP: token check, account gate, signIn (ADR-0040 to ADR-0042; accounts spec §8).
 * Tokens are faked; the database is the test database. Uses uids zz-*, removed afterwards.
 */
import test, { after, before, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express, { type Request, type Response } from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import { loadPersistedStore } from '../../graphql/persisted-store.js';
import { createGraphQLServer } from '../../graphql/server.js';
import { createAuthenticate, type AuthDeps } from '../../middleware/auth.js';
import { closePool, getPool } from '../../db/pool.js';
import { findUser, LOCAL_DEV_USER } from './model/user.model.js';
import { signIn } from './service/sign-in.service.js';

const testUrl = process.env.TEST_DATABASE_URL;
const onTestDb = Boolean(testUrl) && process.env.DATABASE_URL === testUrl;
const AUTH_TIME = 1_790_000_000;

/** Records everything written to the console while `work` runs. */
async function captureLogs(work: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  const asText = (part: unknown): string => {
    if (typeof part === 'string') return part;
    // an error's own fields (mysql2 puts the SQL there) are printed too, so they are checked too
    if (part instanceof Error) return `${part.stack ?? ''}${JSON.stringify(part)}`;
    return JSON.stringify(part);
  };
  const capture = (...parts: unknown[]): void => void lines.push(parts.map(asText).join(' '));
  Object.assign(console, { log: capture, warn: capture, error: capture });
  try {
    await work();
  } finally {
    Object.assign(console, original);
  }
  return lines;
}

describe('sign-in', { skip: onTestDb ? false : 'set DATABASE_URL=TEST_DATABASE_URL to run' }, () => {
  let server: Server;
  let url: string;
  // replaced by single tests; the rest use the test database and tokens that are their own uid
  const testDeps: AuthDeps = {
    authDisabled: false,
    verifyToken: (token) => (token.startsWith('zz-') ? Promise.resolve({ uid: token, authTime: AUTH_TIME }) : Promise.reject(new Error('bad'))),
    findAccount: (uid) => findUser(getPool(), uid),
  };
  let deps: AuthDeps = testDeps;

  const count = async (table: 'users' | 'user_logins'): Promise<number> => {
    const [rows] = await getPool().query<RowDataPacket[]>(`SELECT COUNT(*) AS total FROM ${table} WHERE user_id LIKE 'zz-%'`);
    return Number(rows[0]!.total);
  };
  const clean = async (): Promise<void> => void (await getPool().query("DELETE FROM users WHERE user_id LIKE 'zz-%'"));
  const send = async (query: string, token?: string, operationName?: string): Promise<{ status: number; body: any }> => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ query, operationName }),
    });
    return { status: res.status, body: await res.json() };
  };

  before(async () => {
    const app = express();
    const yoga = createGraphQLServer({ allowArbitraryOperations: true });
    app.use(yoga.graphqlEndpoint, (req, res, next) => createAuthenticate(deps)(req, res, next), async (req: Request, res: Response) => {
      await yoga(req, res);
    });
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}${yoga.graphqlEndpoint}`;
  });
  beforeEach(async () => {
    deps = testDeps;
    await clean();
  });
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
    const stored = [...loadPersistedStore().values()].filter((document) => !/\bsignIn\b/.test(document));
    assert.ok(stored.length > 10, 'the stored operations of both repos were read');
    const crafted = [
      '{ me { id } }',
      'query signIn { me { id } }',
      '{ __schema { types { name } } }',
      'mutation { signIn { id } disconnectPlatform(connectionId: "1") { id } }',
      'mutation { signIn: disconnectPlatform(connectionId: "1") { id } }',
      'mutation { ...signInFields } fragment signInFields on Mutation { signIn { id } }',
      'mutation { ... on Mutation { signIn { id } } }',
      'mutation { signIn { id } again: signIn { id } }',
    ];
    for (const query of [...crafted, ...stored]) {
      const { status, body } = await send(query, 'zz-d');
      assert.equal(status, 403, `${query} -> ${JSON.stringify(body)}`);
      assert.equal(body.errors[0].extensions.code, 'ACCOUNT_REQUIRED');
      assert.equal(body.data ?? null, null);
    }
    const twoOperations = await send('mutation First { signIn { id } } query Second { me { id } }', 'zz-d', 'First');
    assert.equal(twoOperations.status, 403);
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
    const lines = await captureLogs(async () => {
      const { status, body } = await send('mutation { signIn { id } }', uid);
      assert.equal(status, 500);
      assert.equal(body.errors[0].extensions.code, 'SIGN_IN_FAILED');
    });
    assert.ok(lines.some((line) => line.includes('account.sign_in_failed')), lines.join('|'));
    assert.ok(!lines.some((line) => line.includes(uid)), 'the log must not hold the uid');
    assert.equal(await count('users'), 0);
  });

  test('a failed account lookup is 500 and never logs the uid', async () => {
    const uid = 'zz-lookup';
    const sql = `SELECT user_id FROM users WHERE user_id = '${uid}'`;
    deps = { ...testDeps, findAccount: () => Promise.reject(Object.assign(new Error('lost'), { errno: 1205, sql })) };
    const lines = await captureLogs(async () => {
      assert.equal((await send('mutation { signIn { id } }', uid)).status, 500);
    });
    assert.ok(lines.some((line) => line.includes('account.lookup_failed') && line.includes('1205')), lines.join('|'));
    assert.ok(!lines.some((line) => line.includes(uid)), 'the log must not hold the uid');
    assert.equal(await count('users'), 0);
  });

  test('under the local bypass, signIn returns the stand-in user and writes nothing', async () => {
    deps = { ...testDeps, authDisabled: true };
    const { status, body } = await send('mutation { signIn { id isOperator } }');
    assert.equal(status, 200);
    assert.deepEqual(body.data.signIn, LOCAL_DEV_USER);
    assert.equal(await findUser(getPool(), LOCAL_DEV_USER.id), undefined);
  });

  test('with an account, other operations run', async () => {
    await send('mutation { signIn { id } }', 'zz-f');
    assert.deepEqual((await send('{ me { id } }', 'zz-f')).body.data, { me: { id: 'zz-f' } });
  });
});
