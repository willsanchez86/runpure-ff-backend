/** Removal of obsolete platform cache rows (ADR-0038; planning spec ff-platform-integration-spec §2.3). The
 * only platform code that deletes. Every function runs inside the resource's transaction, after the whole
 * response has passed validation, and only for a list the response actually supplied ("Absent is not
 * empty", owner 2026-12-01). Transactions, final weeks, members, teams and leagues are never deleted here. */
import type { PoolConnection, ResultSetHeader } from 'mysql2/promise';

/** Deletes a league's scoring rules whose key the validated response no longer sends. Returns rows removed. */
export async function removeScoringRules(connection: PoolConnection, leagueId: number, keptKeys: readonly string[]): Promise<number> {
  const [result] =
    keptKeys.length === 0
      ? await connection.query<ResultSetHeader>('DELETE FROM fantasy_league_scoring_rule WHERE league_id = ?', [leagueId])
      : await connection.query<ResultSetHeader>('DELETE FROM fantasy_league_scoring_rule WHERE league_id = ? AND stat_key NOT IN (?)', [leagueId, keptKeys]);
  return result.affectedRows;
}

/** Deletes lineup positions beyond the new length. */
export async function removePositionsFrom(connection: PoolConnection, leagueId: number, length: number): Promise<number> {
  const [result] = await connection.query<ResultSetHeader>('DELETE FROM fantasy_league_position WHERE league_id = ? AND slot_index >= ?', [leagueId, length]);
  return result.affectedRows;
}

/** Deletes a team's co-owners the validated response no longer lists. */
export async function removeCoOwners(connection: PoolConnection, leagueId: number, rosterId: number, keptUserIds: readonly string[]): Promise<number> {
  const [result] =
    keptUserIds.length === 0
      ? await connection.query<ResultSetHeader>('DELETE FROM fantasy_team_co_owner WHERE league_id = ? AND roster_id = ?', [leagueId, rosterId])
      : await connection.query<ResultSetHeader>(
          'DELETE FROM fantasy_team_co_owner WHERE league_id = ? AND roster_id = ? AND source_user_id NOT IN (?)',
          [leagueId, rosterId, keptUserIds],
        );
  return result.affectedRows;
}

/** Deletes a team's roster slots of one group beyond the new length. */
export async function removeRosterSlotsFrom(
  connection: PoolConnection,
  leagueId: number,
  rosterId: number,
  slotGroup: string,
  length: number,
): Promise<number> {
  const [result] = await connection.query<ResultSetHeader>(
    'DELETE FROM fantasy_roster_slot WHERE league_id = ? AND roster_id = ? AND slot_group = ? AND slot_index >= ?',
    [leagueId, rosterId, slotGroup, length],
  );
  return result.affectedRows;
}

/** Deletes a non-final week's matchup teams the validated response no longer contains (their slots cascade). */
export async function removeMatchupTeams(connection: PoolConnection, leagueId: number, week: number, keptRosterIds: readonly number[]): Promise<number> {
  const [result] =
    keptRosterIds.length === 0
      ? await connection.query<ResultSetHeader>('DELETE FROM fantasy_matchup_team WHERE league_id = ? AND week = ?', [leagueId, week])
      : await connection.query<ResultSetHeader>('DELETE FROM fantasy_matchup_team WHERE league_id = ? AND week = ? AND roster_id NOT IN (?)', [
          leagueId,
          week,
          keptRosterIds,
        ]);
  return result.affectedRows;
}

/** Deletes a non-final week's matchup slots of one team and group beyond the new length. */
export async function removeMatchupSlotsFrom(
  connection: PoolConnection,
  leagueId: number,
  week: number,
  rosterId: number,
  slotGroup: string,
  length: number,
): Promise<number> {
  const [result] = await connection.query<ResultSetHeader>(
    'DELETE FROM fantasy_matchup_slot WHERE league_id = ? AND week = ? AND roster_id = ? AND slot_group = ? AND slot_index >= ?',
    [leagueId, week, rosterId, slotGroup, length],
  );
  return result.affectedRows;
}
