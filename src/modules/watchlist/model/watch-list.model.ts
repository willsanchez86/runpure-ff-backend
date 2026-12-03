/** Queries on user_watch_list (ADR-0046; planning spec ff-watch-list-spec §2–§3). Every statement on the
 * list binds the account's user_id, and every value is parameter-bound. */
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';

/** One stored entry with what the contract shows about it. Exactly one of gsis_id and team_abbr is set. */
export interface WatchListRow extends RowDataPacket {
  id: number;
  gsis_id: string | null;
  team_abbr: string | null;
  created_at: Date;
  display_name: string | null;
  position_group: string | null;
  position: string | null;
  latest_team: string | null;
  team_name: string | null;
}

/** A player's identity and position, for checking that he can be watched. */
export interface PlayerPositionRow extends RowDataPacket {
  gsis_id: string;
  position_group: string | null;
  position: string | null;
}

/** A reference to insert: a player or a team defense, never both. */
export type WatchReference = { gsisId: string; teamAbbr: null } | { gsisId: null; teamAbbr: string };

/** The account's entries, unordered. */
export async function findEntries(db: Pool | PoolConnection, userId: string): Promise<WatchListRow[]> {
  const [rows] = await db.query<WatchListRow[]>(
    `SELECT w.id, w.gsis_id, w.team_abbr, w.created_at,
            p.display_name, p.position_group, p.position, p.latest_team, t.team_name
       FROM user_watch_list w
       LEFT JOIN player p ON p.gsis_id = w.gsis_id
       LEFT JOIN team t ON t.team_abbr = w.team_abbr
      WHERE w.user_id = ?`,
    [userId],
  );
  return rows;
}

/** Locks the account's row until the transaction ends, so one account's changes run one at a time. False = no account. */
export async function lockAccount(connection: PoolConnection, userId: string): Promise<boolean> {
  const [rows] = await connection.query<RowDataPacket[]>('SELECT user_id FROM users WHERE user_id = ? FOR UPDATE', [userId]);
  return rows.length === 1;
}

/** The players among the given IDs, with their positions. */
export async function findPlayerPositions(connection: PoolConnection, gsisIds: readonly string[]): Promise<PlayerPositionRow[]> {
  if (gsisIds.length === 0) return [];
  const [rows] = await connection.query<PlayerPositionRow[]>(
    'SELECT gsis_id, position_group, position FROM player WHERE gsis_id IN (?)',
    [gsisIds],
  );
  return rows;
}

/** The team codes among the given ones that exist. */
export async function findTeamCodes(connection: PoolConnection, teamAbbrs: readonly string[]): Promise<string[]> {
  if (teamAbbrs.length === 0) return [];
  const [rows] = await connection.query<RowDataPacket[]>('SELECT team_abbr FROM team WHERE team_abbr IN (?)', [teamAbbrs]);
  return rows.map((row) => String(row.team_abbr));
}

/** Adds entries the account doesn't have yet (the caller holds the account lock and checked that). */
export async function insertEntries(connection: PoolConnection, userId: string, references: readonly WatchReference[]): Promise<void> {
  if (references.length === 0) return;
  await connection.query('INSERT INTO user_watch_list (user_id, gsis_id, team_abbr) VALUES ?', [
    references.map((reference) => [userId, reference.gsisId, reference.teamAbbr]),
  ]);
}

/** Deletes the given rows, only if they belong to the account. */
export async function deleteEntries(connection: PoolConnection, userId: string, rowIds: readonly number[]): Promise<void> {
  if (rowIds.length === 0) return;
  await connection.query('DELETE FROM user_watch_list WHERE user_id = ? AND id IN (?)', [userId, rowIds]);
}
