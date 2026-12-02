/** Which of the requested players and teams exist (planning spec ff-mcp-and-agent-spec §2.1). */
import type { Pool, RowDataPacket } from 'mysql2/promise';

/** A player's identity for the targeted reads. */
export interface PlayerIdentityRow extends RowDataPacket {
  gsis_id: string;
  display_name: string | null;
  latest_team: string | null;
}

/** The players among the given IDs. */
export async function findPlayerIdentities(pool: Pool, gsisIds: readonly string[]): Promise<PlayerIdentityRow[]> {
  if (gsisIds.length === 0) return [];
  const [rows] = await pool.query<PlayerIdentityRow[]>('SELECT gsis_id, display_name, latest_team FROM player WHERE gsis_id IN (?)', [gsisIds]);
  // compared exactly: MySQL's comparison ignores trailing spaces
  return rows.filter((row) => gsisIds.includes(row.gsis_id));
}

/** The team codes among the given ones that exist. */
export async function findExistingTeams(pool: Pool, teamAbbrs: readonly string[]): Promise<string[]> {
  if (teamAbbrs.length === 0) return [];
  const [rows] = await pool.query<RowDataPacket[]>('SELECT team_abbr FROM team WHERE team_abbr IN (?)', [teamAbbrs]);
  return rows.map((row) => String(row.team_abbr));
}
