/** Transactions and multi-row upserts for the platform tables (planning spec ff-platform-integration-spec
 * §2.3; schema principles R30, R32). Table and column names come only from the constants of the model
 * files, never from input; every value is parameter-bound. */
import type { Pool, PoolConnection, ResultSetHeader } from 'mysql2/promise';
import { inTransaction as runInTransaction } from '../../../db/transaction.js';

/** A value a platform row may carry. */
export type SqlValue = string | number | boolean | Date | null;

/** A platform transaction: retried once on a deadlock or a duplicate of either natural key (spec §2.3 step 4). */
export function inTransaction<T>(pool: Pool, work: (connection: PoolConnection) => Promise<T>): Promise<T> {
  return runInTransaction(pool, work, ['uq_fantasy_league_source', 'uq_user_platforms_account'], 'platform.retry');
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
