/** The caller's account, for resolvers. The account gate already refused callers without one; this is the second lock (accounts spec §4.2). */
import { accountRequired } from './account-gate.js';
import type { GraphQLContext } from './builder.js';
import type { AppUser } from '../modules/account/model/user.model.js';

/** Returns the account, or throws ACCOUNT_REQUIRED. */
export function viewer(ctx: GraphQLContext): AppUser {
  if (!ctx.user) throw accountRequired();
  return ctx.user;
}
