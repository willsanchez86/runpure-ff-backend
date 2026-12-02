/**
 * Platform integration tests against an isolated MySQL schema (planning spec ff-platform-integration-spec
 * §10 tasks 6–8; PI-T01–PI-T10 on fixtures). Sleeper is a fixture transport: no network. Gated on
 * TEST_DATABASE_URL (sql/0001-0018 applied); uses namespaced rows (teams ZYA/ZYB, ids zy_*) and removes
 * them afterwards. Covers the field mapping, idempotency, obsolete-row removal, absent-is-not-empty,
 * final-week corrections, discovery reconciliation, a concurrent first import, the generation guard and
 * GraphQL isolation between two accounts.
 */
import test, { after, before, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { graphql } from 'graphql';
import { SleeperClient, type TransportResponse } from './sleeper/client.js';
import { RefreshService } from './service/refresh.service.js';
import { setPlatformServices } from './service/platform.services.js';
import { MAX_ACTIVE_CONNECTIONS, PlatformMutationError, connectSleeper, disconnectPlatform, resetConnectAttempts } from './service/connection.service.js';
import { settleBackgroundImports, syncHistory } from './service/import.service.js';
import { findConnectionsForUser, recordDiscovery } from './model/connection.model.js';
import { schema } from '../../graphql/schema.js';
import type { AppUser } from '../account/model/user.model.js';

const url = process.env.TEST_DATABASE_URL;
const TEAMS = ['ZYA', 'ZYB'];
const PLAYERS = ['ZY-0000001', 'ZY-0000002'];
const LEAGUE = 'zy_league_1';
const OTHER_LEAGUE = 'zy_league_2';
const USER_A = 'zy_user_a';
const USER_B = 'zy_user_b';
const SEASON = 2026;

/** Platform tables, children first. */
const PLATFORM_TABLES = [
  'fantasy_transaction_budget', 'fantasy_transaction_pick', 'fantasy_transaction_player', 'fantasy_transaction_roster', 'fantasy_transaction',
  'fantasy_matchup_slot', 'fantasy_matchup_team', 'fantasy_roster_slot', 'fantasy_team_co_owner', 'fantasy_team', 'fantasy_league_member',
  'fantasy_league_scoring_rule', 'fantasy_league_position', 'fantasy_league_sync', 'fantasy_league_capability', 'platform_user_league',
];

/** Mutable fixtures, keyed by request path. */
let fixtures: Record<string, unknown> = {};

/** A fixture response. */
function reply(body: unknown, status = 200): TransportResponse {
  const raw = JSON.stringify(body);
  return { status, headers: { get: () => null }, text: () => Promise.resolve(raw) };
}

/** The baseline league fixture. */
function leagueFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    league_id: LEAGUE, name: 'ZY League', season: String(SEASON), status: 'in_season', season_type: 'regular', sport: 'nfl',
    total_rosters: 2, previous_league_id: null,
    settings: { type: 2, best_ball: 0, start_week: 1, playoff_week_start: 15, waiver_budget: 100, taxi_slots: 1, reserve_allow_out: 1, num_teams: 2 },
    scoring_settings: { pass_td: 4, rec: 0.5, zy_new_stat: 1.25, zy_empty: null },
    roster_positions: ['QB', 'FLEX', 'DEF', 'BN'],
    ...overrides,
  };
}

/** The baseline rosters fixture. */
function rostersFixture(): Record<string, unknown>[] {
  return [
    { roster_id: 1, owner_id: USER_A, co_owners: [USER_B], league_id: LEAGUE, players: ['zy_4046', 'zy_9999', 'ZYA', 'zy_7000'], starters: ['zy_4046', '0', 'ZYA'], reserve: null, taxi: ['zy_7000'], settings: { wins: 3, losses: 1, fpts: 400, fpts_decimal: 25 } },
    { roster_id: 2, owner_id: USER_B, co_owners: null, league_id: LEAGUE, players: ['zy_5000'], starters: ['zy_5000', '0', '0'], reserve: [], taxi: [], settings: { wins: 1, losses: 3 } },
  ];
}

/** Resets fixtures to a consistent league with two members, two teams, two weeks. */
function baseFixtures(): void {
  fixtures = {
    '/state/nfl': { season: String(SEASON), season_type: 'regular', week: 2, leg: 2, display_week: 2 },
    [`/user/zy_a`]: { user_id: USER_A, username: 'zy_a', display_name: 'ZY A' },
    [`/user/zy_b`]: { user_id: USER_B, username: 'zy_b', display_name: 'ZY B' },
    [`/user/${USER_A}`]: { user_id: USER_A, username: 'zy_a', display_name: 'ZY A' },
    [`/user/${USER_A}/leagues/nfl/${String(SEASON)}`]: [leagueFixture()],
    [`/user/${USER_B}/leagues/nfl/${String(SEASON)}`]: [leagueFixture()],
    [`/league/${LEAGUE}`]: leagueFixture(),
    [`/league/${LEAGUE}/users`]: [
      { user_id: USER_A, display_name: 'ZY A', is_owner: true, metadata: { team_name: 'Team A' } },
      { user_id: USER_B, display_name: 'ZY B', metadata: { team_name: 'Team B' } },
    ],
    [`/league/${LEAGUE}/rosters`]: rostersFixture(),
    [`/league/${LEAGUE}/matchups/1`]: [
      { roster_id: 1, matchup_id: 1, points: 100.5, starters: ['zy_4046', '0', 'ZYA'], players: ['zy_4046', 'zy_9999', 'ZYA'], starters_points: [20.5, 0, 8], players_points: { zy_4046: 20.5, zy_9999: 3, ZYA: 8 } },
      { roster_id: 2, matchup_id: 1, points: 90, starters: ['zy_5000', '0', '0'], players: ['zy_5000'] },
    ],
    [`/league/${LEAGUE}/matchups/2`]: [
      { roster_id: 1, matchup_id: 1, points: null, starters: ['zy_4046', '0', 'ZYA'], players: ['zy_4046', 'zy_9999', 'ZYA'] },
      { roster_id: 2, matchup_id: 1, points: null, starters: ['zy_5000', '0', '0'], players: ['zy_5000'] },
    ],
    [`/league/${LEAGUE}/transactions/1`]: [
      { transaction_id: 'zy_t1', type: 'free_agent', status: 'complete', leg: 1, created: 1760000000000, status_updated: 1760000000000, creator: USER_A, roster_ids: [1], adds: { zy_9999: 1 }, drops: null, settings: null, metadata: { notes: 'x' } },
    ],
    [`/league/${LEAGUE}/transactions/2`]: [],
  };
}

/** Every path requested from the fixture transport, in order (reset before each test). */
let calls: string[] = [];
/** Runs before a request is answered (simulates other work landing mid-call). */
let onRequest: ((path: string) => Promise<void>) | undefined;

/** A Sleeper client whose transport serves the fixtures; unknown paths are 404. */
function fixtureClient(): SleeperClient {
  return new SleeperClient({
    liveEnabled: true,
    transport: async (target) => {
      const path = new URL(target).pathname.replace(/^\/v1/, '');
      calls.push(path);
      if (onRequest) await onRequest(path);
      return path in fixtures ? reply(fixtures[path]) : reply(null, 404);
    },
    sleep: () => Promise.resolve(),
  });
}

describe('platform integration', { skip: url ? false : 'set TEST_DATABASE_URL to run' }, () => {
  let pool: Pool;
  let clock = Date.parse('2026-12-01T12:00:00Z');
  const now = (): Date => new Date(clock);
  let refresh: RefreshService;
  let accountA: AppUser;
  let accountB: AppUser;

  const rows = async (sql: string, values: unknown[] = []): Promise<RowDataPacket[]> => (await pool.query<RowDataPacket[]>(sql, values))[0];
  const leagueId = async (sourceLeagueId = LEAGUE): Promise<number> =>
    Number((await rows('SELECT id FROM fantasy_league WHERE source_code = ? AND source_league_id = ?', ['sleeper', sourceLeagueId]))[0]?.id);

  /** Removes every row this test created. */
  const removeRows = async (): Promise<void> => {
    const leagues = (await rows('SELECT id FROM fantasy_league WHERE source_league_id LIKE ?', ['zy\\_%'])).map((row) => Number(row.id));
    if (leagues.length > 0) for (const table of PLATFORM_TABLES) await pool.query(`DELETE FROM ${table} WHERE league_id IN (?)`, [leagues]);
    await pool.query("DELETE FROM platform_user_league WHERE source_user_id LIKE 'zy\\_%'");
    await pool.query("DELETE FROM platform_connection WHERE source_user_id LIKE 'zy\\_%'");
    if (leagues.length > 0) await pool.query('DELETE FROM fantasy_league WHERE id IN (?)', [leagues]);
    await pool.query("DELETE FROM platform_user WHERE source_user_id LIKE 'zy\\_%'");
    await pool.query("DELETE FROM users WHERE firebase_uid LIKE 'zy-test-%'");
    await pool.query('DELETE FROM player_source WHERE gsis_id IN (?)', [PLAYERS]);
    await pool.query('DELETE FROM team_source WHERE team_abbr IN (?)', [TEAMS]);
    await pool.query('DELETE FROM player WHERE gsis_id IN (?)', [PLAYERS]);
    await pool.query('DELETE FROM team WHERE team_abbr IN (?)', [TEAMS]);
  };

  before(async () => {
    pool = mysql.createPool({ uri: url!, connectionLimit: 6, supportBigNumbers: true, timezone: 'Z' });
    pool.on('connection', (connection) => {
      connection.query("SET time_zone = '+00:00'");
    });
    await removeRows();
    await pool.query('INSERT INTO team (team_abbr) VALUES ?', [TEAMS.map((team) => [team])]);
    await pool.query('INSERT INTO player (gsis_id) VALUES ?', [PLAYERS.map((id) => [id])]);
    await pool.query("INSERT INTO team_source (team_abbr, source_code, source_team_id) VALUES ('ZYA', 'sleeper', 'ZYA'), ('ZYB', 'sleeper', 'ZYB')");
    await pool.query("INSERT INTO player_source (gsis_id, source_code, source_player_id) VALUES ('ZY-0000001', 'sleeper', 'zy_4046'), ('ZY-0000002', 'sleeper', 'zy_5000')");
    await pool.query("INSERT INTO users (firebase_uid) VALUES ('zy-test-a'), ('zy-test-b')");
    const users = await rows("SELECT id, firebase_uid FROM users WHERE firebase_uid LIKE 'zy-test-%' ORDER BY firebase_uid");
    accountA = { id: Number(users[0]!.id), firebaseUid: 'zy-test-a', isOperator: false };
    accountB = { id: Number(users[1]!.id), firebaseUid: 'zy-test-b', isOperator: false };
  });

  beforeEach(async () => {
    await settleBackgroundImports();
    const leagues = (await rows('SELECT id FROM fantasy_league WHERE source_league_id LIKE ?', ['zy\\_%'])).map((row) => Number(row.id));
    if (leagues.length > 0) for (const table of PLATFORM_TABLES) await pool.query(`DELETE FROM ${table} WHERE league_id IN (?)`, [leagues]);
    await pool.query("DELETE FROM platform_user_league WHERE source_user_id LIKE 'zy\\_%'");
    await pool.query("DELETE FROM platform_connection WHERE source_user_id LIKE 'zy\\_%'");
    if (leagues.length > 0) await pool.query('DELETE FROM fantasy_league WHERE id IN (?)', [leagues]);
    await pool.query("DELETE FROM platform_user WHERE source_user_id LIKE 'zy\\_%'");
    await pool.query("DELETE FROM platform_nfl_state WHERE source_code = 'sleeper'");
    baseFixtures();
    calls = [];
    onRequest = undefined;
    resetConnectAttempts();
    clock += 3_600_000;
    refresh = new RefreshService({ pool, client: fixtureClient(), now });
    setPlatformServices({ pool, client: fixtureClient(), refresh, now });
  });

  after(async () => {
    await settleBackgroundImports();
    setPlatformServices(undefined);
    await removeRows();
    await pool.end();
  });

  test('connect imports the league; every mapped field lands in its column; excluded fields are not stored (PI-T01, PI-T03)', async () => {
    const connection = await connectSleeper({ pool, client: fixtureClient(), refresh, now }, accountA, ' zy_a ');
    await settleBackgroundImports(); // deterministic: the history import has finished
    assert.equal(connection.status, 'active');
    const id = await leagueId();
    const league = (await rows('SELECT * FROM fantasy_league WHERE id = ?', [id]))[0]!;
    assert.equal(league.league_type, 2);
    assert.equal(Number(league.is_best_ball), 0);
    assert.equal(league.waiver_budget, 100);
    assert.equal(Number(league.reserve_allows_out), 1);
    assert.equal(league.taxi_years, null, 'not sent → NULL, never defaulted');
    assert.equal('num_teams' in league, false);
    const rules = await rows('SELECT stat_key, points FROM fantasy_league_scoring_rule WHERE league_id = ? ORDER BY stat_key', [id]);
    assert.deepEqual(rules.map((rule) => [rule.stat_key, rule.points === null ? null : Number(rule.points)]), [['pass_td', 4], ['rec', 0.5], ['zy_empty', null], ['zy_new_stat', 1.25]]);
    assert.equal((await rows('SELECT COUNT(*) AS n FROM fantasy_league_position WHERE league_id = ?', [id]))[0]!.n, 4);
    const slots = await rows('SELECT roster_id, slot_group, slot_index, source_player_id, gsis_id, team_abbr FROM fantasy_roster_slot WHERE league_id = ? ORDER BY roster_id, slot_group, slot_index', [id]);
    const defense = slots.find((slot) => slot.source_player_id === 'ZYA');
    assert.equal(defense?.team_abbr, 'ZYA');
    assert.equal(slots.find((slot) => slot.source_player_id === 'zy_4046')?.gsis_id, 'ZY-0000001');
    const unresolved = slots.find((slot) => slot.source_player_id === 'zy_9999');
    assert.deepEqual([unresolved?.slot_group, unresolved?.gsis_id, unresolved?.team_abbr], ['bench', null, null]);
    assert.equal(slots.find((slot) => slot.source_player_id === 'zy_7000')?.slot_group, 'taxi');
    assert.equal(slots.filter((slot) => slot.roster_id === 1 && slot.slot_group === 'starter' && slot.source_player_id === null).length, 1, 'empty starter slot kept');
    const transaction = (await rows('SELECT * FROM fantasy_transaction WHERE league_id = ?', [id]))[0]!;
    assert.equal(transaction.type, 'free_agent');
    assert.equal('metadata' in transaction, false);
    assert.equal((await rows('SELECT COUNT(*) AS n FROM fantasy_transaction_player WHERE league_id = ?', [id]))[0]!.n, 1);
  });

  test('a second identical sync writes nothing: updated_at stays (ADR-0029, R28)', async () => {
    await connectSleeper({ pool, client: fixtureClient(), refresh, now }, accountA, 'zy_a');
    await settleBackgroundImports(); // deterministic: the history import has finished
    const id = await leagueId();
    for (const table of ['fantasy_team', 'fantasy_roster_slot', 'fantasy_league_scoring_rule', 'fantasy_matchup_slot']) {
      await pool.query(`UPDATE ${table} SET updated_at = '2000-01-01 00:00:00' WHERE league_id = ?`, [id]);
    }
    await pool.query("UPDATE fantasy_league SET updated_at = '2000-01-01 00:00:00' WHERE id = ?", [id]);
    clock += 120_000;
    for (const resource of ['settings', 'rosters'] as const) await refresh.ensureFresh(id, resource, 0, { force: true });
    await refresh.ensureFresh(id, 'matchups', 1, { force: true });
    for (const table of ['fantasy_team', 'fantasy_roster_slot', 'fantasy_league_scoring_rule', 'fantasy_matchup_slot']) {
      const changed = await rows(`SELECT COUNT(*) AS n FROM ${table} WHERE league_id = ? AND updated_at > '2000-01-01 00:00:00'`, [id]);
      assert.equal(Number(changed[0]!.n), 0, `${table} rewritten`);
    }
    assert.equal(Number((await rows("SELECT COUNT(*) AS n FROM fantasy_league WHERE id = ? AND updated_at > '2000-01-01'", [id]))[0]!.n), 0);
  });

  test('a dropped player, co-owner, scoring key and position are removed in the same refresh; a malformed response removes nothing (PI-T02, ADR-0038)', async () => {
    await connectSleeper({ pool, client: fixtureClient(), refresh, now }, accountA, 'zy_a');
    await settleBackgroundImports(); // deterministic: the history import has finished
    const id = await leagueId();
    const malformed = rostersFixture();
    (malformed[0] as Record<string, unknown>).players = ['zy_4046', 'not valid!'];
    fixtures[`/league/${LEAGUE}/rosters`] = malformed;
    clock += 120_000;
    await refresh.ensureFresh(id, 'rosters', 0, { force: true });
    assert.equal(Number((await rows("SELECT COUNT(*) AS n FROM fantasy_roster_slot WHERE league_id = ? AND source_player_id = 'zy_9999'", [id]))[0]!.n), 1, 'kept after a malformed response');
    assert.equal((await rows("SELECT error_code FROM fantasy_league_sync WHERE league_id = ? AND resource = 'rosters'", [id]))[0]!.error_code, 'MALFORMED_RESPONSE');

    const dropped = rostersFixture();
    Object.assign(dropped[0]!, { players: ['zy_4046', 'ZYA', 'zy_7000'], co_owners: [] });
    fixtures[`/league/${LEAGUE}/rosters`] = dropped;
    fixtures[`/league/${LEAGUE}`] = leagueFixture({ scoring_settings: { pass_td: 4 }, roster_positions: ['QB', 'DEF', 'BN'] });
    clock += 120_000;
    await refresh.ensureFresh(id, 'rosters', 0, { force: true });
    await refresh.ensureFresh(id, 'settings', 0, { force: true });
    assert.equal(Number((await rows("SELECT COUNT(*) AS n FROM fantasy_roster_slot WHERE league_id = ? AND source_player_id = 'zy_9999'", [id]))[0]!.n), 0);
    assert.equal(Number((await rows('SELECT COUNT(*) AS n FROM fantasy_team_co_owner WHERE league_id = ?', [id]))[0]!.n), 0);
    assert.equal(Number((await rows('SELECT COUNT(*) AS n FROM fantasy_league_scoring_rule WHERE league_id = ?', [id]))[0]!.n), 1);
    assert.equal(Number((await rows('SELECT COUNT(*) AS n FROM fantasy_league_position WHERE league_id = ?', [id]))[0]!.n), 3);
    assert.equal(Number((await rows('SELECT COUNT(*) AS n FROM fantasy_league_member WHERE league_id = ? AND left_at IS NULL', [id]))[0]!.n), 2, 'members are never removed by a roster sync');
  });

  test('absent is not empty: a missing roster list keeps its rows and makes the collection INCOMPLETE (owner, 2026-12-01)', async () => {
    await connectSleeper({ pool, client: fixtureClient(), refresh, now }, accountA, 'zy_a');
    await settleBackgroundImports(); // deterministic: the history import has finished
    const id = await leagueId();
    const partial = rostersFixture();
    delete (partial[0] as Record<string, unknown>).taxi;
    delete (partial[0] as Record<string, unknown>).co_owners;
    (partial[1] as Record<string, unknown>).players = null;
    fixtures[`/league/${LEAGUE}/rosters`] = partial;
    clock += 120_000;
    await refresh.ensureFresh(id, 'rosters', 0, { force: true });
    const taxi = await rows("SELECT source_player_id FROM fantasy_roster_slot WHERE league_id = ? AND roster_id = 1 AND slot_group = 'taxi'", [id]);
    assert.deepEqual(taxi.map((row) => row.source_player_id), ['zy_7000'], 'absent taxi keeps the stored taxi row');
    const bench = await rows("SELECT source_player_id FROM fantasy_roster_slot WHERE league_id = ? AND roster_id = 1 AND slot_group = 'bench'", [id]);
    assert.deepEqual(bench.map((row) => row.source_player_id), ['zy_9999'], 'the stored taxi player does not become bench');
    assert.equal(Number((await rows('SELECT COUNT(*) AS n FROM fantasy_team_co_owner WHERE league_id = ?', [id]))[0]!.n), 1, 'absent co_owners keeps the stored co-owner');
    const supplied = await rows('SELECT roster_id, lists_supplied FROM fantasy_team WHERE league_id = ? ORDER BY roster_id', [id]);
    assert.deepEqual(supplied.map((row) => Number(row.lists_supplied)), [0, 0]);
    const result = await graphql({
      schema,
      source: `query { fantasyLeague(id: "${String(id)}") { rosters { collection identity { unresolved complete } freshness { state } } } }`,
      contextValue: { user: accountA },
    });
    assert.equal(result.errors, undefined);
    const rosters = (result.data as { fantasyLeague: { rosters: { collection: string; identity: { complete: boolean }; freshness: { state: string } } } }).fantasyLeague.rosters;
    assert.equal(rosters.collection, 'INCOMPLETE');
    assert.equal(rosters.identity.complete, false, 'zy_9999 is unresolved');
    assert.equal(rosters.freshness.state, 'FRESH', 'three separate facts');
  });

  test('a final week keeps absent rows and logs corrections; a non-final week removes them (PI-T04, §5.5)', async () => {
    await connectSleeper({ pool, client: fixtureClient(), refresh, now }, accountA, 'zy_a');
    await settleBackgroundImports(); // deterministic: the history import has finished
    const id = await leagueId();
    await refresh.ensureFresh(id, 'matchups', 1, { force: true });
    assert.equal(Number((await rows('SELECT is_final FROM fantasy_matchup_team WHERE league_id = ? AND week = 1 AND roster_id = 1', [id]))[0]!.is_final), 1);
    const week1 = fixtures[`/league/${LEAGUE}/matchups/1`] as Record<string, unknown>[];
    fixtures[`/league/${LEAGUE}/matchups/1`] = [{ ...week1[0], points: 101.5 }];
    clock += 120_000;
    await refresh.ensureFresh(id, 'matchups', 1, { force: true });
    const week = await rows('SELECT roster_id, source_points FROM fantasy_matchup_team WHERE league_id = ? AND week = 1 ORDER BY roster_id', [id]);
    assert.deepEqual(week.map((row) => [row.roster_id, Number(row.source_points)]), [[1, 101.5], [2, 90]], 'correction applied; absent final-week row kept');
    const week2 = fixtures[`/league/${LEAGUE}/matchups/2`] as Record<string, unknown>[];
    fixtures[`/league/${LEAGUE}/matchups/2`] = [week2[0]];
    clock += 120_000;
    await refresh.ensureFresh(id, 'matchups', 2, { force: true });
    assert.equal(Number((await rows('SELECT COUNT(*) AS n FROM fantasy_matchup_team WHERE league_id = ? AND week = 2', [id]))[0]!.n), 1, 'non-final week pruned');
  });

  test('a sync never removes a transaction (PI-T05)', async () => {
    await connectSleeper({ pool, client: fixtureClient(), refresh, now }, accountA, 'zy_a');
    await settleBackgroundImports(); // deterministic: the history import has finished
    const id = await leagueId();
    await refresh.ensureFresh(id, 'transactions', 1, { force: true });
    fixtures[`/league/${LEAGUE}/transactions/1`] = [];
    clock += 120_000;
    await refresh.ensureFresh(id, 'transactions', 1, { force: true });
    assert.equal(Number((await rows('SELECT COUNT(*) AS n FROM fantasy_transaction WHERE league_id = ?', [id]))[0]!.n), 1);
  });

  test('discovery reconciliation sets and clears left_at for the same season only (§5.6)', async () => {
    await connectSleeper({ pool, client: fixtureClient(), refresh, now }, accountA, 'zy_a');
    await settleBackgroundImports(); // deterministic: the history import has finished
    const [connection] = await findConnectionsForUser(pool, accountA.id);
    fixtures[`/user/${USER_A}/leagues/nfl/${String(SEASON)}`] = [leagueFixture({ league_id: OTHER_LEAGUE, name: 'ZY Other' })];
    clock += 3_600_000;
    await refresh.discover(connection!, SEASON, { force: true });
    const left = await rows('SELECT pul.left_at, fl.source_league_id FROM platform_user_league pul JOIN fantasy_league fl ON fl.id = pul.league_id WHERE pul.source_user_id = ? ORDER BY fl.source_league_id', [USER_A]);
    assert.deepEqual(left.map((row) => [row.source_league_id, row.left_at === null]), [[LEAGUE, false], [OTHER_LEAGUE, true]]);
    fixtures[`/user/${USER_A}/leagues/nfl/${String(SEASON)}`] = [leagueFixture()];
    clock += 3_600_000;
    const [current] = await findConnectionsForUser(pool, accountA.id);
    await refresh.discover(current!, SEASON, { force: true });
    const back = await rows('SELECT left_at FROM platform_user_league WHERE source_user_id = ? AND league_id = ?', [USER_A, await leagueId()]);
    assert.equal(back[0]!.left_at, null);
  });

  test('two concurrent first imports of one league store it once (PI-T01, §2.3 step 4)', async () => {
    const results = await Promise.all([
      connectSleeper({ pool, client: fixtureClient(), refresh: new RefreshService({ pool, client: fixtureClient(), now }), now }, accountA, 'zy_a'),
      connectSleeper({ pool, client: fixtureClient(), refresh: new RefreshService({ pool, client: fixtureClient(), now }), now }, accountB, 'zy_b'),
    ]);
    assert.equal(Number((await rows('SELECT COUNT(*) AS n FROM fantasy_league WHERE source_league_id = ?', [LEAGUE]))[0]!.n), 1);
    assert.deepEqual(results.map((connection) => connection.status), ['active', 'active'], 'both connects succeeded');
    const links = await rows('SELECT source_user_id FROM platform_user_league WHERE league_id = ? ORDER BY source_user_id', [await leagueId()]);
    assert.deepEqual(links.map((row) => row.source_user_id), [USER_A, USER_B], 'both accounts linked to the one league');
  });

  test('the generation guard: a stale in-flight write cannot touch a reconnected or disconnected connection (§5.6)', async () => {
    const connection = await connectSleeper({ pool, client: fixtureClient(), refresh, now }, accountA, 'zy_a');
    await settleBackgroundImports(); // deterministic: the history import has finished
    await disconnectPlatform({ pool, client: fixtureClient(), refresh, now }, accountA, connection.id);
    const wrote = await recordDiscovery(pool, connection.id, connection.generation, { attemptAt: now(), successAt: now(), season: SEASON });
    assert.equal(wrote, false);
  });

  test('GraphQL isolation: another account reads NOT_FOUND / null; a disconnected owner reads RETAINED (PI-T07, PI-T08)', async () => {
    const connection = await connectSleeper({ pool, client: fixtureClient(), refresh, now }, accountA, 'zy_a');
    await settleBackgroundImports(); // deterministic: the history import has finished
    const id = await leagueId();
    const asB = await graphql({ schema, source: `query { fantasyLeague(id: "${String(id)}") { id } }`, contextValue: { user: accountB } });
    assert.equal((asB.data as { fantasyLeague: unknown }).fantasyLeague, null);
    const disconnectAsB = await graphql({ schema, source: `mutation { disconnectPlatform(connectionId: "${String(connection.id)}") { id } }`, contextValue: { user: accountB } });
    assert.equal(disconnectAsB.errors?.[0]?.extensions?.code, 'NOT_FOUND');
    const refreshAsB = await graphql({ schema, source: `mutation { refreshFantasyLeague(leagueId: "${String(id)}") { id } }`, contextValue: { user: accountB } });
    assert.equal(refreshAsB.errors?.[0]?.extensions?.code, 'NOT_FOUND');
    await graphql({ schema, source: `mutation { disconnectPlatform(connectionId: "${String(connection.id)}") { status } }`, contextValue: { user: accountA } });
    const retained = await graphql({ schema, source: `query { fantasyLeague(id: "${String(id)}") { access settings { freshness { state } } } }`, contextValue: { user: accountA } });
    const league = (retained.data as { fantasyLeague: { access: string; settings: { freshness: { state: string } } } }).fantasyLeague;
    assert.equal(league.access, 'RETAINED');
    assert.equal(league.settings.freshness.state, 'NOT_CURRENT');
    const dev = await graphql({ schema, source: 'mutation { connectSleeper(username: "zy_a") { id } }', contextValue: { user: { id: 0, firebaseUid: 'dev', isOperator: false } } });
    assert.equal(dev.errors?.[0]?.extensions?.code, 'ACCOUNT_REQUIRED');
    resetConnectAttempts(); // the account connected above; the cooldown is tested separately
    const bad = await graphql({ schema, source: 'mutation { connectSleeper(username: "not valid!") { id } }', contextValue: { user: accountA } });
    assert.equal(bad.errors?.[0]?.extensions?.code, 'BAD_INPUT');
  });

  // ---------------------------------------------------------------- review findings (2026-12-01)

  /** Asserts a mutation error code. */
  const rejectsCode = async (promise: Promise<unknown>, code: string): Promise<void> => {
    await assert.rejects(promise, (error: unknown) => error instanceof PlatformMutationError && error.code === code);
  };
  const deps = () => ({ pool, client: fixtureClient(), refresh, now });

  test('connect limits: one attempt per minute, failed attempts included, refused before any platform call (owner, 2026-12-01)', async () => {
    await rejectsCode(connectSleeper(deps(), accountA, 'zy_nobody'), 'PLATFORM_ERROR');
    const before = calls.length;
    await rejectsCode(connectSleeper(deps(), accountA, 'zy_a'), 'CONNECT_COOLDOWN');
    await rejectsCode(connectSleeper(deps(), accountA, 'not valid!'), 'CONNECT_COOLDOWN');
    assert.equal(calls.length, before, 'no platform call during the cooldown');
    clock += 60_000;
    assert.equal((await connectSleeper(deps(), accountA, 'zy_a')).status, 'active', 'accepted once the minute has passed');
  });

  test('connect limits: concurrent attempts from one account — exactly one proceeds', async () => {
    const outcomes = await Promise.allSettled([connectSleeper(deps(), accountA, 'zy_a'), connectSleeper(deps(), accountA, 'zy_a')]);
    assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
    const refused = outcomes.find((outcome) => outcome.status === 'rejected');
    assert.ok(refused?.status === 'rejected' && refused.reason instanceof PlatformMutationError && refused.reason.code === 'CONNECT_COOLDOWN');
  });

  test('connect limits: a sixth active connection is refused before any platform call', async () => {
    const extra = ['zy_extra_1', 'zy_extra_2', 'zy_extra_3', 'zy_extra_4', 'zy_extra_5'];
    await pool.query('INSERT INTO platform_user (source_code, source_user_id) VALUES ?', [extra.map((id) => ['sleeper', id])]);
    await pool.query(
      'INSERT INTO platform_connection (user_id, source_code, source_user_id, link_method, status, connected_at) VALUES ?',
      [extra.map((id) => [accountA.id, 'sleeper', id, 'username', 'active', now()])],
    );
    assert.equal(extra.length, MAX_ACTIVE_CONNECTIONS);
    await rejectsCode(connectSleeper(deps(), accountA, 'zy_a'), 'CONNECTION_LIMIT');
    assert.deepEqual(calls, [], 'refused before any outbound call');
  });

  test('connect limits: the count is re-checked under the account lock, so a connection added mid-call cannot exceed it', async () => {
    const extra = ['zy_extra_1', 'zy_extra_2', 'zy_extra_3', 'zy_extra_4'];
    await pool.query('INSERT INTO platform_user (source_code, source_user_id) VALUES ?', [[...extra, 'zy_extra_5'].map((id) => ['sleeper', id])]);
    await pool.query(
      'INSERT INTO platform_connection (user_id, source_code, source_user_id, link_method, status, connected_at) VALUES ?',
      [extra.map((id) => [accountA.id, 'sleeper', id, 'username', 'active', now()])],
    );
    // another request (or process) adds a fifth connection while this one reads the platform
    onRequest = async (path) => {
      if (path !== '/user/zy_a') return;
      onRequest = undefined;
      await pool.query(
        "INSERT INTO platform_connection (user_id, source_code, source_user_id, link_method, status, connected_at) VALUES (?, 'sleeper', 'zy_extra_5', 'username', 'active', ?)",
        [accountA.id, now()],
      );
    };
    await rejectsCode(connectSleeper(deps(), accountA, 'zy_a'), 'CONNECTION_LIMIT');
    assert.equal(Number((await rows("SELECT COUNT(*) AS n FROM platform_connection WHERE user_id = ? AND status = 'active'", [accountA.id]))[0]!.n), MAX_ACTIVE_CONNECTIONS);
  });

  test('isViewerTeam counts active connections only (owner, 2026-12-01)', async () => {
    const connection = await connectSleeper(deps(), accountA, 'zy_a');
    await settleBackgroundImports(); // deterministic: the history import has finished
    const query = `query { fantasyLeague(id: "${String(await leagueId())}") { rosters { data { rosterId isViewerTeam } } } }`;
    type Teams = { fantasyLeague: { rosters: { data: { rosterId: number; isViewerTeam: boolean }[] } } };
    const active = (await graphql({ schema, source: query, contextValue: { user: accountA } })).data as Teams;
    assert.deepEqual(active.fantasyLeague.rosters.data.map((team) => team.isViewerTeam), [true, false]);
    await disconnectPlatform(deps(), accountA, connection.id);
    const retained = (await graphql({ schema, source: query, contextValue: { user: accountA } })).data as Teams;
    assert.deepEqual(retained.fantasyLeague.rosters.data.map((team) => team.isViewerTeam), [false, false]);
  });

  test('RETAINED access makes no platform call at all, even when the stored NFL state is old (§5.6)', async () => {
    const connection = await connectSleeper(deps(), accountA, 'zy_a');
    await settleBackgroundImports(); // deterministic: the history import has finished
    await disconnectPlatform(deps(), accountA, connection.id);
    await pool.query("UPDATE platform_nfl_state SET retrieved_at = '2000-01-01' WHERE source_code = 'sleeper'");
    clock += 3_600_000;
    calls = [];
    const result = await graphql({
      schema,
      source: `query { fantasyLeague(id: "${String(await leagueId())}") { access settings { freshness { state } } members { freshness { state } } rosters { collection } standings { freshness { state } } matchups { week } transactions { week } unresolvedPlayers { sourcePlayerId } } platformConnections { health } fantasyLeagues { complete } }`,
      contextValue: { user: accountA },
    });
    assert.equal(result.errors, undefined);
    assert.deepEqual(calls, [], 'no call for a retained viewer');
  });

  test("another season is read from storage: no discovery call, and the current season's state is untouched", async () => {
    await connectSleeper(deps(), accountA, 'zy_a');
    await settleBackgroundImports(); // deterministic: the history import has finished
    const [before] = await findConnectionsForUser(pool, accountA.id);
    calls = [];
    const result = await graphql({ schema, source: 'query { fantasyLeagues(season: 2019) { season complete data { id } } }', contextValue: { user: accountA } });
    assert.equal(result.errors, undefined);
    assert.equal(calls.some((path) => path.includes('/leagues/nfl/2019')), false);
    const [after] = await findConnectionsForUser(pool, accountA.id);
    assert.equal(after!.syncSeason, before!.syncSeason);
  });

  test('a forced refresh of every resource reads /rosters once (§5.1)', async () => {
    await connectSleeper(deps(), accountA, 'zy_a');
    await settleBackgroundImports(); // deterministic: the history import has finished
    clock += 120_000;
    calls = [];
    const result = await graphql({ schema, source: `mutation { refreshFantasyLeague(leagueId: "${String(await leagueId())}") { id } }`, contextValue: { user: accountA } });
    assert.equal(result.errors, undefined);
    assert.equal(calls.filter((path) => path.endsWith('/rosters')).length, 1);
  });

  test('absent matchup lists keep the stored lineup of a non-final week (owner, 2026-12-01)', async () => {
    await connectSleeper(deps(), accountA, 'zy_a');
    await settleBackgroundImports(); // deterministic: the history import has finished
    const id = await leagueId();
    const before = Number((await rows('SELECT COUNT(*) AS n FROM fantasy_matchup_slot WHERE league_id = ? AND week = 2', [id]))[0]!.n);
    assert.ok(before > 0);
    fixtures[`/league/${LEAGUE}/matchups/2`] = [{ roster_id: 1, matchup_id: 1, points: 12 }, { roster_id: 2, matchup_id: 1, points: 10 }];
    clock += 120_000;
    assert.equal(await refresh.ensureFresh(id, 'matchups', 2, { force: true }), 'refreshed');
    assert.equal(Number((await rows('SELECT COUNT(*) AS n FROM fantasy_matchup_slot WHERE league_id = ? AND week = 2', [id]))[0]!.n), before);
    assert.equal(Number((await rows('SELECT source_points FROM fantasy_matchup_team WHERE league_id = ? AND week = 2 AND roster_id = 1', [id]))[0]!.source_points), 12);
  });

  test('a final week stays final when the current week goes backwards, so its rows are never pruned (ADR-0038)', async () => {
    await connectSleeper(deps(), accountA, 'zy_a');
    await settleBackgroundImports(); // deterministic: the history import has finished
    const id = await leagueId();
    await refresh.ensureFresh(id, 'matchups', 1, { force: true });
    await pool.query("UPDATE platform_nfl_state SET week = 1, leg = 1 WHERE source_code = 'sleeper'");
    const week1 = fixtures[`/league/${LEAGUE}/matchups/1`] as Record<string, unknown>[];
    fixtures[`/league/${LEAGUE}/matchups/1`] = [week1[0]];
    clock += 120_000;
    await refresh.ensureFresh(id, 'matchups', 1, { force: true });
    const stored = await rows('SELECT roster_id, is_final FROM fantasy_matchup_team WHERE league_id = ? AND week = 1 ORDER BY roster_id', [id]);
    assert.deepEqual(stored.map((row) => [row.roster_id, Number(row.is_final)]), [[1, 1], [2, 1]]);
  });

  test("a placeholder member never blanks a known user's display name (§2.3)", async () => {
    await connectSleeper(deps(), accountA, 'zy_a');
    await settleBackgroundImports(); // deterministic: the history import has finished
    const id = await leagueId();
    await pool.query("INSERT INTO platform_user (source_code, source_user_id, username, display_name) VALUES ('sleeper', 'zy_user_c', 'zy_c', 'ZY C')");
    fixtures[`/league/${LEAGUE}/transactions/2`] = [{ transaction_id: 'zy_t2', type: 'free_agent', status: 'complete', leg: 2, creator: 'zy_user_c', roster_ids: [1], adds: { zy_9999: 1 } }];
    clock += 120_000;
    assert.equal(await refresh.ensureFresh(id, 'transactions', 2, { force: true }), 'refreshed');
    const user = (await rows("SELECT username, display_name FROM platform_user WHERE source_user_id = 'zy_user_c'"))[0]!;
    assert.deepEqual([user.username, user.display_name], ['zy_c', 'ZY C']);
    const member = (await rows("SELECT left_at FROM fantasy_league_member WHERE league_id = ? AND source_user_id = 'zy_user_c'", [id]))[0]!;
    assert.notEqual(member.left_at, null, 'placeholder member is marked departed');
  });

  test('invalidation: a new complete roster-changing transaction bumps rosters once; an unchanged re-read does not (§5.3)', async () => {
    await connectSleeper(deps(), accountA, 'zy_a');
    await settleBackgroundImports(); // deterministic: the history import has finished
    const id = await leagueId();
    const version = async (): Promise<number> =>
      Number((await rows("SELECT invalidation_version FROM fantasy_league_sync WHERE league_id = ? AND resource = 'rosters'", [id]))[0]!.invalidation_version);
    const start = await version();
    fixtures[`/league/${LEAGUE}/transactions/2`] = [{ transaction_id: 'zy_t3', type: 'waiver', status: 'complete', leg: 2, roster_ids: [2], adds: { zy_9999: 2 } }];
    clock += 120_000;
    await refresh.ensureFresh(id, 'transactions', 2, { force: true });
    assert.equal(await version(), start + 1);
    clock += 120_000;
    await refresh.ensureFresh(id, 'transactions', 2, { force: true });
    assert.equal(await version(), start + 1, 'unchanged transaction: no new invalidation');
  });

  test('the daily job counts failed weeks instead of reporting success (§5.5)', async () => {
    await connectSleeper(deps(), accountA, 'zy_a');
    await settleBackgroundImports(); // deterministic: the history import has finished
    clock += 120_000;
    const ok = await syncHistory(pool, refresh);
    assert.deepEqual([ok.leagues, ok.weeks, ok.failed], [1, 2, 0]);
    delete fixtures[`/league/${LEAGUE}/matchups/1`];
    clock += 120_000;
    const failed = await syncHistory(pool, refresh);
    assert.deepEqual([failed.weeks, failed.failed], [1, 1]);
  });

  test('negative GraphQL cases: malformed IDs, out-of-range arguments, unsafe usernames, other accounts (security baseline)', async () => {
    const connection = await connectSleeper(deps(), accountA, 'zy_a');
    await settleBackgroundImports(); // deterministic: the history import has finished
    const id = String(await leagueId());
    for (const probe of ['0', '-1', '1 OR 1=1', '1e3', '99999999999999999999', String(Number(id) + 1000)]) {
      const league = await graphql({ schema, source: 'query ($id: ID!) { fantasyLeague(id: $id) { id } }', variableValues: { id: probe }, contextValue: { user: accountA } });
      assert.equal((league.data as { fantasyLeague: unknown }).fantasyLeague, null, probe);
      const refreshProbe = await graphql({ schema, source: 'mutation ($id: ID!) { refreshFantasyLeague(leagueId: $id) { id } }', variableValues: { id: probe }, contextValue: { user: accountA } });
      assert.equal(refreshProbe.errors?.[0]?.extensions?.code, 'NOT_FOUND', probe);
    }
    const asB = await graphql({ schema, source: 'query ($id: ID!) { fantasyLeague(id: $id) { id } }', variableValues: { id }, contextValue: { user: accountB } });
    assert.equal((asB.data as { fantasyLeague: unknown }).fantasyLeague, null, "another account's league reads exactly like a missing one");
    const reconnectAsB = await graphql({ schema, source: `mutation { reconnectPlatform(connectionId: "${String(connection.id)}") { id } }`, contextValue: { user: accountB } });
    assert.equal(reconnectAsB.errors?.[0]?.extensions?.code, 'NOT_FOUND');
    const listsAsB = await graphql({ schema, source: 'query { platformConnections { id } fantasyLeagues { data { id } } }', contextValue: { user: accountB } });
    const listed = listsAsB.data as { platformConnections: unknown[]; fantasyLeagues: { data: unknown[] | null } };
    assert.deepEqual(listed.platformConnections, []);
    assert.equal(listed.fantasyLeagues.data, null);
    const week = await graphql({ schema, source: `query { fantasyLeague(id: "${id}") { matchups(week: 23) { week } } }`, contextValue: { user: accountA } });
    assert.equal(week.errors?.[0]?.extensions?.code, 'BAD_INPUT');
    const season = await graphql({ schema, source: 'query { fantasyLeagues(season: 1999) { season } }', contextValue: { user: accountA } });
    assert.equal(season.errors?.[0]?.extensions?.code, 'BAD_INPUT');
    for (const username of ['../x', 'a/b', 'a%2Fb']) {
      resetConnectAttempts();
      calls = [];
      const result = await graphql({ schema, source: 'mutation ($name: String!) { connectSleeper(username: $name) { id } }', variableValues: { name: username }, contextValue: { user: accountB } });
      assert.equal(result.errors?.[0]?.extensions?.code, 'BAD_INPUT', username);
      assert.deepEqual(calls, [], username);
    }
  });
});
