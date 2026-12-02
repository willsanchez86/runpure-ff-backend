/** Runs work in one transaction, with one retry (schema principles R30; planning specs
 * ff-platform-integration-spec §2.3 and ff-accounts-and-sign-in-spec §4.3). */
import type { Pool, PoolConnection } from 'mysql2/promise';
import { logEvent } from '../lib/log.js';

/** MySQL errors two concurrent writers can cause: deadlock (1213) and duplicate key (1062). */
const DEADLOCK = 1213;
const DUPLICATE_KEY = 1062;

/** True for an error MySQL raised with the given number. */
function hasErrno(error: unknown, errno: number): boolean {
  return typeof error === 'object' && error !== null && (error as { errno?: number }).errno === errno;
}

/** True when a duplicate-key error names one of the given natural keys (platform spec §2.3 step 4). */
function isNaturalKeyRace(error: unknown, naturalKeys: readonly string[]): boolean {
  if (hasErrno(error, DEADLOCK)) return true;
  if (!hasErrno(error, DUPLICATE_KEY)) return false;
  const message = error instanceof Error ? error.message : '';
  return naturalKeys.some((key) => message.includes(key));
}

/**
 * Runs `work` in one transaction (R30). A deadlock, or a duplicate on one of `naturalKeys`, rolls the whole
 * transaction back and runs it once more from the start (platform spec §2.3 step 4); any other error, or a
 * second failure, rolls back and is rethrown. `retryEvent` names the log event of the retry.
 */
export async function inTransaction<T>(
  pool: Pool,
  work: (connection: PoolConnection) => Promise<T>,
  naturalKeys: readonly string[] = [],
  retryEvent = 'db.retry',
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
        logEvent(retryEvent, { reason: hasErrno(error, DEADLOCK) ? 'deadlock' : 'duplicate_natural_key' }, 'warn');
        continue;
      }
      throw error;
    } finally {
      connection.release();
    }
  }
}
