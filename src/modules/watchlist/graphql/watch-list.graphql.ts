/** Watch-list contract: one query and three mutations (ADR-0046, ADR-0016; planning spec ff-watch-list-spec
 * §3.1). No argument names an account; ownership is enforced in the service. */
import { GraphQLError } from 'graphql';
import { builder } from '../../../graphql/builder.js';
import { viewer } from '../../../graphql/viewer.js';
import { getPool } from '../../../db/pool.js';
import {
  addToWatchList,
  clearWatchList,
  removeFromWatchList,
  watchList,
  WatchListError,
  type WatchListChange,
  type WatchListEntry,
} from '../service/watch-list.service.js';

const WatchListKind = builder.enumType('WatchListKind', { values: ['PLAYER', 'TEAM_DEFENSE'] as const });

const WatchListEntryRef = builder.objectRef<WatchListEntry>('WatchListEntry').implement({
  description: "One entry of the signed-in account's watch list.",
  fields: (field) => ({
    playerId: field.exposeID('playerId', { nullable: false, description: 'gsis_id, or DEF-<team> for a team defense.' }),
    kind: field.field({ type: WatchListKind, nullable: false, resolve: (entry) => entry.kind }),
    name: field.exposeString('name', { nullable: false }),
    position: field.exposeString('position', { nullable: false }),
    team: field.exposeString('team', { nullable: true }),
    addedAt: field.string({ nullable: false, description: 'ISO-8601 UTC.', resolve: (entry) => entry.addedAt.toISOString() }),
  }),
});

const WatchListChangeRef = builder.objectRef<WatchListChange>('WatchListChange').implement({
  description: 'What one change did, and the list after it.',
  fields: (field) => ({
    changed: field.exposeIDList('changed', { nullable: false, description: 'Entries this call added or removed.' }),
    unchanged: field.exposeIDList('unchanged', { nullable: false, description: 'Already present (add) or not present (remove).' }),
    watchList: field.field({ type: [WatchListEntryRef], nullable: false, resolve: (change) => change.watchList }),
  }),
});

/** Runs a service call, turning its refusal into a GraphQLError with extensions.code. */
async function refusable<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (!(error instanceof WatchListError)) throw error;
    throw new GraphQLError(error.message, {
      extensions: { code: error.code, ...(error.playerIds ? { playerIds: error.playerIds } : {}) },
    });
  }
}

builder.queryField('watchList', (field) =>
  field.field({
    type: [WatchListEntryRef],
    nullable: false,
    description: "The signed-in account's watch list, oldest entry first.",
    resolve: (_root, _args, ctx) => watchList(getPool(), viewer(ctx)),
  }),
);

builder.mutationFields((field) => ({
  addToWatchList: field.field({
    type: WatchListChangeRef,
    nullable: false,
    description: 'Adds 1 to 50 players or team defenses; all of them or none.',
    args: { playerIds: field.arg.idList({ required: true }) },
    resolve: (_root, args, ctx) => refusable(addToWatchList(getPool(), viewer(ctx), args.playerIds.map(String))),
  }),
  removeFromWatchList: field.field({
    type: WatchListChangeRef,
    nullable: false,
    description: 'Removes 1 to 50 entries; an absent one is reported as unchanged.',
    args: { playerIds: field.arg.idList({ required: true }) },
    resolve: (_root, args, ctx) => refusable(removeFromWatchList(getPool(), viewer(ctx), args.playerIds.map(String))),
  }),
  clearWatchList: field.field({
    type: WatchListChangeRef,
    nullable: false,
    description: 'Removes every entry.',
    resolve: (_root, _args, ctx) => refusable(clearWatchList(getPool(), viewer(ctx))),
  }),
}));
