/** Records a sign-in, creating the account on the first one (ADR-0040, ADR-0041). */
import { GraphQLError } from 'graphql';
import type { Pool } from 'mysql2/promise';
import { inTransaction } from '../../../db/transaction.js';
import { logEvent } from '../../../lib/log.js';
import type { Identity } from '../../../middleware/auth.js';
import { findUser, insertLogin, insertUserIfMissing, type AppUser } from '../model/user.model.js';

/** Both rows or neither. Safe to call twice for the same sign-in. */
export async function signIn(pool: Pool, identity: Identity): Promise<AppUser> {
  try {
    const account = await inTransaction(pool, async (connection) => {
      await insertUserIfMissing(connection, identity.uid);
      await insertLogin(connection, identity.uid, new Date(identity.authTime * 1000));
      const user = await findUser(connection, identity.uid);
      if (!user) throw new Error('account missing after it was added');
      return user;
    });
    logEvent('account.sign_in_recorded');
    return account;
  } catch (error) {
    // a database error carries the SQL, and so the uid: log only its number
    logEvent('account.sign_in_failed', { errno: (error as { errno?: number }).errno ?? null }, 'error');
    throw new GraphQLError('Sign-in could not be recorded.', { extensions: { code: 'SIGN_IN_FAILED', http: { status: 500 } } });
  }
}
