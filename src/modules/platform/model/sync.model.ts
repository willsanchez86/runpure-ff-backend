/** fantasy_league_sync and fantasy_league_capability (planning spec ff-platform-integration-spec §2.2, §5.1,
 * §5.3, §6.4). Sync rows are metadata: upserted, never removed. */
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { upsertRows } from './db.js';

/** League resources with their own freshness (fantasy_league_sync.resource). */
export type LeagueResource = 'settings' | 'members' | 'rosters' | 'standings' | 'matchups' | 'transactions';

/** Undocumented fields whose presence is observed (fantasy_league_capability.capability). */
export type ObservedCapability = 'player_scores' | 'co_owners' | 'taxi';

/** One sync row; week 0 = not weekly. */
export interface SyncState {
  leagueId: number;
  resource: LeagueResource;
  week: number;
  attemptAt: Date | null;
  successAt: Date | null;
  errorAt: Date | null;
  forcedAt: Date | null;
  errorCode: string | null;
  invalidationVersion: number;
  freshVersion: number | null;
}

interface SyncRow extends RowDataPacket {
  league_id: number;
  resource: LeagueResource;
  week: number;
  attempt_at: Date | null;
  success_at: Date | null;
  error_at: Date | null;
  forced_at: Date | null;
  error_code: string | null;
  invalidation_version: number;
  fresh_version: number | null;
}

/** Maps a row to SyncState. */
function toState(row: SyncRow): SyncState {
  return {
    leagueId: Number(row.league_id),
    resource: row.resource,
    week: row.week,
    attemptAt: row.attempt_at,
    successAt: row.success_at,
    errorAt: row.error_at,
    forcedAt: row.forced_at,
    errorCode: row.error_code,
    invalidationVersion: row.invalidation_version,
    freshVersion: row.fresh_version,
  };
}

const SYNC_COLUMNS = 'league_id, resource, week, attempt_at, success_at, error_at, forced_at, error_code, invalidation_version, fresh_version';

/** Reads one sync row; `lock` takes the row lock that serializes writers of the resource (spec §2.3). */
export async function readSync(
  db: Pool | PoolConnection,
  leagueId: number,
  resource: LeagueResource,
  week: number,
  lock = false,
): Promise<SyncState | undefined> {
  const [rows] = await db.query<SyncRow[]>(
    `SELECT ${SYNC_COLUMNS} FROM fantasy_league_sync WHERE league_id = ? AND resource = ? AND week = ?${lock ? ' FOR UPDATE' : ''}`,
    [leagueId, resource, week],
  );
  return rows[0] ? toState(rows[0]) : undefined;
}

/** Every sync row of the given leagues (one query, for DataLoaders and health). */
export async function readSyncForLeagues(db: Pool | PoolConnection, leagueIds: readonly number[]): Promise<SyncState[]> {
  if (leagueIds.length === 0) return [];
  const [rows] = await db.query<SyncRow[]>(`SELECT ${SYNC_COLUMNS} FROM fantasy_league_sync WHERE league_id IN (?)`, [leagueIds]);
  return rows.map(toState);
}

/** Records the start of an attempt, creating the row if needed; returns the invalidation version it started at. */
export async function recordAttempt(connection: PoolConnection, leagueId: number, resource: LeagueResource, week: number, at: Date): Promise<number> {
  await upsertRows(connection, 'fantasy_league_sync', ['league_id', 'resource', 'week', 'attempt_at'], ['attempt_at'], [[leagueId, resource, week, at]]);
  return (await readSync(connection, leagueId, resource, week))?.invalidationVersion ?? 0;
}

/** Records a forced refresh, for the 60-second cooldown (spec §5.1 step 3). */
export async function recordForced(connection: PoolConnection, leagueId: number, resource: LeagueResource, week: number, at: Date): Promise<void> {
  await upsertRows(connection, 'fantasy_league_sync', ['league_id', 'resource', 'week', 'forced_at'], ['forced_at'], [[leagueId, resource, week, at]]);
}

/** Records success; the data is fresh only for the version the call started at (spec §5.1 step 5). */
export async function recordSuccess(
  connection: PoolConnection,
  leagueId: number,
  resource: LeagueResource,
  week: number,
  at: Date,
  startedVersion: number,
): Promise<void> {
  await upsertRows(
    connection,
    'fantasy_league_sync',
    ['league_id', 'resource', 'week', 'success_at', 'fresh_version', 'error_at', 'error_code'],
    ['success_at', 'fresh_version', 'error_at', 'error_code'],
    [[leagueId, resource, week, at, startedVersion, null, null]],
  );
}

/** Records a failed attempt; the last good data stays (spec §5.1 step 6). */
export async function recordFailure(connection: PoolConnection, leagueId: number, resource: LeagueResource, week: number, at: Date, errorCode: string): Promise<void> {
  await upsertRows(
    connection,
    'fantasy_league_sync',
    ['league_id', 'resource', 'week', 'error_at', 'error_code'],
    ['error_at', 'error_code'],
    [[leagueId, resource, week, at, errorCode]],
  );
}

/** Marks the league's rosters stale after a completed roster-changing transaction (spec §5.3). */
export async function invalidateRosters(connection: PoolConnection, leagueId: number): Promise<void> {
  await connection.query(
    `INSERT INTO fantasy_league_sync (league_id, resource, week, invalidation_version) VALUES (?, 'rosters', 0, 1) AS new
     ON DUPLICATE KEY UPDATE invalidation_version = fantasy_league_sync.invalidation_version + 1`,
    [leagueId],
  );
}

/** One capability observation row. */
export interface CapabilityObservation {
  leagueId: number;
  capability: ObservedCapability;
  checkedAt: Date;
  observedAt: Date | null;
}

interface CapabilityRow extends RowDataPacket {
  league_id: number;
  capability: ObservedCapability;
  checked_at: Date;
  observed_at: Date | null;
}

/** Records that a validated response was checked for a field, and when it was last present (spec §6.4). */
export async function recordCapability(connection: PoolConnection, leagueId: number, capability: ObservedCapability, at: Date, present: boolean): Promise<void> {
  await connection.query(
    `INSERT INTO fantasy_league_capability (league_id, capability, checked_at, observed_at) VALUES (?, ?, ?, ?) AS new
     ON DUPLICATE KEY UPDATE checked_at = new.checked_at, observed_at = COALESCE(new.observed_at, fantasy_league_capability.observed_at)`,
    [leagueId, capability, at, present ? at : null],
  );
}

/** Capability observations of the given leagues. */
export async function readCapabilities(db: Pool | PoolConnection, leagueIds: readonly number[]): Promise<CapabilityObservation[]> {
  if (leagueIds.length === 0) return [];
  const [rows] = await db.query<CapabilityRow[]>(
    'SELECT league_id, capability, checked_at, observed_at FROM fantasy_league_capability WHERE league_id IN (?)',
    [leagueIds],
  );
  return rows.map((row) => ({ leagueId: Number(row.league_id), capability: row.capability, checkedAt: row.checked_at, observedAt: row.observed_at }));
}
