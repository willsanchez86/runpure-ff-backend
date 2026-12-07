/** `me` and `signIn` (ADR-0015, ADR-0040). */
import { builder } from '../../../graphql/builder.js';
import { viewer } from '../../../graphql/viewer.js';
import { getPool } from '../../../db/pool.js';
import type { AppUser } from '../model/user.model.js';
import { signIn } from '../service/sign-in.service.js';

const User = builder.objectRef<AppUser>('User').implement({
  description: 'The signed-in account.',
  fields: (fieldBuilder) => ({
    id: fieldBuilder.exposeID('id'),
    isOperator: fieldBuilder.exposeBoolean('isOperator'),
  }),
});

builder.queryField('me', (fieldBuilder) =>
  fieldBuilder.field({
    type: User,
    description: 'The account making this request.',
    resolve: (_root, _args, ctx) => viewer(ctx),
  }),
);

builder.mutationField('signIn', (fieldBuilder) =>
  fieldBuilder.field({
    type: User,
    nullable: false,
    description: 'Records this sign-in, creating the account on the first one.',
    resolve: (_root, _args, ctx) => signIn(getPool(), ctx.identity),
  }),
);
