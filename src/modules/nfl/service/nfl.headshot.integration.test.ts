/**
 * Player headshots (tracker F04; planning spec ff-player-explorer-spec §9.1): seasonPlayers serves
 * player.headshot as headshotUrl, https only, and null for team defenses. Gated on
 * TEST_DATABASE_URL like the other integration tests. Uses season 2099 and players ZZ-00000H*, so it
 * never touches loaded data, and removes its rows afterwards. Adds a test team (ZZH) and, on an empty
 * database, the ACT roster status, so it runs in CI.
 */
import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { seasonPlayers } from './nfl.service.js';

const url = process.env.TEST_DATABASE_URL;
const SEASON = 2099;
const HTTPS_URL = 'https://static.www.nfl.com/image/private/f_auto,q_auto/league/zz-test';
const PLAYERS: [string, string | null][] = [
  ['ZZ-00000H1', HTTPS_URL],
  ['ZZ-00000H2', 'http://static.www.nfl.com/zz-test.png'],
  ['ZZ-00000H3', null],
];

/** A test team, so at least one synthesized DEF row exists even on an empty database (CI). */
const TEAM = 'ZZH';

describe('player headshots', { skip: url ? false : 'set TEST_DATABASE_URL to run' }, () => {
  let pool: Pool;
  /** True when this test added the ACT roster status (an empty database has no dictionary rows). */
  let addedActStatus = false;

  /** Removes this test's rows. */
  const removeRows = async (): Promise<void> => {
    await pool.query('DELETE FROM player WHERE gsis_id IN (?)', [PLAYERS.map(([id]) => id)]);
    await pool.query('DELETE FROM team WHERE team_abbr = ?', [TEAM]);
  };

  before(async () => {
    pool = mysql.createPool({ uri: url!, connectionLimit: 2 });
    await removeRows();
    // player.status has a foreign key to the nflverse roster-status dictionary (sql/0017)
    const [act] = await pool.query<RowDataPacket[]>("SELECT status FROM roster_status WHERE status = 'ACT'");
    if (act.length === 0) {
      await pool.query("INSERT INTO roster_status (status, description) VALUES ('ACT', 'Active')");
      addedActStatus = true;
    }
    await pool.query('INSERT INTO team (team_abbr, team_name) VALUES (?, ?)', [TEAM, 'Test Team']);
    // active quarterbacks with no last season qualify for any season's list
    await pool.query(
      'INSERT INTO player (gsis_id, display_name, position_group, position, status, headshot) VALUES ?',
      [PLAYERS.map(([id, headshot]) => [id, `Test ${id}`, 'QB', 'QB', 'ACT', headshot])],
    );
  });

  after(async () => {
    await removeRows();
    if (addedActStatus) await pool.query("DELETE FROM roster_status WHERE status = 'ACT'");
    await pool.end();
  });

  test('https headshots are served; http and missing ones are null; DEF rows have none', async () => {
    const players = await seasonPlayers(pool, SEASON);
    const byId = new Map(players.map((player) => [player.id, player]));
    assert.equal(byId.get('ZZ-00000H1')?.headshotUrl, HTTPS_URL);
    assert.equal(byId.get('ZZ-00000H2')?.headshotUrl, null);
    assert.equal(byId.get('ZZ-00000H3')?.headshotUrl, null);
    const defenses = players.filter((player) => player.position === 'DEF');
    assert.ok(defenses.length > 0);
    assert.ok(defenses.every((player) => player.headshotUrl === null));
  });
});
