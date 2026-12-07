/**
 * Watch list over HTTP: ownership, rules, limits and negative cases (planning spec ff-watch-list-spec §5,
 * WL-1 to WL-11). Tokens are faked; the database is the test database. Uses uids zw-*, teams ZWA/ZWB and
 * players ZW-*, removed afterwards.
 */
import test, { after, before, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { readFileSync } from 'node:fs';
import express, { type Request, type Response } from 'express';
import { parse, visit } from 'graphql';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { closePool, getPool } from '../../db/pool.js';
import { createGraphQLServer } from '../../graphql/server.js';
import { createAuthenticate, InvalidTokenError, LOCAL_DEV_USER } from '../../middleware/auth.js';
import { findUser } from '../account/model/user.model.js';
import { RELINK_STEPS, findDataset } from '../pipeline/service/datasets.js';
import { loadPiece } from '../pipeline/service/load.service.js';
import { MAX_ENTRIES, WatchListError, addToWatchList, clearWatchList, removeFromWatchList, watchList } from './service/watch-list.service.js';

const testUrl = process.env.TEST_DATABASE_URL;
const onTestDb = Boolean(testUrl) && process.env.DATABASE_URL === testUrl;
const ANA = 'zw-ana';
const BEN = 'zw-ben';
const QUARTERBACK = 'ZW-0000001';
const RECEIVER = 'ZW-0000002';
const LINEBACKER = 'ZW-0000003';
const KICKER = 'ZW-0000004';
const DEFENSE = 'DEF-ZWA';
/** One more player than a list holds, for the limit test. */
const CROWD = Array.from({ length: MAX_ENTRIES + 1 }, (_unused, index) => `ZX-${String(index).padStart(7, '0')}`);

const CHANGE = '{ changed unchanged watchList { playerId kind name position team addedAt } }';
const ADD = `mutation Add($ids: [ID!]!) { addToWatchList(playerIds: $ids) ${CHANGE} }`;
const REMOVE = `mutation Remove($ids: [ID!]!) { removeFromWatchList(playerIds: $ids) ${CHANGE} }`;
const CLEAR = `mutation Clear { clearWatchList ${CHANGE} }`;
const LIST = '{ watchList { playerId kind name position team addedAt } }';

/** The parts of a GraphQL reply the tests read. */
interface Reply {
  status: number;
  body: { data?: Record<string, any> | null; errors?: { message: string; extensions?: Record<string, unknown> }[]; error?: string };
}

/** Yields rows as the CSV parser would. */
async function* recordsOf(rows: Record<string, string>[]): AsyncGenerator<Record<string, string>> {
  for (const row of rows) yield row;
}

describe('watch list', { skip: onTestDb ? false : 'set DATABASE_URL=TEST_DATABASE_URL to run' }, () => {
  let server: Server;
  let url: string;
  let trustedOnlyUrl: string;

  const send = async (token: string | undefined, query: string, variables: Record<string, unknown> = {}, target = url): Promise<Reply> => {
    const response = await fetch(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ query, variables }),
    });
    return { status: response.status, body: (await response.json()) as Reply['body'] };
  };
  const ids = async (token: string): Promise<string[]> =>
    ((await send(token, LIST)).body.data!.watchList as { playerId: string }[]).map((entry) => entry.playerId).sort();
  const codeOf = (reply: Reply): unknown => reply.body.errors?.[0]?.extensions?.code;

  const clean = async (): Promise<void> => {
    await getPool().query("DELETE FROM users WHERE user_id LIKE 'zw-%'"); // the lists go with their accounts
    await getPool().query("DELETE FROM player WHERE gsis_id LIKE 'ZW-%' OR gsis_id LIKE 'ZX-%'");
    await getPool().query("DELETE FROM team WHERE team_abbr IN ('ZWA', 'ZWB')");
  };

  before(async () => {
    const authenticate = createAuthenticate({
      authDisabled: false,
      verifyToken: (token) => (token.startsWith('zw-') ? Promise.resolve({ uid: token, authTime: 1 }) : Promise.reject(new InvalidTokenError())),
      findAccount: (uid) => findUser(getPool(), uid),
    });
    const app = express();
    for (const [path, allowArbitraryOperations] of [['/open', true], ['/trusted', false]] as const) {
      const yoga = createGraphQLServer({ allowArbitraryOperations });
      app.use(path, authenticate, async (req: Request, res: Response) => {
        req.url = req.originalUrl = yoga.graphqlEndpoint;
        await yoga(req, res);
      });
    }
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    url = `${base}/open`;
    trustedOnlyUrl = `${base}/trusted`;
  });

  beforeEach(async () => {
    await clean();
    const pool = getPool();
    await pool.query('INSERT INTO users (user_id) VALUES (?), (?)', [ANA, BEN]);
    await pool.query('INSERT INTO team (team_abbr, team_name) VALUES (?, ?), (?, ?)', ['ZWA', 'Test Aces', 'ZWB', 'Test Bears']);
    await pool.query('INSERT INTO player (gsis_id, display_name, position_group, position, latest_team) VALUES ?', [
      [
        [QUARTERBACK, 'Quinn Back', 'QB', 'QB', 'ZWA'],
        [RECEIVER, 'Will Receive', 'WR', 'WR', 'ZWB'],
        [LINEBACKER, 'Lin Backer', 'LB', 'LB', 'ZWA'],
        [KICKER, 'Kit Kicker', 'SPEC', 'K', null],
      ],
    ]);
  });

  after(async () => {
    server.close();
    await clean();
    await closePool();
  });

  test('WL-1: two accounts never see or change each other\'s list', async () => {
    await send(ANA, ADD, { ids: [QUARTERBACK, DEFENSE] });
    await send(BEN, ADD, { ids: [RECEIVER] });
    assert.deepEqual(await ids(BEN), [RECEIVER]);

    const removed = await send(BEN, REMOVE, { ids: [QUARTERBACK] });
    assert.deepEqual(removed.body.data!.removeFromWatchList.changed, []);
    assert.deepEqual((await send(BEN, CLEAR)).body.data!.clearWatchList.changed, [RECEIVER]);
    assert.deepEqual(await ids(ANA), [DEFENSE, QUARTERBACK].sort());
    assert.deepEqual(await ids(BEN), []);

    // no argument can name an account
    const forged = await send(BEN, `mutation { addToWatchList(playerIds: ["${RECEIVER}"], userId: "${ANA}") { changed } }`);
    assert.ok(forged.body.errors?.length);
    assert.deepEqual(await ids(ANA), [DEFENSE, QUARTERBACK].sort());
  });

  test('WL-2: an unknown player, an unknown team or a position outside the list refuses the whole call', async () => {
    for (const bad of ['ZW-9999999', 'DEF-ZZZ', LINEBACKER, 'DEF-zwa', `${QUARTERBACK} `]) {
      const reply = await send(ANA, ADD, { ids: [QUARTERBACK, bad] });
      assert.equal(codeOf(reply), 'NOT_FOUND', bad);
      assert.deepEqual(reply.body.errors![0]!.extensions!.playerIds, [bad]);
      assert.deepEqual(await ids(ANA), [], bad);
    }
  });

  test('WL-3: adding twice, in one call or at the same time, leaves one entry', async () => {
    const twice = await send(ANA, ADD, { ids: [QUARTERBACK, QUARTERBACK] });
    assert.deepEqual(twice.body.data!.addToWatchList.changed, [QUARTERBACK]);
    assert.deepEqual(twice.body.data!.addToWatchList.unchanged, []);

    const replies = await Promise.all(Array.from({ length: 8 }, () => send(ANA, ADD, { ids: [RECEIVER, DEFENSE, QUARTERBACK] })));
    assert.ok(replies.every((reply) => !reply.body.errors), JSON.stringify(replies.map((reply) => reply.body)));
    // exactly one of the eight added each new entry
    assert.deepEqual(replies.flatMap((reply) => reply.body.data!.addToWatchList.changed as string[]).sort(), [DEFENSE, RECEIVER].sort());
    assert.deepEqual(await ids(ANA), [DEFENSE, QUARTERBACK, RECEIVER].sort());
  });

  test('WL-4: removing an absent entry changes nothing and says so', async () => {
    await send(ANA, ADD, { ids: [QUARTERBACK] });
    const reply = await send(ANA, REMOVE, { ids: [RECEIVER, 'ZW-9999999', QUARTERBACK, `${QUARTERBACK} `] });
    const { changed, unchanged, watchList: left } = reply.body.data!.removeFromWatchList;
    assert.deepEqual(changed, [QUARTERBACK]);
    assert.deepEqual(unchanged, [RECEIVER, 'ZW-9999999', `${QUARTERBACK} `]);
    assert.deepEqual(left, []);
  });

  test('WL-5: clear empties only the caller\'s list, and an empty list stays empty', async () => {
    await send(ANA, ADD, { ids: [QUARTERBACK, DEFENSE] });
    await send(BEN, ADD, { ids: [QUARTERBACK] });
    const cleared = (await send(ANA, CLEAR)).body.data!.clearWatchList;
    assert.deepEqual([...cleared.changed].sort(), [DEFENSE, QUARTERBACK].sort());
    assert.deepEqual(cleared.watchList, []);
    assert.deepEqual((await send(ANA, CLEAR)).body.data!.clearWatchList.changed, []);
    assert.deepEqual(await ids(BEN), [QUARTERBACK]);
  });

  test('WL-6, WL-11: players and team defenses are added, read in a new request and removed by the same IDs', async () => {
    await send(ANA, ADD, { ids: [KICKER, DEFENSE] });
    const entries = (await send(ANA, LIST)).body.data!.watchList as Record<string, unknown>[];
    const byId = new Map(entries.map(({ addedAt, ...entry }) => [entry.playerId, { ...entry, dated: !Number.isNaN(Date.parse(String(addedAt))) }]));
    assert.deepEqual(byId.get(DEFENSE), { playerId: DEFENSE, kind: 'TEAM_DEFENSE', name: 'Test Aces', position: 'DEF', team: 'ZWA', dated: true });
    assert.deepEqual(byId.get(KICKER), { playerId: KICKER, kind: 'PLAYER', name: 'Kit Kicker', position: 'K', team: null, dated: true });
    const removed = await send(ANA, REMOVE, { ids: [DEFENSE, KICKER] });
    assert.deepEqual(removed.body.data!.removeFromWatchList.changed, [DEFENSE, KICKER]);
    assert.deepEqual(await ids(ANA), []);
  });

  test('WL-7: bad IDs and bad counts are refused and change nothing', async () => {
    await send(ANA, ADD, { ids: [QUARTERBACK] });
    const refused: [string[], string][] = [
      [["' OR 1=1 --"], 'NOT_FOUND'],
      [['x'.repeat(17)], 'BAD_INPUT'],
      [['"; DROP TABLE user_watch_list; --'], 'BAD_INPUT'],
      [['José'], 'BAD_INPUT'],
      [['a\nb'], 'BAD_INPUT'],
      [[''], 'BAD_INPUT'],
      [[], 'BAD_INPUT'],
      [Array.from({ length: 51 }, () => RECEIVER), 'BAD_INPUT'],
    ];
    for (const [badIds, code] of refused) {
      assert.equal(codeOf(await send(ANA, ADD, { ids: badIds })), code, JSON.stringify(badIds));
      const removal = await send(ANA, REMOVE, { ids: badIds });
      if (code === 'BAD_INPUT') assert.equal(codeOf(removal), code, JSON.stringify(badIds));
      else assert.deepEqual(removal.body.data!.removeFromWatchList.changed, []);
      assert.deepEqual(await ids(ANA), [QUARTERBACK]);
    }
  });

  test('WL-7: the list stops at 500 entries, also when two requests race for the last place', async () => {
    const pool = getPool();
    await pool.query('INSERT INTO player (gsis_id, display_name, position_group, position) VALUES ?', [CROWD.map((id) => [id, id, 'RB', 'RB'])]);
    await pool.query('INSERT INTO user_watch_list (user_id, gsis_id) VALUES ?', [CROWD.slice(0, MAX_ENTRIES - 1).map((id) => [ANA, id])]);
    const [lastPlayer, extraPlayer] = [CROWD[MAX_ENTRIES - 1]!, CROWD[MAX_ENTRIES]!];

    assert.equal(codeOf(await send(ANA, ADD, { ids: [lastPlayer, extraPlayer] })), 'LIMIT_REACHED');
    assert.equal((await ids(ANA)).length, MAX_ENTRIES - 1);

    const race = await Promise.all([send(ANA, ADD, { ids: [lastPlayer] }), send(ANA, ADD, { ids: [extraPlayer] })]);
    assert.deepEqual(race.map(codeOf).sort(), ['LIMIT_REACHED', undefined]);
    assert.equal((await ids(ANA)).length, MAX_ENTRIES);

    // an entry already present is still accepted on a full list
    assert.deepEqual((await send(ANA, ADD, { ids: [CROWD[0]!] })).body.data!.addToWatchList.unchanged, [CROWD[0]]);
  });

  test('WL-8: no token is 401; no account is ACCOUNT_REQUIRED; nothing is written', async () => {
    const calls: [string, Record<string, unknown>][] = [[LIST, {}], [ADD, { ids: [QUARTERBACK] }], [REMOVE, { ids: [QUARTERBACK] }], [CLEAR, {}]];
    for (const [query, variables] of calls) {
      assert.equal((await send(undefined, query, variables)).status, 401);
      assert.equal((await send('forged', query, variables)).status, 401);
      const noAccount = await send('zw-nobody', query, variables);
      assert.equal(noAccount.status, 403);
      assert.equal(codeOf(noAccount), 'ACCOUNT_REQUIRED');
    }
    const [rows] = await getPool().query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM user_watch_list WHERE user_id LIKE 'zw-%'");
    assert.equal(Number(rows[0]!.n), 0);
  });

  test('WL-8: the sign-in bypass account reads an empty list and cannot write', async () => {
    const pool = getPool();
    assert.deepEqual(await watchList(pool, LOCAL_DEV_USER), []);
    const refusal = (error: unknown): boolean => error instanceof WatchListError && error.code === 'ACCOUNT_REQUIRED';
    await assert.rejects(addToWatchList(pool, LOCAL_DEV_USER, [QUARTERBACK]), refusal);
    await assert.rejects(removeFromWatchList(pool, LOCAL_DEV_USER, [QUARTERBACK]), refusal);
    await assert.rejects(clearWatchList(pool, LOCAL_DEV_USER), refusal);
    // an account removed while its token is still valid
    await assert.rejects(addToWatchList(pool, { id: 'zw-gone', isOperator: false }, [QUARTERBACK]), refusal);
  });

  test('WL-9: only registered operations run; the query and the three mutations are registered', async () => {
    const reply = await send(ANA, CLEAR, {}, trustedOnlyUrl);
    assert.ok(reply.body.errors?.length);
    const registered = Object.values(JSON.parse(readFileSync('persisted/frontend.json', 'utf8')) as Record<string, string>);
    const fields = new Set<string>();
    for (const document of registered) visit(parse(document), { Field: (node) => void fields.add(node.name.value) });
    for (const name of ['watchList', 'addToWatchList', 'removeFromWatchList', 'clearWatchList']) assert.ok(fields.has(name), name);
  });

  test('WL-10: reloading players and teams leaves the list intact', async () => {
    const pool = getPool();
    await send(ANA, ADD, { ids: [QUARTERBACK, DEFENSE] });
    const before = (await send(ANA, LIST)).body.data!.watchList;
    const [ledger] = await pool.query<RowDataPacket[]>("SELECT dataset FROM ingest_ledger WHERE dataset IN ('teams', 'players') AND season = 0");
    await loadPiece(pool, findDataset('teams')!, 0, recordsOf([{ team_abbr: 'ZWB', team_name: 'Test Bears' }]), null, null, RELINK_STEPS);
    await loadPiece(pool, findDataset('players')!, 0, recordsOf([{ gsis_id: RECEIVER, display_name: 'Will Receive', position_group: 'WR', position: 'WR' }]), null, null, RELINK_STEPS);
    if (ledger.length === 0) await pool.query("DELETE FROM ingest_ledger WHERE dataset IN ('teams', 'players') AND season = 0");
    assert.deepEqual((await send(ANA, LIST)).body.data!.watchList, before);
  });

  test('the table itself refuses a row with both references, with neither, or twice', async () => {
    const insert = (gsisId: string | null, teamAbbr: string | null): Promise<unknown> =>
      getPool().query<ResultSetHeader>('INSERT INTO user_watch_list (user_id, gsis_id, team_abbr) VALUES (?, ?, ?)', [ANA, gsisId, teamAbbr]);
    await assert.rejects(insert(QUARTERBACK, 'ZWA'), /ck_user_watch_list_one_reference/);
    await assert.rejects(insert(null, null), /ck_user_watch_list_one_reference/);
    await insert(null, 'ZWA');
    await insert(null, 'ZWB');
    await assert.rejects(insert(null, 'ZWA'), /uq_user_watch_list_team/);
    await insert(QUARTERBACK, null);
    await assert.rejects(insert(QUARTERBACK, null), /uq_user_watch_list_player/);
    // a watched player cannot be deleted; deleting the account deletes its list
    await assert.rejects(getPool().query('DELETE FROM player WHERE gsis_id = ?', [QUARTERBACK]), /fk_user_watch_list_player/);
    await getPool().query('DELETE FROM users WHERE user_id = ?', [ANA]);
    const [rows] = await getPool().query<RowDataPacket[]>('SELECT id FROM user_watch_list WHERE user_id = ?', [ANA]);
    assert.equal(rows.length, 0);
  });
});
