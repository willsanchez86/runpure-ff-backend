/**
 * The targeted reads on small fixtures with hand-worked answers (planning spec ff-mcp-and-agent-spec §2, MA-2 to
 * MA-6). Gated on TEST_DATABASE_URL. Uses teams YYA/YYB, players YY-*, games yy_*, season 2098 (and the current
 * season for search), removed afterwards.
 */
import test, { after, before, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { graphql } from 'graphql';
import type { Pool } from 'mysql2/promise';
import { closePool, getPool } from '../../db/pool.js';
import { schema } from '../../graphql/schema.js';
import { currentSeason } from '../pipeline/service/season.js';
import type { StatMetric } from './model/stats.model.js';
import { depthChartHistory } from './service/depth.service.js';
import { injuryHistory, type InjuryWeek } from './service/injury.service.js';
import { BadInputError } from './service/input.js';
import { depthChartRows, injuryReports } from './service/reference.service.js';
import { searchPlayers } from './service/search.service.js';
import { playerStats, type StatsArgs } from './service/stats.service.js';

const testUrl = process.env.TEST_DATABASE_URL;
const onTestDb = Boolean(testUrl) && process.env.DATABASE_URL === testUrl;
const SEASON = 2098;
const ACE = 'YY-0000001'; // WR, YYA
const BEA = 'YY-0000002'; // WR, YYB, accented name
const CAM = 'YY-0000003'; // RB, traded YYA to YYB after week 2
const KAI = 'YY-0000004'; // K
const LEE = 'YY-0000005'; // linebacker: never served
const FREE = 'YY-0000006'; // WR, no team
const FORMATION = 990001;
const RETURNS = 990002;
/** The clock for the history tests: week 5 is played, week 6 is not. */
const NOW = new Date('2098-10-13T16:00:00Z');
const SINCE = '2098-09-01';

describe('targeted reads', { skip: onTestDb ? false : 'set DATABASE_URL=TEST_DATABASE_URL to run' }, () => {
  let pool: Pool;

  const clean = async (): Promise<void> => {
    await pool.query("DELETE FROM depth_chart WHERE team IN ('YYA', 'YYB')");
    await pool.query("DELETE FROM position WHERE pos_id IN (990011, 990012)");
    await pool.query('DELETE FROM position_group WHERE pos_grp_id IN (?)', [[FORMATION, RETURNS]]);
    await pool.query('DELETE FROM injury_report WHERE season = ?', [SEASON]);
    await pool.query("DELETE FROM player_week_stat WHERE player_id LIKE 'YY-%'");
    await pool.query("DELETE FROM team_week_stat WHERE team IN ('YYA', 'YYB')");
    await pool.query("DELETE FROM game WHERE game_id LIKE 'yy_%'");
    await pool.query("DELETE FROM player WHERE gsis_id LIKE 'YY-%'");
    await pool.query("DELETE FROM team WHERE team_abbr IN ('YYA', 'YYB')");
  };
  const statRow = (week: number, playerId: string, team: string, targets: number | null, yards: number | null, extra: Record<string, unknown> = {}) =>
    pool.query('INSERT INTO player_week_stat SET ?', [{ season: SEASON, season_type: 'REG', week, player_id: playerId, team, targets, receiving_yards: yards, ...extra }]);

  before(() => {
    pool = getPool();
  });
  beforeEach(async () => {
    await clean();
    await pool.query("INSERT INTO team (team_abbr, team_name) VALUES ('YYA', 'Yonder Aces'), ('YYB', 'Yonder Bears')");
    await pool.query('INSERT INTO player (gsis_id, display_name, position_group, position, latest_team) VALUES ?', [
      [
        [ACE, 'Ace Yonderling', 'WR', 'WR', 'YYA'],
        [BEA, 'Béa Yonderling', 'WR', 'WR', 'YYB'],
        [CAM, "Cam O'Yonder", 'RB', 'RB', 'YYB'],
        [KAI, 'Kai 100%_Yonder!', 'SPEC', 'K', 'YYA'],
        [LEE, 'Lee Yonderling', 'LB', 'LB', 'YYA'],
        [FREE, 'Free Yonder', 'WR', 'WR', null],
      ],
    ]);
    // YYA plays weeks 1 to 6 (week 4 is its bye); the opponent doesn't matter, so YYB is it
    const games: [number, string][] = [[1, '2098-09-07'], [2, '2098-09-14'], [3, '2098-09-21'], [5, '2098-10-05'], [6, '2098-10-19']];
    await pool.query('INSERT INTO game (game_id, season, game_type, week, gameday, home_team, away_team, home_score, away_score) VALUES ?', [
      games.map(([week, day]) => [`yy_${String(week)}`, SEASON, 'REG', week, day, 'YYA', 'YYB', week < 6 ? 20 : null, week < 6 ? 10 : null]),
    ]);
  });
  after(async () => {
    await clean();
    await closePool();
  });

  // ------------------------------------------------------------- search

  describe('searchPlayers', () => {
    beforeEach(async () => {
      for (const id of [ACE, BEA, CAM, KAI, LEE]) {
        await pool.query('INSERT INTO player_week_stat (season, season_type, week, player_id) VALUES (?, ?, 1, ?)', [currentSeason(), 'REG', id]);
      }
    });
    const ids = async (args: Parameters<typeof searchPlayers>[1]) => (await searchPlayers(pool, args)).items.map((player) => player.id);

    test('part of a name, ignoring case and accents; positions outside the list are left out', async () => {
      assert.deepEqual(await ids({ name: 'YONDERLING', limit: 20 }), [ACE, BEA]);
      assert.deepEqual(await ids({ name: 'bea yonderling', limit: 20 }), [BEA]);
      assert.deepEqual(await ids({ name: "o'yon", limit: 20 }), [CAM]);
    });
    test('LIKE characters are plain text, and SQL text finds nothing', async () => {
      assert.deepEqual(await ids({ name: '100%_', limit: 20 }), [KAI]);
      assert.deepEqual(await ids({ name: 'yonder!', limit: 20 }), [KAI]);
      for (const name of ['%%', '__', "' OR 1=1 --", "x'; DROP TABLE player; --"]) assert.deepEqual(await ids({ name, limit: 20 }), [], name);
    });
    test('team and position narrow it; team defenses are found by name, team and position', async () => {
      assert.deepEqual(await ids({ team: 'yya', limit: 20 }), [ACE, KAI, 'DEF-YYA']);
      assert.deepEqual(await ids({ team: 'YYA', position: 'K', limit: 20 }), [KAI]);
      assert.deepEqual(await ids({ name: 'yonder bears', limit: 20 }), ['DEF-YYB']);
      assert.deepEqual(await ids({ team: 'YYB', position: 'DEF', limit: 20 }), ['DEF-YYB']);
    });
    test('an exact name comes first, and a cut list says so', async () => {
      await pool.query("UPDATE player SET display_name = 'Yonder' WHERE gsis_id = ?", [CAM]);
      const found = await searchPlayers(pool, { name: 'yonder', limit: 2 });
      assert.deepEqual([found.items.map((player) => player.id), found.truncated], [[CAM, ACE], true]);
      assert.equal((await searchPlayers(pool, { name: 'yonder', limit: 50 })).truncated, false);
    });
    test('nothing to search by, or a bound broken, is refused', async () => {
      for (const args of [{ limit: 20 }, { name: 'x', limit: 20 }, { name: 'x'.repeat(65), limit: 20 }, { name: 'ok', limit: 0 }, { name: 'ok', limit: 51 }, { team: 'K', limit: 5 }, { team: "KC' --", limit: 5 }]) {
        await assert.rejects(searchPlayers(pool, args), BadInputError, JSON.stringify(args));
      }
    });
  });

  // -------------------------------------------------------------- stats

  describe('playerStats', () => {
    const base: StatsArgs = { season: SEASON, metrics: ['TARGETS'], groupBy: 'TOTAL', direction: 'DESC', limit: 10 };
    const totals = async (args: Partial<StatsArgs>) =>
      (await playerStats(pool, { ...base, ...args })).rows.map((row) => [row.playerId, row.week, row.team, row.weeksPlayed, ...row.values.map((value) => value.value)]);

    beforeEach(async () => {
      await statRow(1, ACE, 'YYA', 9, 100);
      await statRow(2, ACE, 'YYA', 1, 10);
      await statRow(3, ACE, 'YYA', 2, null);
      await statRow(1, BEA, 'YYB', 5, 50);
      await statRow(2, BEA, 'YYB', 7, 70);
      await statRow(1, CAM, 'YYA', 4, null);
      await statRow(3, CAM, 'YYB', 8, null);
      await statRow(3, LEE, 'YYA', 99, 99);
      await statRow(2, KAI, 'YYA', null, null, { fg_made: 3, fg_missed: 1, fg_blocked: 1, fg_made_50_59: 1, fg_made_60_: 1, pat_made: 2 });
    });

    test('adds up each player over the range before sorting and limiting', async () => {
      // one week's best is ACE (9); over weeks 1-2 BEA has the most
      assert.deepEqual(await totals({ sortBy: 'TARGETS', fromWeek: 1, toWeek: 2, limit: 1 }), [[BEA, null, 'YYB', 2, 12]]);
    });
    test('a tie is broken by name, a traded player shows his latest team, nulls are last either way', async () => {
      assert.deepEqual(await totals({ sortBy: 'TARGETS' }), [
        [ACE, null, 'YYA', 3, 12],
        [BEA, null, 'YYB', 2, 12],
        [CAM, null, 'YYB', 2, 12],
      ]);
      const yards = { metrics: ['RECEIVING_YARDS'] as StatMetric[], sortBy: 'RECEIVING_YARDS' as StatMetric };
      assert.deepEqual((await totals(yards)).map((row) => [row[0], row[4]]), [[BEA, 120], [ACE, 110], [CAM, null]]);
      assert.deepEqual((await totals({ ...yards, direction: 'ASC' })).map((row) => row[0]), [ACE, BEA, CAM]);
    });
    test('the last N weeks are the newest with stats, and a half-played week says so', async () => {
      const result = await playerStats(pool, { ...base, sortBy: 'TARGETS', lastWeeks: 2 });
      assert.deepEqual([result.fromWeek, result.toWeek, result.lastWeekComplete], [2, 3, true]);
      await statRow(6, ACE, 'YYA', 1, 1);
      const unfinished = await playerStats(pool, { ...base, sortBy: 'TARGETS', lastWeeks: 1 });
      assert.deepEqual([unfinished.fromWeek, unfinished.toWeek, unfinished.lastWeekComplete], [6, 6, false]);
    });
    test('per week, by ID: a week without a row is absent, not zero; unknown IDs are named', async () => {
      const result = await playerStats(pool, { ...base, groupBy: 'WEEK', playerIds: [CAM, 'YY-9999999', 'x'] });
      assert.deepEqual(result.rows.map((row) => [row.week, row.team, row.values[0]!.value]), [[1, 'YYA', 4], [3, 'YYB', 8]]);
      assert.deepEqual(result.unknownIds, ['YY-9999999', 'x']);
    });
    test('kicking counts blocked kicks as missed; team defense reads both teams and the score', async () => {
      assert.deepEqual(await totals({ metrics: ['FIELD_GOALS_MADE', 'FIELD_GOALS_MISSED', 'FIELD_GOALS_MADE_50_PLUS', 'EXTRA_POINTS_MADE'], sortBy: 'FIELD_GOALS_MADE' }), [[KAI, null, 'YYA', 1, 3, 2, 2, 2]]);
      await pool.query('INSERT INTO team_week_stat (season, season_type, week, team, opponent_team, game_id, passing_yards, rushing_yards, def_sacks, def_tds, special_teams_tds) VALUES ?', [
        [[SEASON, 'REG', 1, 'YYA', 'YYB', 'yy_1', 200, 100, 3, 1, 1], [SEASON, 'REG', 1, 'YYB', 'YYA', 'yy_1', 150, 25, 0, 0, null]],
      ]);
      assert.deepEqual(await totals({ metrics: ['DEFENSE_SACKS', 'DEFENSE_TDS', 'POINTS_ALLOWED', 'YARDS_ALLOWED'], playerIds: ['DEF-YYA', 'DEF-YYB'] }), [
        ['DEF-YYA', null, 'YYA', 1, 3, 2, 10, 175],
        ['DEF-YYB', null, 'YYB', 1, 0, 0, 20, 300],
      ]);
    });
    test('a season with nothing loaded is empty, not an error', async () => {
      const result = await playerStats(pool, { ...base, season: 2099, sortBy: 'TARGETS' });
      assert.deepEqual([result.fromWeek, result.rows, result.truncated], [0, [], false]);
    });
    test('bad arguments are refused', async () => {
      const bad: Partial<StatsArgs>[] = [
        {}, // no IDs and no sortBy
        { sortBy: 'CARRIES' },
        { sortBy: 'TARGETS', fromWeek: 1 },
        { sortBy: 'TARGETS', fromWeek: 3, toWeek: 2 },
        { sortBy: 'TARGETS', fromWeek: 0, toWeek: 2 },
        { sortBy: 'TARGETS', fromWeek: 1, toWeek: 19 },
        { sortBy: 'TARGETS', lastWeeks: 2, fromWeek: 1, toWeek: 2 },
        { sortBy: 'TARGETS', lastWeeks: 19 },
        { sortBy: 'TARGETS', limit: 51 },
        { sortBy: 'TARGETS', season: 1 },
        { sortBy: 'TARGETS', metrics: [] },
        { sortBy: 'TARGETS', metrics: ['TARGETS', 'TARGETS'] },
        { sortBy: 'TARGETS', metrics: ['TARGETS', 'FIELD_GOALS_MADE'] },
        { sortBy: 'TARGETS', positions: ['K'] },
        { sortBy: 'TARGETS', positions: [] },
        { playerIds: [] },
        { playerIds: ['DEF-YYA'] },
        { playerIds: Array.from({ length: 51 }, (_unused, index) => `p${String(index)}`) },
        { playerIds: ['x'.repeat(17)] },
      ];
      for (const args of bad) await assert.rejects(playerStats(pool, { ...base, ...args }), BadInputError, JSON.stringify(args));
      assert.deepEqual((await playerStats(pool, { ...base, playerIds: ["' OR 1=1 --"] })).rows, []);
    });
  });

  // ----------------------------------------------------------- injuries

  describe('injuryHistory', () => {
    const report = (week: number, team: string, playerId: string, status: string | null, practice: string | null = 'Limited') =>
      pool.query('INSERT INTO injury_report (season, game_type, team, week, gsis_id, report_status, practice_status, practice_primary_injury) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [SEASON, 'REG', team, week, playerId, status, practice, 'Knee']);
    const weeksOf = async (playerId: string, changesOnly = false, since = SINCE): Promise<InjuryWeek[]> =>
      (await injuryHistory(pool, [playerId], since, changesOnly, NOW)).players[0]!.weeks;
    const short = (week: InjuryWeek) => [week.week, week.team, week.listing, week.gameStatus, week.comparison];

    test('changed, same, not listed, a bye, the season start, and a game not played yet', async () => {
      await report(1, 'YYA', ACE, 'Questionable');
      await report(2, 'YYA', ACE, 'Questionable');
      await report(3, 'YYA', LEE, 'Out');
      await report(5, 'YYA', ACE, 'Out', 'Did not');
      await report(6, 'YYA', ACE, null, 'Full');
      const weeks = await weeksOf(ACE);
      assert.deepEqual(weeks.map(short), [
        [1, 'YYA', 'LISTED', 'Questionable', 'NOT_COMPARABLE'],
        [2, 'YYA', 'LISTED', 'Questionable', 'SAME'],
        [3, 'YYA', 'NOT_LISTED', null, 'CHANGED'],
        [5, 'YYA', 'LISTED', 'Out', 'CHANGED'], // week 4 is the bye: compared with week 3
        [6, 'YYA', 'LISTED', null, 'CHANGED'], // not played yet, but already reported
      ]);
      assert.deepEqual([weeks[3]!.previous!.week, weeks[3]!.previous!.listing, weeks[3]!.primaryInjury], [3, 'NOT_LISTED', 'Knee']);
      assert.deepEqual((await weeksOf(ACE, true)).map((week) => week.week), [1, 3, 5, 6]);
    });
    test('a missing report is unknown: never healthy, never the same, also for the week after it', async () => {
      await report(1, 'YYA', LEE, 'Out');
      await report(2, 'YYA', LEE, 'Out');
      // week 3: no report of YYA at all
      await report(5, 'YYA', LEE, 'Out');
      const weeks = await weeksOf(ACE);
      assert.deepEqual(weeks.map(short), [
        [1, 'YYA', 'NOT_LISTED', null, 'NOT_COMPARABLE'],
        [2, 'YYA', 'NOT_LISTED', null, 'SAME'],
        [3, 'YYA', 'NO_REPORT', null, 'NOT_COMPARABLE'],
        [5, 'YYA', 'NOT_LISTED', null, 'NOT_COMPARABLE'],
      ]);
      // unknown weeks are kept when only changes are asked for
      assert.deepEqual((await weeksOf(ACE, true)).map((week) => week.week), [1, 3, 5]);
    });
    test('a practice change alone counts', async () => {
      await report(1, 'YYA', ACE, null, 'Limited');
      await report(2, 'YYA', ACE, null, 'Full');
      assert.equal((await weeksOf(ACE))[1]!.comparison, 'CHANGED');
    });
    test('a traded player is read on the team he was on that week', async () => {
      await report(1, 'YYA', CAM, 'Questionable');
      await statRow(2, CAM, 'YYA', 1, 1);
      await report(2, 'YYA', LEE, 'Out');
      await report(3, 'YYB', CAM, 'Out');
      await report(5, 'YYB', BEA, 'Out');
      const weeks = await weeksOf(CAM);
      assert.deepEqual(weeks.map((week) => [week.week, week.team, week.listing, week.comparison, week.teamInferred]), [
        [1, 'YYA', 'LISTED', 'NOT_COMPARABLE', false],
        [2, 'YYA', 'NOT_LISTED', 'CHANGED', false],
        [3, 'YYB', 'LISTED', 'CHANGED', false],
        [5, 'YYB', 'NOT_LISTED', 'CHANGED', true], // no row that week: the nearest earlier team
      ]);
    });
    test('weeks start at the date, but the first one is still compared with the week before it', async () => {
      await report(2, 'YYA', ACE, 'Questionable');
      await report(3, 'YYA', ACE, 'Out');
      assert.deepEqual((await weeksOf(ACE, false, '2098-09-21')).map((week) => [week.week, week.comparison]), [[3, 'CHANGED'], [5, 'NOT_COMPARABLE']]);
    });
    test('MA-5: team defenses are not covered, unknown IDs are named, a player with no team has no weeks', async () => {
      const result = await injuryHistory(pool, ['DEF-YYA', 'DEF-ZZZ', 'YY-9999999', FREE], SINCE, false, NOW);
      assert.deepEqual([result.notCovered, result.unknownIds], [['DEF-YYA'], ['YY-9999999', 'DEF-ZZZ']]);
      assert.deepEqual(result.players.map((player) => [player.playerId, player.weeks, player.coverage.first]), [[FREE, [], null]]);
    });
    test('bad dates and counts are refused', async () => {
      for (const since of ['2098-10-14', '2097-10-01', '2098-02-30', 'yesterday', '2098-9-1', "2098-09-01' --", '']) {
        await assert.rejects(injuryHistory(pool, [ACE], since, false, NOW), BadInputError, since);
        await assert.rejects(depthChartHistory(pool, [ACE], since, NOW), BadInputError, since);
      }
      for (const playerIds of [[], Array.from({ length: 51 }, () => ACE), ['x'.repeat(17)]]) {
        await assert.rejects(injuryHistory(pool, playerIds, SINCE, false, NOW), BadInputError);
        await assert.rejects(depthChartHistory(pool, playerIds, SINCE, NOW), BadInputError);
      }
    });
  });

  // -------------------------------------------------------- depth chart

  describe('depthChartHistory', () => {
    /** Writes one snapshot: each row is [team, player, rank, formation?]. */
    const snapshot = async (day: string, rows: [string, string | null, number, number?][]): Promise<void> => {
      const slotOf = (formation: number) => (formation === RETURNS ? 2 : 1);
      await pool.query('INSERT INTO depth_chart (dt, team, gsis_id, pos_grp_id, pos_id, pos_slot, pos_rank) VALUES ?', [
        rows.map(([team, playerId, rank, formation = FORMATION]) => [`${day} 07:00:00`, team, playerId, formation, formation === RETURNS ? 990012 : 990011, slotOf(formation), rank]),
      ]);
    };
    const historyOf = async (playerId: string, since = '2098-09-02') => (await depthChartHistory(pool, [playerId], since, NOW)).players[0]!;
    const changesOf = async (playerId: string, since?: string) =>
      (await historyOf(playerId, since)).changes.map((change) => [
        change.previousObservedAt.toISOString().slice(5, 10),
        change.observedAt.toISOString().slice(5, 10),
        change.before.map((slot) => `${slot.team} ${slot.position}${String(slot.rank)}`),
        change.after.map((slot) => `${slot.team} ${slot.position}${String(slot.rank)}`),
      ]);

    beforeEach(async () => {
      await pool.query('INSERT INTO position_group (pos_grp_id, pos_grp) VALUES (?, ?), (?, ?)', [FORMATION, 'Base', RETURNS, 'Returns']);
      await pool.query("INSERT INTO `position` (pos_id, pos_name, pos_abb) VALUES (990011, 'Receiver', 'WR'), (990012, 'Returner', 'KR')");
    });

    test('a promotion, unchanged days, a removal and a return', async () => {
      await snapshot('2098-09-01', [['YYA', ACE, 2], ['YYA', LEE, 1]]);
      await snapshot('2098-09-02', [['YYA', ACE, 2], ['YYA', LEE, 1]]);
      await snapshot('2098-09-03', [['YYA', ACE, 1], ['YYA', LEE, 2]]);
      await snapshot('2098-09-04', [['YYA', ACE, 1]]);
      await snapshot('2098-09-05', [['YYA', LEE, 1]]);
      await snapshot('2098-09-06', [['YYA', LEE, 1]]);
      await snapshot('2098-09-07', [['YYA', ACE, 1]]);
      assert.deepEqual(await changesOf(ACE), [
        ['09-02', '09-03', ['YYA WR2'], ['YYA WR1']],
        ['09-04', '09-05', ['YYA WR1'], []],
        ['09-06', '09-07', [], ['YYA WR1']],
      ]);
      const { baseline, coverage } = await historyOf(ACE);
      // the baseline is the last snapshot at or before the date's first moment
      assert.deepEqual([baseline!.observedAt.toISOString(), baseline!.slots.map((slot) => [slot.formation, slot.position, slot.slot, slot.rank])], ['2098-09-01T07:00:00.000Z', [['Base', 'WR', 1, 2]]]);
      assert.deepEqual([coverage.startsAfterSince, coverage.unmatchedRows], [false, 0]);
    });
    test('a day with no snapshot of his team proves nothing', async () => {
      await snapshot('2098-09-01', [['YYA', ACE, 1], ['YYB', BEA, 1]]);
      await snapshot('2098-09-03', [['YYB', BEA, 1]]);
      await snapshot('2098-09-05', [['YYA', ACE, 1], ['YYB', BEA, 2]]);
      assert.deepEqual(await changesOf(ACE), []);
      assert.deepEqual(await changesOf(BEA), [['09-03', '09-05', ['YYB WR1'], ['YYB WR2']]]);
    });
    test('gone and back with the same place is two changes', async () => {
      await snapshot('2098-09-01', [['YYA', ACE, 1]]);
      await snapshot('2098-09-03', [['YYA', LEE, 1]]);
      await snapshot('2098-09-04', [['YYA', ACE, 1]]);
      assert.deepEqual(await changesOf(ACE), [['09-01', '09-03', ['YYA WR1'], []], ['09-03', '09-04', [], ['YYA WR1']]]);
    });
    test('a change of team shows as places on the new team', async () => {
      await snapshot('2098-09-01', [['YYA', CAM, 1], ['YYB', BEA, 1]]);
      await snapshot('2098-09-03', [['YYA', ACE, 1], ['YYB', CAM, 2], ['YYB', BEA, 1]]);
      assert.deepEqual(await changesOf(CAM), [['09-01', '09-03', ['YYA WR1'], ['YYB WR2']]]);
    });
    test('several places at once, and a second role added', async () => {
      await snapshot('2098-09-01', [['YYA', ACE, 1]]);
      await snapshot('2098-09-03', [['YYA', ACE, 1], ['YYA', ACE, 1, RETURNS]]);
      assert.deepEqual(await changesOf(ACE), [['09-01', '09-03', ['YYA WR1'], ['YYA WR1', 'YYA KR1']]]);
    });
    test('a start before the first snapshot says so; unmatched rows are counted; no snapshot at all is unknown', async () => {
      await snapshot('2098-09-10', [['YYA', ACE, 1], ['YYA', null, 2]]);
      const { coverage, baseline, changes } = await historyOf(ACE, '2098-09-02');
      assert.deepEqual([coverage.startsAfterSince, coverage.unmatchedRows, baseline!.observedAt.toISOString().slice(0, 10), changes], [true, 1, '2098-09-10', []]);
      assert.deepEqual([(await historyOf(FREE)).baseline, (await historyOf(BEA)).baseline, (await historyOf(BEA)).coverage.startsAfterSince], [null, null, true]);
      // on his team's chart never: known to be absent
      assert.deepEqual((await historyOf(KAI)).baseline!.slots, []);
      const result = await depthChartHistory(pool, ['DEF-YYA', 'YY-9999999'], '2098-09-02', NOW);
      assert.deepEqual([result.notCovered, result.unknownIds, result.players], [['DEF-YYA'], ['YY-9999999'], []]);
    });
    test('the reference read pages through the same stored rows', async () => {
      await snapshot('2098-09-01', [['YYA', ACE, 1], ['YYA', LEE, 2], ['YYA', ACE, 1, RETURNS]]);
      const first = await depthChartRows(pool, SEASON, 'YYA', null, 2);
      const second = await depthChartRows(pool, SEASON, 'YYA', first.nextCursor, 2);
      assert.deepEqual([...first.rows, ...second.rows].map((row) => [row.gsis_id, row.pos_grp, row.pos_rank]), [[ACE, 'Base', 1], [LEE, 'Base', 2], [ACE, 'Returns', 1]]);
      assert.equal(second.nextCursor, null);
    });
  });

  test('the injury reference read pages through stored rows; a made-up cursor is refused', async () => {
    await pool.query('INSERT INTO injury_report (season, game_type, team, week, gsis_id) VALUES ?', [[[SEASON, 'REG', 'YYA', 1, ACE], [SEASON, 'REG', 'YYA', 2, ACE], [SEASON, 'REG', 'YYB', 2, BEA]]]);
    const first = await injuryReports(pool, SEASON, null, 2);
    const second = await injuryReports(pool, SEASON, first.nextCursor, 2);
    assert.deepEqual([...first.rows, ...second.rows].map((row) => [row.week, row.gsis_id]), [[1, ACE], [2, ACE], [2, BEA]]);
    for (const cursor of ['x', 'bnVsbA', Buffer.from('[1,2]').toString('base64url'), Buffer.from('[{},1,1,1]').toString('base64url')]) {
      await assert.rejects(injuryReports(pool, SEASON, cursor, 2), BadInputError, cursor);
    }
  });

  test('MA-6: the GraphQL layer reports BAD_INPUT, and refuses a metric or position that does not exist', async () => {
    const contextValue = { identity: { uid: 'zz', authTime: 1 }, user: { id: 'zz', isOperator: false } };
    const bad = await graphql({ schema, source: '{ searchPlayers { truncated } }', contextValue });
    assert.equal(bad.errors?.[0]?.extensions.code, 'BAD_INPUT');
    for (const source of [
      '{ playerStats(input: { metrics: [PASSWORD], groupBy: TOTAL, sortBy: TARGETS }) { season } }',
      '{ playerStats(input: { metrics: [TARGETS], groupBy: TOTAL, sortBy: "targets; DROP TABLE player" }) { season } }',
      '{ searchPlayers(position: LB) { truncated } }',
    ]) {
      assert.ok((await graphql({ schema, source, contextValue })).errors?.length, source);
    }
  });
});
