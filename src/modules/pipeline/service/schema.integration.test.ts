/**
 * Schema check: the database built from every file in sql/ has the structure the decisions require
 * (ADR-0022 to ADR-0029, ADR-0031, ADR-0038; schema principles review R1, R3, R9, R23, R40, R42, R44, R46;
 * platform integration spec §2 and §10 task 3) and every column the
 * dataset registry writes exists. Gated on TEST_DATABASE_URL, like the load integration tests.
 */
import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { datasets } from './datasets.js';
import { getPool, closePool } from '../../../db/pool.js';

const url = process.env.TEST_DATABASE_URL;

/** The 21 platform tables of migration 0018 (platform integration spec §2.2). */
const PLATFORM_TABLES = ['team_source', 'platform_user', 'user_platforms', 'platform_nfl_state', 'fantasy_league',
  'user_leagues', 'fantasy_league_scoring_rule', 'fantasy_league_position', 'fantasy_league_member', 'fantasy_team',
  'fantasy_team_co_owner', 'fantasy_roster_slot', 'fantasy_matchup_team', 'fantasy_matchup_slot', 'fantasy_transaction',
  'fantasy_transaction_roster', 'fantasy_transaction_player', 'fantasy_transaction_pick', 'fantasy_transaction_budget',
  'fantasy_league_sync', 'fantasy_league_capability'];

/** Every table of the schema, including the pipeline tables and users. */
const ALL_TABLES = ['team', 'player', 'game', 'player_week_stat', 'team_week_stat', 'roster', 'injury_report',
  'snap_count', 'depth_chart', 'play', 'source', 'player_source', 'game_source', 'stadium', 'position_group',
  'position', 'roster_status', 'ingest_ledger', 'job_run', 'users', 'user_logins', 'user_watch_list', ...PLATFORM_TABLES];

/** Foreign keys the decisions require, as `table.column -> parent.column` (composite keys joined by `+`). */
const REQUIRED_FOREIGN_KEYS = [
  'player_week_stat.player_id -> player.gsis_id', 'player_week_stat.game_id -> game.game_id',
  'team_week_stat.game_id -> game.game_id', 'roster.gsis_id -> player.gsis_id',
  'injury_report.gsis_id -> player.gsis_id', 'snap_count.game_id -> game.game_id',
  'snap_count.source_code+pfr_player_id -> player_source.source_code+source_player_id',
  'depth_chart.gsis_id -> player.gsis_id', 'depth_chart.pos_grp_id -> position_group.pos_grp_id',
  'depth_chart.pos_id -> position.pos_id', 'game.away_qb_id -> player.gsis_id', 'game.home_qb_id -> player.gsis_id',
  'game.stadium_id -> stadium.stadium_id', 'play.game_id -> game.game_id',
  'play.passer_player_id -> player.gsis_id', 'play.kicker_player_id -> player.gsis_id', 'play.id -> player.gsis_id',
  'play.solo_tackle_1_player_id -> player.gsis_id', 'play.assist_tackle_4_player_id -> player.gsis_id',
  'play.half_sack_2_player_id -> player.gsis_id', 'play.posteam -> team.team_abbr',
  'player.status -> roster_status.status', 'player_source.gsis_id -> player.gsis_id', 'player_source.source_code -> source.source_code',
  'game_source.game_id -> game.game_id', 'game_source.source_code -> source.source_code',
  // platform tables: composite keys prove a child belongs to the same league and platform (R5, R8)
  'team_source.team_abbr -> team.team_abbr', 'user_platforms.user_id -> users.user_id', 'user_logins.user_id -> users.user_id',
  'user_watch_list.user_id -> users.user_id', 'user_watch_list.gsis_id -> player.gsis_id', 'user_watch_list.team_abbr -> team.team_abbr',
  'user_platforms.source_code+source_user_id -> platform_user.source_code+source_user_id',
  'user_leagues.league_id+source_code -> fantasy_league.id+source_code',
  'fantasy_league_member.league_id+source_code -> fantasy_league.id+source_code',
  'fantasy_league_member.source_code+source_user_id -> platform_user.source_code+source_user_id',
  'fantasy_team.league_id+owner_source_user_id -> fantasy_league_member.league_id+source_user_id',
  'fantasy_team_co_owner.league_id+roster_id -> fantasy_team.league_id+roster_id',
  'fantasy_team_co_owner.league_id+source_user_id -> fantasy_league_member.league_id+source_user_id',
  'fantasy_roster_slot.league_id+roster_id -> fantasy_team.league_id+roster_id',
  'fantasy_roster_slot.gsis_id -> player.gsis_id', 'fantasy_roster_slot.team_abbr -> team.team_abbr',
  'fantasy_matchup_slot.league_id+week+roster_id -> fantasy_matchup_team.league_id+week+roster_id',
  'fantasy_transaction.league_id+creator_source_user_id -> fantasy_league_member.league_id+source_user_id',
  'fantasy_transaction_player.league_id+source_transaction_id -> fantasy_transaction.league_id+source_transaction_id',
  'fantasy_transaction_pick.league_id+previous_owner_roster_id -> fantasy_team.league_id+roster_id',
  'fantasy_transaction_budget.league_id+receiver_roster_id -> fantasy_team.league_id+roster_id',
];

describe('schema check', { skip: url ? false : 'set TEST_DATABASE_URL to run' }, () => {
  let pool: Pool;
  const query = async (sql: string): Promise<RowDataPacket[]> => (await pool.query<RowDataPacket[]>(sql))[0];

  before(() => {
    pool = mysql.createPool({ uri: url!, supportBigNumbers: true, timezone: 'Z', connectionLimit: 2 });
  });
  after(async () => {
    await pool.end();
    await closePool();
  });

  test('every table exists, has a primary key and carries created_at and updated_at (R1, ADR-0029)', async () => {
    const tables = (await query('SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()')).map((row) => row.name);
    assert.deepEqual([...tables].sort(), [...ALL_TABLES].sort());
    const keyed = new Set((await query("SELECT DISTINCT TABLE_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND INDEX_NAME = 'PRIMARY'")).map((row) => row.name));
    assert.deepEqual(ALL_TABLES.filter((table) => !keyed.has(table)), []);
    for (const column of ['created_at', 'updated_at']) {
      const stamped = new Set((await query(`SELECT TABLE_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = '${column}' AND IS_NULLABLE = 'NO'`)).map((row) => row.name));
      assert.deepEqual(ALL_TABLES.filter((table) => !stamped.has(table)), [], `${column} missing`);
    }
  });

  test('the required foreign keys exist, all named for their table (ADR-0022, ADR-0023, ADR-0025, R44)', async () => {
    const rows = await query(
      `SELECT CONSTRAINT_NAME AS name, TABLE_NAME AS child, REFERENCED_TABLE_NAME AS parent,
              GROUP_CONCAT(COLUMN_NAME ORDER BY ORDINAL_POSITION SEPARATOR '+') AS child_columns,
              GROUP_CONCAT(REFERENCED_COLUMN_NAME ORDER BY ORDINAL_POSITION SEPARATOR '+') AS parent_columns
         FROM information_schema.KEY_COLUMN_USAGE
        WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL
        GROUP BY CONSTRAINT_NAME, TABLE_NAME, REFERENCED_TABLE_NAME`,
    );
    const present = new Set(rows.map((row) => `${row.child}.${row.child_columns} -> ${row.parent}.${row.parent_columns}`));
    assert.deepEqual(REQUIRED_FOREIGN_KEYS.filter((key) => !present.has(key)), []);
    assert.equal(rows.length, 131); // 86 before 0018, which adds 41; 0019 adds user_logins -> users; 0020 adds user_watch_list's three
    assert.deepEqual(rows.filter((row) => /_ibfk_\d+$/.test(row.name)).map((row) => row.name), []);
    // All 48 player columns of play point at player (26 single-role, 22 numbered slots: ADR-0027).
    assert.equal(rows.filter((row) => row.child === 'play' && row.parent === 'player').length, 48);
    // The 14 numbered slot team columns carry no foreign key: 6 team keys remain on play.
    assert.equal(rows.filter((row) => row.child === 'play' && row.parent === 'team').length, 6);
  });

  test('no table exceeds the 64-index limit, and mapping-table columns are required (R23, R42)', async () => {
    const counts = await query('SELECT TABLE_NAME AS name, COUNT(DISTINCT INDEX_NAME) AS indexes FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() GROUP BY TABLE_NAME');
    assert.deepEqual(counts.filter((row) => Number(row.indexes) > 64), []);
    assert.equal(Number(counts.find((row) => row.name === 'play')!.indexes), 55);
    const nullable = await query("SELECT TABLE_NAME AS name, COLUMN_NAME AS col FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('player_source', 'game_source', 'source') AND IS_NULLABLE = 'YES'");
    assert.deepEqual(nullable, []);
  });

  test('every column a dataset writes exists on its table; staged-only columns do not (ADR-0026)', async () => {
    for (const def of datasets) {
      const columns = new Set((await query(`SELECT COLUMN_NAME AS col FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${def.table}'`)).map((row) => row.col));
      const written = Object.values(def.columns!).map((spec) => (typeof spec === 'string' ? spec : spec.to));
      assert.deepEqual(written.filter((column) => !columns.has(column)), [], `${def.name}: written but missing`);
      assert.deepEqual(Object.keys(def.stageOnly ?? {}).filter((column) => columns.has(column)), [], `${def.name}: staged-only but stored`);
      // Nothing is left behind: apart from the timestamps and columns other loads fill, every column is written.
      const filledElsewhere = new Set(['created_at', 'updated_at', 'source_code', 'start_time', 'weather', 'home_opening_kickoff']);
      assert.deepEqual([...columns].filter((column) => !written.includes(column) && !filledElsewhere.has(column)), [], `${def.name}: stored but never written`);
    }
  });

  test('the provider list is seeded and job_run accepts the reconcile kind (ADR-0023, ADR-0028)', async () => {
    assert.equal(Number((await query('SELECT COUNT(*) AS n FROM source'))[0].n), 17);
    const kind = (await query("SELECT COLUMN_TYPE AS type FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'job_run' AND COLUMN_NAME = 'kind'"))[0].type;
    assert.equal(kind, "enum('ingest','backfill','reconcile','platform_sync')");
    const nullable = (await query("SELECT IS_NULLABLE AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'job_run' AND COLUMN_NAME = 'kind'"))[0].n;
    assert.equal(nullable, 'NO', 'job_run.kind stays NOT NULL (platform spec §12.1 D1)');
  });

  test('platform tables: constraints named for their table; no JSON; IDs and team codes typed alike (R9, R34, R40, R44)', async () => {
    const list = PLATFORM_TABLES.map((table) => `'${table}'`).join(', ');
    const constraints = await query(`SELECT TABLE_NAME AS tbl, CONSTRAINT_NAME AS name, CONSTRAINT_TYPE AS type FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${list})`);
    const prefixes: Record<string, string> = { 'FOREIGN KEY': 'fk', UNIQUE: 'uq', CHECK: 'ck' };
    const misnamed = constraints.filter((row) => row.type !== 'PRIMARY KEY' && !String(row.name).startsWith(`${prefixes[String(row.type)]}_${String(row.tbl)}_`));
    assert.deepEqual(misnamed, []);
    // a plain index is ix_<table>_...; the engine names a foreign key's own index after its constraint
    const indexes = await query(`SELECT DISTINCT TABLE_NAME AS tbl, INDEX_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${list}) AND INDEX_NAME <> 'PRIMARY'`);
    assert.deepEqual(indexes.filter((row) => !new RegExp(`^(ix|uq|fk)_${String(row.tbl)}_`).test(String(row.name))), []);
    assert.deepEqual(await query(`SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${list}) AND DATA_TYPE = 'json'`), []);
    // provider identifiers: VARCHAR(64) ascii_bin, the length of player_source.source_player_id (R34)
    const ids = await query(`SELECT TABLE_NAME AS tbl, COLUMN_NAME AS col, COLUMN_TYPE AS type, CHARACTER_SET_NAME AS cs, COLLATION_NAME AS coll FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${list}) AND COLUMN_NAME REGEXP '(^|_)source_[a-z_]*id$'`);
    assert.equal(ids.length, 18, "provider ID columns in the 21 platform tables");
    assert.deepEqual(ids.filter((row) => row.type !== 'varchar(64)' || row.cs !== 'ascii' || row.coll !== 'ascii_bin'), []);
    // team_abbr columns match team.team_abbr exactly (R40)
    const team = (await query("SELECT COLUMN_TYPE AS type, CHARACTER_SET_NAME AS cs, COLLATION_NAME AS coll FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team' AND COLUMN_NAME = 'team_abbr'"))[0];
    const abbrs = await query(`SELECT TABLE_NAME AS tbl, COLUMN_TYPE AS type, CHARACTER_SET_NAME AS cs, COLLATION_NAME AS coll FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${list}) AND COLUMN_NAME = 'team_abbr'`);
    assert.equal(abbrs.length, 4);
    assert.deepEqual(abbrs.filter((row) => row.type !== team.type || row.cs !== team.cs || row.coll !== team.coll), []);
    // the seed maps Sleeper's 32 defense codes that `team` holds (none on an empty database, as in CI)
    const seeded = Number((await query("SELECT COUNT(*) AS n FROM team_source WHERE source_code = 'sleeper'"))[0].n);
    assert.ok(seeded === 0 || seeded === 32, `team_source holds ${String(seeded)} Sleeper codes`);
    const rams = await query("SELECT team_abbr FROM team_source WHERE source_code = 'sleeper' AND source_team_id = 'LAR'");
    if (seeded > 0) assert.equal(rams[0]?.team_abbr, 'LA');
  });

  test('the server runs in strict SQL mode, so a value that does not fit fails instead of being cut (R46)', async () => {
    const mode = String((await query('SELECT @@GLOBAL.sql_mode AS mode'))[0].mode);
    assert.ok(/STRICT_TRANS_TABLES|STRICT_ALL_TABLES/.test(mode), mode);
  });

  test('every pooled application connection runs in UTC (ADR-0029)', async () => {
    const saved = process.env.DATABASE_URL;
    process.env.DATABASE_URL = url;
    try {
      const [rows] = await getPool().query<RowDataPacket[]>('SELECT @@session.time_zone AS zone');
      assert.equal(rows[0].zone, '+00:00');
    } finally {
      await closePool();
      if (saved === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = saved;
    }
  });
});
