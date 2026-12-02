/** Queries on users and user_logins (ADR-0040 to ADR-0043). */
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';

/** An app account. `id` is the Firebase uid (ADR-0042). */
export interface AppUser {
  id: string;
  isOperator: boolean;
}

interface UserRow extends RowDataPacket {
  user_id: string;
  is_operator: number;
}

/** Finds an account; undefined when there is none. */
export async function findUser(db: Pool | PoolConnection, userId: string): Promise<AppUser | undefined> {
  const [rows] = await db.query<UserRow[]>('SELECT user_id, is_operator FROM users WHERE user_id = ?', [userId]);
  const row = rows[0];
  return row && { id: row.user_id, isOperator: Number(row.is_operator) === 1 };
}

/** Adds the account if it is missing. The primary key is the only unique key, so R32 allows the upsert. */
export async function insertUserIfMissing(connection: PoolConnection, userId: string): Promise<void> {
  await connection.query('INSERT INTO users (user_id) VALUES (?) ON DUPLICATE KEY UPDATE user_id = user_id', [userId]);
}

/** Adds the sign-in. One already recorded (same user, same sign-in time) is left as it is. */
export async function insertLogin(connection: PoolConnection, userId: string, signedInAt: Date): Promise<void> {
  try {
    await connection.query('INSERT INTO user_logins (user_id, signed_in_at) VALUES (?, ?)', [userId, signedInAt]);
  } catch (error) {
    const { errno, message } = error as { errno?: number; message?: string };
    if (errno !== 1062 || !message?.includes('uq_user_logins_sign_in')) throw error;
  }
}
