/** Weekly stats, filtered, added up, sorted and limited in SQL (planning spec ff-mcp-and-agent-spec §2.3;
 * ADR-0007: raw stats only, no fantasy points). Column expressions come only from METRICS below, never from
 * input; every value is parameter-bound. */
import type { Pool, RowDataPacket } from 'mysql2/promise';
import type { PlayerPosition } from '../service/input.js';

/** Which rows a metric is read from. */
export type StatFamily = 'OFFENSE' | 'KICKING' | 'DEFENSE';

/** Every metric: its family and the SQL for one week's value. */
export const METRICS = {
  TARGETS: { family: 'OFFENSE', sql: 's.targets' },
  RECEPTIONS: { family: 'OFFENSE', sql: 's.receptions' },
  RECEIVING_YARDS: { family: 'OFFENSE', sql: 's.receiving_yards' },
  RECEIVING_TDS: { family: 'OFFENSE', sql: 's.receiving_tds' },
  CARRIES: { family: 'OFFENSE', sql: 's.carries' },
  RUSHING_YARDS: { family: 'OFFENSE', sql: 's.rushing_yards' },
  RUSHING_TDS: { family: 'OFFENSE', sql: 's.rushing_tds' },
  COMPLETIONS: { family: 'OFFENSE', sql: 's.completions' },
  ATTEMPTS: { family: 'OFFENSE', sql: 's.attempts' },
  PASSING_YARDS: { family: 'OFFENSE', sql: 's.passing_yards' },
  PASSING_TDS: { family: 'OFFENSE', sql: 's.passing_tds' },
  INTERCEPTIONS_THROWN: { family: 'OFFENSE', sql: 's.passing_interceptions' },
  SACKS_TAKEN: { family: 'OFFENSE', sql: 's.sacks_suffered' },
  FUMBLES: { family: 'OFFENSE', sql: 's.fumbles_total' },
  FUMBLES_LOST: { family: 'OFFENSE', sql: 's.fumbles_lost_total' },
  FIELD_GOALS_MADE: { family: 'KICKING', sql: 's.fg_made' },
  // a blocked kick counts as missed, as in the contract's KStatLine
  FIELD_GOALS_MISSED: { family: 'KICKING', sql: '(COALESCE(s.fg_missed, 0) + COALESCE(s.fg_blocked, 0))' },
  FIELD_GOALS_MADE_50_PLUS: { family: 'KICKING', sql: '(COALESCE(s.fg_made_50_59, 0) + COALESCE(s.fg_made_60_, 0))' },
  EXTRA_POINTS_MADE: { family: 'KICKING', sql: 's.pat_made' },
  DEFENSE_SACKS: { family: 'DEFENSE', sql: 't.def_sacks' },
  DEFENSE_INTERCEPTIONS: { family: 'DEFENSE', sql: 't.def_interceptions' },
  DEFENSE_FUMBLE_RECOVERIES: { family: 'DEFENSE', sql: 't.fumble_recovery_opp' },
  DEFENSE_TDS: { family: 'DEFENSE', sql: '(COALESCE(t.def_tds, 0) + COALESCE(t.special_teams_tds, 0))' },
  DEFENSE_SAFETIES: { family: 'DEFENSE', sql: 't.def_safeties' },
  POINTS_ALLOWED: { family: 'DEFENSE', sql: 'CASE WHEN g.home_team = t.team THEN g.away_score ELSE g.home_score END' },
  YARDS_ALLOWED: { family: 'DEFENSE', sql: '(COALESCE(opp.passing_yards, 0) + COALESCE(opp.rushing_yards, 0))' },
} as const satisfies Record<string, { family: StatFamily; sql: string }>;

/** A metric's name. */
export type StatMetric = keyof typeof METRICS;

/** A checked request. */
export interface StatQuery {
  season: number;
  fromWeek: number;
  toWeek: number;
  /** Team codes for the DEFENSE family, GSIS IDs otherwise; null = everyone. */
  ids: readonly string[] | null;
  /** Null = every position of the family. */
  positions: readonly PlayerPosition[] | null;
  metrics: readonly StatMetric[];
  perWeek: boolean;
  sortBy: StatMetric | null;
  descending: boolean;
  limit: number;
}

/** One result row; the metric values are m0, m1, … in the request's order. */
export interface StatResultRow extends RowDataPacket {
  id: string;
  name: string | null;
  position_group: string | null;
  position: string | null;
  team: string | null;
  week: number | null;
  weeks_played: number;
}

/** The weeks of a season that have loaded rows, earliest first. */
export async function findLoadedWeeks(pool: Pool, family: StatFamily, season: number): Promise<number[]> {
  const table = family === 'DEFENSE' ? 'team_week_stat' : 'player_week_stat';
  const [rows] = await pool.query<RowDataPacket[]>(`SELECT DISTINCT week FROM ${table} WHERE season = ? AND season_type = 'REG' ORDER BY week`, [season]);
  return rows.map((row) => Number(row.week));
}

/** True when the week has games and every one of them has a final score. */
export async function isWeekComplete(pool: Pool, season: number, week: number): Promise<boolean> {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS games, SUM(home_score IS NOT NULL AND away_score IS NOT NULL) AS finals
       FROM game WHERE season = ? AND week = ? AND game_type = 'REG'`,
    [season, week],
  );
  return Number(rows[0]!.games) > 0 && Number(rows[0]!.games) === Number(rows[0]!.finals);
}

/** The ORDER BY for a request: the metric (nulls last), then name, ID and week. */
function orderBy(query: StatQuery, idColumn: string): string {
  const ties = `name, ${idColumn}${query.perWeek ? ', week' : ''}`;
  if (query.sortBy === null) return ties;
  const alias = `m${String(query.metrics.indexOf(query.sortBy))}`;
  return `(${alias} IS NULL), ${alias} ${query.descending ? 'DESC' : 'ASC'}, ${ties}`;
}

/** The metric columns: each added up over its group (null only when every week is null). */
function metricColumns(query: StatQuery): string {
  return query.metrics.map((metric, index) => `SUM(${METRICS[metric].sql}) AS m${String(index)}`).join(', ');
}

/** Player rows (OFFENSE and KICKING families). */
export async function findPlayerStats(pool: Pool, family: 'OFFENSE' | 'KICKING', query: StatQuery): Promise<StatResultRow[]> {
  const positions = query.positions ?? ['QB', 'RB', 'WR', 'TE'];
  const positionRule = family === 'KICKING' ? "p.position_group = 'SPEC' AND p.position = 'K'" : 'p.position_group IN (?)';
  const values: unknown[] = [query.season, query.fromWeek, query.toWeek];
  if (family === 'OFFENSE') values.push(positions);
  if (query.ids) values.push(query.ids);
  const [rows] = await pool.query<StatResultRow[]>(
    `SELECT s.player_id AS id, MAX(p.display_name) AS name, MAX(p.position_group) AS position_group, MAX(p.position) AS position,
            SUBSTRING_INDEX(GROUP_CONCAT(s.team ORDER BY s.week DESC), ',', 1) AS team,
            ${query.perWeek ? 's.week' : 'NULL'} AS week, COUNT(*) AS weeks_played, ${metricColumns(query)}
       FROM player_week_stat s
       JOIN player p ON p.gsis_id = s.player_id
      WHERE s.season = ? AND s.season_type = 'REG' AND s.week BETWEEN ? AND ?
        AND ${positionRule}${query.ids ? ' AND s.player_id IN (?)' : ''}
      GROUP BY s.player_id${query.perWeek ? ', s.week' : ''}
      ORDER BY ${orderBy(query, 's.player_id')}
      LIMIT ?`,
    [...values, query.limit],
  );
  return rows;
}

/** Team-defense rows (DEFENSE family). */
export async function findDefenseStats(pool: Pool, query: StatQuery): Promise<StatResultRow[]> {
  const values: unknown[] = [query.season, query.fromWeek, query.toWeek];
  if (query.ids) values.push(query.ids);
  const [rows] = await pool.query<StatResultRow[]>(
    `SELECT CONCAT('DEF-', t.team) AS id, MAX(te.team_name) AS name, NULL AS position_group, 'DEF' AS position,
            t.team AS team, ${query.perWeek ? 't.week' : 'NULL'} AS week, COUNT(*) AS weeks_played, ${metricColumns(query)}
       FROM team_week_stat t
       JOIN team te ON te.team_abbr = t.team
       LEFT JOIN team_week_stat opp
         ON opp.season = t.season AND opp.week = t.week AND opp.season_type = t.season_type AND opp.team = t.opponent_team
       LEFT JOIN game g ON g.game_id = t.game_id
      WHERE t.season = ? AND t.season_type = 'REG' AND t.week BETWEEN ? AND ?${query.ids ? ' AND t.team IN (?)' : ''}
      GROUP BY t.team${query.perWeek ? ', t.week' : ''}
      ORDER BY ${orderBy(query, 't.team')}
      LIMIT ?`,
    [...values, query.limit],
  );
  return rows;
}
