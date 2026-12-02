/** Transactions and multi-row upserts for the platform tables (planning spec ff-platform-integration-spec
 * §2.3; schema principles R30, R32). Table and column names come only from the constants of the model
 * files, never from input; every value is parameter-bound. */
import type { Pool, PoolConnection, ResultSetHeader } from 'mysql2/promise';
import { logEvent } from '../../../lib/log.js';

/** MySQL errors that end a concurrent first import: deadlock (1213) and duplicate key (1062). */
const DEADLOCK = 1213;
const DUPLICATE_KEY = 1062;

/** A value a platform row may carry. */
export type SqlValue = string | number | boolean | Date | null;

/** True for an error MySQL raised with the given number. */
function hasErrno(error: unknown, errno: number): boolean {
  return typeof error === 'object' && error !== null && (error as { errno?: number }).errno === errno;
}

/** True when a duplicate-key error names one of the given natural keys (spec §2.3 step 4). */
function isNaturalKeyRace(error: unknown, naturalKeys: readonly string[]): boolean {
  if (hasErrno(error, DEADLOCK)) return true;
  if (!hasErrno(error, DUPLICATE_KEY)) return false;
  const message = error instanceof Error ? error.message : '';
  return naturalKeys.some((key) => message.includes(key));
}

/**
 * Runs `work` in one transaction (R30). A deadlock, or a duplicate on one of `naturalKeys`, rolls the whole
 * transaction back and runs it once more from the start (spec §2.3 step 4); any other error, or a second
 * failure, rolls back and is rethrown.
 */
export async function inTransaction<T>(
  pool: Pool,
  work: (connection: PoolConnection) => Promise<T>,
  naturalKeys: readonly string[] = ['uq_fantasy_league_source', 'uq_platform_connection_account'],
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const result = await work(connection);
      await connection.commit();
      return result;
    } catch (error) {
      await connection.rollback();
      if (attempt === 1 && isNaturalKeyRace(error, naturalKeys)) {
        logEvent('platform.retry', { reason: hasErrno(error, DEADLOCK) ? 'deadlock' : 'duplicate_natural_key' }, 'warn');
        continue;
      }
      throw error;
    } finally {
      connection.release();
    }
  }
}

/** Rows per multi-row statement. */
const BATCH = 500;

/**
 * INSERT … ON DUPLICATE KEY UPDATE on a table whose only unique key is its primary key (R32). Only the
 * `update` columns are rewritten; MySQL leaves a row whose values are unchanged unwritten, so its
 * updated_at stays (ADR-0029, R28). An empty `update` list is refused: such tables use insertMissing.
 */
export async function upsertRows(
  connection: PoolConnection,
  table: string,
  columns: readonly string[],
  update: readonly string[],
  rows: readonly (readonly SqlValue[])[],
): Promise<void> {
  if (update.length === 0) throw new Error(`upsertRows(${table}) needs data columns to update`);
  for (let start = 0; start < rows.length; start += BATCH) {
    const batch = rows.slice(start, start + BATCH);
    const placeholders = batch.map(() => `(${columns.map(() => '?').join(', ')})`).join(', ');
    const assignments = update.map((column) => `${column} = new.${column}`).join(', ');
    await connection.query<ResultSetHeader>(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${placeholders} AS new ON DUPLICATE KEY UPDATE ${assignments}`,
      batch.flat(),
    );
  }
}

/**
 * Inserts the rows of a table whose every column is its key (no data columns to update): rows already
 * stored are skipped by the caller, which reads them first under the resource's lock (spec §2.3).
 */
export async function insertRows(
  connection: PoolConnection,
  table: string,
  columns: readonly string[],
  rows: readonly (readonly SqlValue[])[],
): Promise<void> {
  for (let start = 0; start < rows.length; start += BATCH) {
    const batch = rows.slice(start, start + BATCH);
    const placeholders = batch.map(() => `(${columns.map(() => '?').join(', ')})`).join(', ');
    await connection.query<ResultSetHeader>(`INSERT INTO ${table} (${columns.join(', ')}) VALUES ${placeholders}`, batch.flat());
  }
}
