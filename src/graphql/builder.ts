/** Pothos schema builder and the per-request context (ADR-0017 items 1, 8, 11). */
import SchemaBuilder from '@pothos/core';
import ScopeAuthPlugin from '@pothos/plugin-scope-auth';
import type { Identity } from '../middleware/auth.js';
import type { AppUser } from '../modules/account/model/user.model.js';

/** Context passed to every resolver. */
export interface GraphQLContext {
  /** The verified token's uid and sign-in time (ADR-0017 item 2). */
  identity: Identity;
  /** The caller's account; null until signIn creates it. Read it through viewer(). */
  user: AppUser | null;
}

/**
 * Code-first schema (ADR-0017 item 8). Authorization stays in the services (item 1);
 * the `operator` scope guards the operator fields (item 11).
 */
export const builder = new SchemaBuilder<{
  Context: GraphQLContext;
  AuthScopes: { operator: boolean };
}>({
  plugins: [ScopeAuthPlugin],
  scopeAuth: {
    authScopes: async (ctx) => ({ operator: ctx.user?.isOperator ?? false }),
  },
});

builder.queryType({});
