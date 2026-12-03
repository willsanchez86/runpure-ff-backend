/** The stored facts injury history is built from (planning spec ff-mcp-and-agent-spec §2.4). */
import type { Pool, RowDataPacket } from 'mysql2/promise';

/** One scheduled game. */
export interface GameWeekRow extends RowDataPacket {
  season: number;
  game_type: string;
  week: number;
  gameday: string | null;
  home_team: string;
  away_team: string;
}

/** A team that has a loaded report for a week. */
export interface ReportedTeamRow extends RowDataPacket {
  season: number;
  game_type: string;
  week: number;
  team: string;
}

/** A player's row on a weekly report. */
export interface PlayerReportRow extends ReportedTeamRow {
  gsis_id: string;
  report_status: string | null;
  practice_status: string | null;
  report_primary_injury: string | null;
  practice_primary_injury: string | null;
}

/** The team a player has a stat row for in a week. */
export interface PlayerTeamRow extends RowDataPacket {
  player_id: string;
  season: number;
  week: number;
  team: string;
}

/** Seasons with a game on or after the date. */
export async function findSeasonsSince(pool: Pool, since: string): Promise<number[]> {
  const [rows] = await pool.query<RowDataPacket[]>('SELECT DISTINCT season FROM game WHERE gameday >= ? AND season IS NOT NULL ORDER BY season', [since]);
  return rows.map((row) => Number(row.season));
}

/** Every game of the seasons. */
export async function findGameWeeks(pool: Pool, seasons: readonly number[]): Promise<GameWeekRow[]> {
  if (seasons.length === 0) return [];
  const [rows] = await pool.query<GameWeekRow[]>(
    `SELECT season, game_type, week, DATE_FORMAT(gameday, '%Y-%m-%d') AS gameday, home_team, away_team
       FROM game WHERE season IN (?) AND week IS NOT NULL AND home_team IS NOT NULL AND away_team IS NOT NULL
      ORDER BY season, week`,
    [seasons],
  );
  return rows;
}

/** Which teams have a loaded report, per week of the seasons. */
export async function findReportedTeams(pool: Pool, seasons: readonly number[]): Promise<ReportedTeamRow[]> {
  if (seasons.length === 0) return [];
  const [rows] = await pool.query<ReportedTeamRow[]>('SELECT DISTINCT season, game_type, week, team FROM injury_report WHERE season IN (?)', [seasons]);
  return rows;
}

/** Every report row of the players, oldest first. */
export async function findPlayerReports(pool: Pool, gsisIds: readonly string[]): Promise<PlayerReportRow[]> {
  const [rows] = await pool.query<PlayerReportRow[]>(
    `SELECT gsis_id, season, game_type, week, team, report_status, practice_status, report_primary_injury, practice_primary_injury
       FROM injury_report WHERE gsis_id IN (?) ORDER BY season, week, team`,
    [gsisIds],
  );
  return rows;
}

/** The players' teams by week, from their stat rows, oldest first. */
export async function findPlayerTeams(pool: Pool, gsisIds: readonly string[]): Promise<PlayerTeamRow[]> {
  const [rows] = await pool.query<PlayerTeamRow[]>(
    'SELECT player_id, season, week, team FROM player_week_stat WHERE player_id IN (?) AND team IS NOT NULL ORDER BY season, week',
    [gsisIds],
  );
  return rows;
}
