/**
 * Current injury status (owner, 2026-11-29): each player's row in his team's latest weekly report
 * of the newest season; a player who dropped off that report has no status. Gated on
 * TEST_DATABASE_URL, like the pipeline integration tests. Uses season 2099 and teams ZZA/ZZB so it
 * never touches loaded data, and removes its rows afterwards.
 */
import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import mysql, { type Pool } from 'mysql2/promise';
import { findCurrentInjuries } from './nfl.model.js';

const url = process.env.TEST_DATABASE_URL;
const SEASON = 2099;
const TEAMS = ['ZZA', 'ZZB'];
const PLAYERS = ['ZZ-0000001', 'ZZ-0000002', 'ZZ-0000003', 'ZZ-0000004'];

describe('current injury status', { skip: url ? false : 'set TEST_DATABASE_URL to run' }, () => {
  let pool: Pool;

  /** Removes this test's rows (children first: injury_report references team and player). */
  const removeRows = async (): Promise<void> => {
    await pool.query('DELETE FROM injury_report WHERE season = ?', [SEASON]);
    await pool.query('DELETE FROM player WHERE gsis_id IN (?)', [PLAYERS]);
    await pool.query('DELETE FROM team WHERE team_abbr IN (?)', [TEAMS]);
  };

  before(async () => {
    pool = mysql.createPool({ uri: url!, connectionLimit: 2 });
    await removeRows();
    await pool.query('INSERT INTO team (team_abbr) VALUES ?', [TEAMS.map((team) => [team])]);
    await pool.query('INSERT INTO player (gsis_id) VALUES ?', [PLAYERS.map((id) => [id])]);
    // ZZA reported weeks 6 and 12; ZZB is on its week-12 bye, so its latest report is week 11
    const report = (week: number, team: string, player: string, status: string | null) => [
      SEASON, 'REG', team, week, player, status, 'Limited Participation in Practice',
    ];
    await pool.query(
      'INSERT INTO injury_report (season, game_type, team, week, gsis_id, report_status, practice_status) VALUES ?',
      [[
        report(6, 'ZZA', PLAYERS[0], 'Questionable'), // listed in week 6 only: off the report now
        report(6, 'ZZA', PLAYERS[1], 'Questionable'),
        report(12, 'ZZA', PLAYERS[1], 'Out'), // still listed in week 12
        report(12, 'ZZA', PLAYERS[2], 'Questionable'),
        report(11, 'ZZB', PLAYERS[3], 'Doubtful'), // team on bye in week 12
      ]],
    );
  });

  after(async () => {
    await removeRows();
    await pool.end();
  });

  test('a player off his team’s latest report has no status; a bye week keeps the previous report', async () => {
    const rows = await findCurrentInjuries(pool);
    const byPlayer = new Map(rows.map((row) => [row.gsis_id, row.report_status]));
    assert.equal(byPlayer.has(PLAYERS[0]), false);
    assert.equal(byPlayer.get(PLAYERS[1]), 'Out');
    assert.equal(byPlayer.get(PLAYERS[2]), 'Questionable');
    assert.equal(byPlayer.get(PLAYERS[3]), 'Doubtful');
    // only the newest season counts
    assert.ok(rows.length <= 3 + 1);
  });
});
