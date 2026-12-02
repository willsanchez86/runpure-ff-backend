/** platform_connection reads and writes (planning spec ff-platform-integration-spec §2.2, §2.3, §5.6;
 * ADR-0034). The table has two unique keys, so it is written by explicit insert and update after a locking
 * read (R32). Every state write after creation carries the generation guard (`AND generation = ?`). */
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';

/** One connection as the services use it. */
export interface ConnectionRecord {
  id: number;
  userId: number;
  sourceCode: string;
  sourceUserId: string;
  status: 'active' | 'inactive';
  generation: number;
  connectedAt: Date;
  disconnectedAt: Date | null;
  syncAttemptAt: Date | null;
  syncSuccessAt: Date | null;
  syncErrorAt: Date | null;
  syncErrorCode: string | null;
  syncSeason: number | null;
  username: string | null;
  displayName: string | null;
}

interface ConnectionRow extends RowDataPacket {
  id: number;
  user_id: number;
  source_code: string;
  source_user_id: string;
  status: 'active' | 'inactive';
  generation: number;
  connected_at: Date;
  disconnected_at: Date | null;
  sync_attempt_at: Date | null;
  sync_success_at: Date | null;
  sync_error_at: Date | null;
  sync_error_code: string | null;
  sync_season: number | null;
  username: string | null;
  display_name: string | null;
}

const SELECT = `SELECT c.id, c.user_id, c.source_code, c.source_user_id, c.status, c.generation, c.connected_at, c.disconnected_at,
       c.sync_attempt_at, c.sync_success_at, c.sync_error_at, c.sync_error_code, c.sync_season, u.username, u.display_name
  FROM platform_connection c JOIN platform_user u ON u.source_code = c.source_code AND u.source_user_id = c.source_user_id`;

/** Maps a row to ConnectionRecord. */
function toRecord(row: ConnectionRow): ConnectionRecord {
  return {
    id: Number(row.id),
    userId: row.user_id,
    sourceCode: row.source_code,
    sourceUserId: row.source_user_id,
    status: row.status,
    generation: row.generation,
    connectedAt: row.connected_at,
    disconnectedAt: row.disconnected_at,
    syncAttemptAt: row.sync_attempt_at,
    syncSuccessAt: row.sync_success_at,
    syncErrorAt: row.sync_error_at,
    syncErrorCode: row.sync_error_code,
    syncSeason: row.sync_season,
    username: row.username,
    displayName: row.display_name,
  };
}

/** The viewer's connections, active and inactive (authorization: by user_id only). */
export async function findConnectionsForUser(db: Pool | PoolConnection, userId: number): Promise<ConnectionRecord[]> {
  const [rows] = await db.query<ConnectionRow[]>(`${SELECT} WHERE c.user_id = ? ORDER BY c.id`, [userId]);
  return rows.map(toRecord);
}

/** One of the viewer's connections; undefined when absent or another account's (spec §6.5). */
export async function findConnectionForUser(db: Pool | PoolConnection, connectionId: number, userId: number, lock = false): Promise<ConnectionRecord | undefined> {
  const [rows] = await db.query<ConnectionRow[]>(`${SELECT} WHERE c.id = ? AND c.user_id = ?${lock ? ' FOR UPDATE' : ''}`, [connectionId, userId]);
  return rows[0] ? toRecord(rows[0]) : undefined;
}

/** Active connections whose platform user still links the league without left_at (daily job, access). */
export async function activeConnectionsForLeague(db: Pool | PoolConnection, leagueId: number): Promise<ConnectionRecord[]> {
  const [rows] = await db.query<ConnectionRow[]>(
    `${SELECT} JOIN platform_user_league pul ON pul.source_code = c.source_code AND pul.source_user_id = c.source_user_id
      WHERE pul.league_id = ? AND pul.left_at IS NULL AND c.status = 'active'`,
    [leagueId],
  );
  return rows.map(toRecord);
}

interface ExistingRow extends RowDataPacket {
  id: number;
  generation: number;
}

/**
 * Connects (or reconnects) an account to a platform user inside the caller's transaction: a locking read
 * on the natural key, then INSERT or UPDATE (status active, generation + 1, connected_at, disconnected_at
 * cleared). Returns the id and the new generation.
 */
export async function activateConnection(
  connection: PoolConnection,
  userId: number,
  sourceCode: string,
  sourceUserId: string,
  at: Date,
): Promise<{ id: number; generation: number }> {
  const [found] = await connection.query<ExistingRow[]>(
    'SELECT id, generation FROM platform_connection WHERE user_id = ? AND source_code = ? AND source_user_id = ? FOR UPDATE',
    [userId, sourceCode, sourceUserId],
  );
  const existing = found[0];
  if (!existing) {
    const [result] = await connection.query<ResultSetHeader>(
      `INSERT INTO platform_connection (user_id, source_code, source_user_id, link_method, status, generation, connected_at)
       VALUES (?, ?, ?, 'username', 'active', 1, ?)`,
      [userId, sourceCode, sourceUserId, at],
    );
    return { id: result.insertId, generation: 1 };
  }
  const generation = existing.generation + 1;
  await connection.query(
    "UPDATE platform_connection SET status = 'active', generation = ?, connected_at = ?, disconnected_at = NULL WHERE id = ? AND generation = ?",
    [generation, at, existing.id, existing.generation],
  );
  return { id: Number(existing.id), generation };
}

interface ActiveRow extends RowDataPacket {
  source_user_id: string;
}

/**
 * Locks the account's users row (serializing every connect and reconnect of that account, across requests
 * and processes) and returns the platform user IDs of its active connections. Callers check the connection
 * limit against this inside the same transaction (owner, 2026-12-01).
 */
export async function lockAccountConnections(connection: PoolConnection, userId: number, sourceCode: string): Promise<string[]> {
  await connection.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [userId]);
  const [rows] = await connection.query<ActiveRow[]>(
    "SELECT source_user_id FROM platform_connection WHERE user_id = ? AND source_code = ? AND status = 'active'",
    [userId, sourceCode],
  );
  return rows.map((row) => row.source_user_id);
}

/** The number of the account's active connections on a platform (the pre-check before any outbound call). */
export async function countActiveConnections(db: Pool | PoolConnection, userId: number, sourceCode: string): Promise<number> {
  const [rows] = await db.query<RowDataPacket[]>(
    "SELECT COUNT(*) AS n FROM platform_connection WHERE user_id = ? AND source_code = ? AND status = 'active'",
    [userId, sourceCode],
  );
  return Number(rows[0]?.n ?? 0);
}

/** Disconnects under the generation guard (spec §5.6): inactive, disconnected_at, generation + 1. Nothing deleted. */
export async function deactivateConnection(connection: PoolConnection, connectionId: number, userId: number, generation: number, at: Date): Promise<boolean> {
  const [result] = await connection.query<ResultSetHeader>(
    "UPDATE platform_connection SET status = 'inactive', disconnected_at = ?, generation = generation + 1 WHERE id = ? AND user_id = ? AND generation = ?",
    [at, connectionId, userId, generation],
  );
  return result.affectedRows === 1;
}

/** Records a discovery attempt's outcome under the generation guard; a stale generation writes nothing. */
export async function recordDiscovery(
  db: Pool | PoolConnection,
  connectionId: number,
  generation: number,
  outcome: { attemptAt: Date; successAt?: Date; errorCode?: string; season: number },
): Promise<boolean> {
  const [result] = outcome.errorCode
    ? await db.query<ResultSetHeader>(
        'UPDATE platform_connection SET sync_attempt_at = ?, sync_error_at = ?, sync_error_code = ?, sync_season = ? WHERE id = ? AND generation = ?',
        [outcome.attemptAt, outcome.attemptAt, outcome.errorCode, outcome.season, connectionId, generation],
      )
    : await db.query<ResultSetHeader>(
        'UPDATE platform_connection SET sync_attempt_at = ?, sync_success_at = ?, sync_error_at = NULL, sync_error_code = NULL, sync_season = ? WHERE id = ? AND generation = ?',
        [outcome.attemptAt, outcome.successAt ?? outcome.attemptAt, outcome.season, connectionId, generation],
      );
  return result.affectedRows === 1;
}
