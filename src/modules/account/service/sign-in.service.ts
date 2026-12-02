/** Records a sign-in, creating the account on the first one (ADR-0040, ADR-0041; accounts spec §4.3). */
import { GraphQLError } from 'graphql';
import type { Pool } from 'mysql2/promise';
import { inTransaction } from '../../../db/transaction.js';
import { logEvent } from '../../../lib/log.js';
import { findUser, insertLogin, insertUserIfMissing, type AppUser, type Identity } from '../model/user.model.js';

/**
 * Saves the account row (if missing) and the login row: both or neither. Safe to call twice for the same
 * sign-in. Throws SIGN_IN_FAILED (HTTP 500) when saving fails.
 */
export async function signIn(pool: Pool, identity: Identity): Promise<AppUser> {
  try {
    return await inTransaction(pool, async (connection) => {
      await insertUserIfMissing(connection, identity.uid);
      await insertLogin(connection, identity.uid, new Date(identity.authTime * 1000));
      const user = await findUser(connection, identity.uid);
      if (!user) throw new Error('account missing after it was added');
      return user;
    });
  } catch (error) {
    // a database error carries the SQL, and so the uid: log only its number
    logEvent('account.sign_in_failed', { errno: (error as { errno?: number }).errno ?? null }, 'error');
    throw new GraphQLError('Sign-in could not be recorded.', { extensions: { code: 'SIGN_IN_FAILED', http: { status: 500 } } });
  }
}
