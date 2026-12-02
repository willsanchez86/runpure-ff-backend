/** Read models for the platform GraphQL contract (planning spec ff-platform-integration-spec §6). Every
 * function takes the viewer's resolved access; only ACTIVE access triggers a platform call, RETAINED access
 * serves the kept copy as NOT_CURRENT, and NONE never reaches these functions (spec §6.5). */
import type { Pool, RowDataPacket } from 'mysql2/promise';
import type { ConnectionRecord } from '../model/connection.model.js';
import {
  readCoOwners,
  readLeague,
  readLinksForUser,
  readMatchups,
  readMembers,
  readRosterSlots,
  readRulesAndPositions,
  readTeams,
  readTransactions,
  readUnresolved,
  type LeagueRecord,
  type MemberRecord,
  type SlotRecord,
  type TeamRecord,
  type TransactionRecord,
} from '../model/read.model.js';
import { readCapabilities, readSync, readSyncForLeagues, type LeagueResource, type SyncState } from '../model/sync.model.js';
import {
  accessFromLinks,
  connectionHealth,
  identityCoverage,
  leagueCapabilities,
  leagueResourceFreshness,
  resourceFreshness,
  rosterCollection,
  type CapabilityValue,
  type ConnectionHealth,
  type IdentityCoverage,
  type LeagueAccess,
  type ResourceFreshness,
  type RosterCollection,
} from './access.service.js';
import { FRESHNESS_LIMITS_MS, freshnessLimitMs, isFresh, type RefreshService } from './refresh.service.js';

/** A league as the viewer may see it (access resolved once, carried to nested fields; spec §6.5). */
export interface LeagueView {
  league: LeagueRecord;
  access: Exclude<LeagueAccess, 'NONE'>;
  viewerUserId: number;
}

/** Shared dependencies of the read models. */
export interface ViewDeps {
  pool: Pool;
  refresh: RefreshService;
  now: () => Date;
}

/** Resolves the viewer's access to a league; undefined when absent or unreachable (reads as not found). */
export async function viewLeague(deps: ViewDeps, userId: number, leagueId: number): Promise<LeagueView | undefined> {
  const links = await readLinksForUser(deps.pool, userId, { leagueId });
  const access = accessFromLinks(links);
  if (access === 'NONE') return undefined;
  const league = await readLeague(deps.pool, leagueId);
  if (!league) return undefined;
  return { league, access, viewerUserId: userId };
}

/** Refreshes when the viewer is ACTIVE, then returns the resource's sync row and freshness. */
async function freshness(deps: ViewDeps, view: LeagueView, resource: LeagueResource, week: number): Promise<{ state: SyncState | undefined; freshness: ResourceFreshness }> {
  const keyedWeek = resource === 'matchups' || resource === 'transactions' ? week : 0;
  if (view.access === 'ACTIVE') await deps.refresh.ensureFresh(view.league.id, resource, keyedWeek);
  const state = await readSync(deps.pool, view.league.id, resource, keyedWeek);
  // a RETAINED viewer never triggers a platform call, not even for the NFL state (spec §5.6)
  const currentWeek = keyedWeek === 0 ? 0 : await deps.refresh.currentWeek({ call: view.access === 'ACTIVE' });
  const limit = freshnessLimitMs(resource, keyedWeek, currentWeek);
  return { state, freshness: leagueResourceFreshness(state, limit, view.access, deps.now().getTime()) };
}

/** GraphQL LeagueSettings data. */
export interface SettingsView {
  league: LeagueRecord;
  scoring: { statKey: string; points: number | null }[];
  positions: string[];
}

/** settings: LeagueSettingsResult. */
export async function settingsResult(deps: ViewDeps, view: LeagueView): Promise<{ freshness: ResourceFreshness; data: SettingsView | null }> {
  const result = await freshness(deps, view, 'settings', 0);
  if (!result.state?.successAt) return { freshness: result.freshness, data: null };
  const league = (await readLeague(deps.pool, view.league.id)) ?? view.league;
  return { freshness: result.freshness, data: { league, ...(await readRulesAndPositions(deps.pool, view.league.id)) } };
}

/** members: LeagueMembersResult. */
export async function membersResult(deps: ViewDeps, view: LeagueView): Promise<{ freshness: ResourceFreshness; data: MemberRecord[] | null }> {
  const result = await freshness(deps, view, 'members', 0);
  return { freshness: result.freshness, data: result.state?.successAt ? await readMembers(deps.pool, view.league.id) : null };
}

/** One team as served. */
export interface TeamView {
  leagueId: number;
  team: TeamRecord;
  owner: MemberRecord | null;
  coOwners: MemberRecord[];
  slots: (SlotRecord & { slotCode: string | null })[];
  isViewerTeam: boolean;
}

/** The viewer's platform user IDs through ACTIVE connections only, for isViewerTeam (spec §6.5; owner, 2026-12-01). */
async function viewerSourceUserIds(deps: ViewDeps, userId: number): Promise<Set<string>> {
  const [rows] = await deps.pool.query<RowDataPacket[]>("SELECT source_user_id FROM platform_connection WHERE user_id = ? AND status = 'active'", [userId]);
  return new Set(rows.map((row) => String(row.source_user_id)));
}

/** A member placeholder for an ID with no member row (never expected: members are written first). */
function memberOf(members: readonly MemberRecord[], sourceUserId: string): MemberRecord {
  return members.find((member) => member.sourceUserId === sourceUserId) ?? { sourceUserId, displayName: null, teamName: null, isCommissioner: false, current: false };
}

/** rosters: LeagueRostersResult, with collection, identity and freshness reported separately (spec §6.3). */
export async function rostersResult(
  deps: ViewDeps,
  view: LeagueView,
): Promise<{ freshness: ResourceFreshness; collection: RosterCollection | null; identity: IdentityCoverage | null; data: TeamView[] | null }> {
  const result = await freshness(deps, view, 'rosters', 0);
  if (!result.state?.successAt) return { freshness: result.freshness, collection: null, identity: null, data: null };
  const [teams, slots, coOwners, members, positions, viewerIds] = await Promise.all([
    readTeams(deps.pool, view.league.id),
    readRosterSlots(deps.pool, view.league.id),
    readCoOwners(deps.pool, view.league.id),
    readMembers(deps.pool, view.league.id),
    readRulesAndPositions(deps.pool, view.league.id).then((rules) => rules.positions),
    viewerSourceUserIds(deps, view.viewerUserId),
  ]);
  // starter i takes the code of the i-th non-bench position (Appendix A §A5)
  const starterCodes = positions.filter((code) => code !== 'BN');
  const data = teams.map((team): TeamView => {
    const teamCoOwners = coOwners.filter((row) => row.rosterId === team.rosterId).map((row) => memberOf(members, row.sourceUserId));
    const ownerIds = [team.ownerSourceUserId, ...teamCoOwners.map((member) => member.sourceUserId)].filter((id): id is string => id !== null);
    return {
      leagueId: view.league.id,
      team,
      owner: team.ownerSourceUserId === null ? null : memberOf(members, team.ownerSourceUserId),
      coOwners: teamCoOwners,
      slots: slots
        .filter((slot) => slot.rosterId === team.rosterId)
        .map((slot) => ({ ...slot, slotCode: slot.slotGroup === 'starter' ? (starterCodes[slot.slotIndex] ?? null) : null })),
      isViewerTeam: ownerIds.some((id) => viewerIds.has(id)),
    };
  });
  return { freshness: result.freshness, collection: rosterCollection(teams, view.league.totalRosters), identity: identityCoverage(slots), data };
}

/** standings: LeagueStandingsResult (same endpoint as rosters, its own freshness). */
export async function standingsResult(deps: ViewDeps, view: LeagueView): Promise<{ freshness: ResourceFreshness; data: TeamRecord[] | null }> {
  const result = await freshness(deps, view, 'standings', 0);
  return { freshness: result.freshness, data: result.state?.successAt ? await readTeams(deps.pool, view.league.id) : null };
}

/** matchups(week): LeagueMatchupsResult. */
export async function matchupsResult(deps: ViewDeps, view: LeagueView, week: number) {
  const result = await freshness(deps, view, 'matchups', week);
  if (!result.state?.successAt) return { freshness: result.freshness, week, leagueId: view.league.id, data: null };
  const { teams, slots } = await readMatchups(deps.pool, view.league.id, week);
  const data = teams.map((team) => ({
    leagueId: view.league.id,
    ...team,
    opponentRosterId: team.matchupId === null ? null : (teams.find((other) => other.matchupId === team.matchupId && other.rosterId !== team.rosterId)?.rosterId ?? null),
    starters: slots.filter((slot) => slot.rosterId === team.rosterId && slot.slotGroup === 'starter'),
    bench: slots.filter((slot) => slot.rosterId === team.rosterId && slot.slotGroup === 'bench'),
  }));
  return { freshness: result.freshness, week, leagueId: view.league.id, data };
}

/** transactions(week): LeagueTransactionsResult. */
export async function transactionsResult(
  deps: ViewDeps,
  view: LeagueView,
  week: number,
): Promise<{ freshness: ResourceFreshness; week: number; data: (TransactionRecord & { leagueId: number; creator: MemberRecord | null })[] | null }> {
  const result = await freshness(deps, view, 'transactions', week);
  if (!result.state?.successAt) return { freshness: result.freshness, week, data: null };
  const [transactions, members] = await Promise.all([readTransactions(deps.pool, view.league.id, week), readMembers(deps.pool, view.league.id)]);
  return {
    freshness: result.freshness,
    week,
    data: transactions.map((transaction) => ({
      ...transaction,
      leagueId: view.league.id,
      creator: transaction.creatorSourceUserId === null ? null : memberOf(members, transaction.creatorSourceUserId),
    })),
  };
}

/** capabilities: [Capability!]!. */
export async function capabilitiesOf(deps: ViewDeps, view: LeagueView): Promise<CapabilityValue[]> {
  const [syncRows, observations] = await Promise.all([readSyncForLeagues(deps.pool, [view.league.id]), readCapabilities(deps.pool, [view.league.id])]);
  return leagueCapabilities(syncRows, observations);
}

/** unresolvedPlayers: IDs with where each was seen; labels from the players map when available (spec §1). */
export async function unresolvedOf(deps: ViewDeps, view: LeagueView) {
  const rows = await readUnresolved(deps.pool, view.league.id);
  const byId = new Map<string, Set<string>>();
  for (const row of rows) byId.set(row.sourcePlayerId, (byId.get(row.sourcePlayerId) ?? new Set()).add(row.resource));
  const labels = view.access === 'ACTIVE' ? await deps.refresh.playerLabels([...byId.keys()]) : new Map();
  return [...byId.entries()].map(([sourcePlayerId, seenIn]) => ({
    sourcePlayerId,
    name: labels.get(sourcePlayerId)?.name ?? null,
    position: labels.get(sourcePlayerId)?.position ?? null,
    seenIn: [...seenIn].sort(),
  }));
}

/** A connection with its derived health and discovery freshness (spec §5.7). */
export interface ConnectionView {
  connection: ConnectionRecord;
  health: ConnectionHealth;
  discovery: ResourceFreshness;
}

/** Health and discovery freshness for one of the viewer's connections. */
export async function viewConnection(deps: ViewDeps, connection: ConnectionRecord, season: number): Promise<ConnectionView> {
  const nowMs = deps.now().getTime();
  const access: LeagueAccess = connection.status === 'active' ? 'ACTIVE' : 'RETAINED';
  const discoveryFresh = connection.syncSeason === season && isFresh(
    { successAt: connection.syncSuccessAt, freshVersion: 0, invalidationVersion: 0 } as SyncState,
    FRESHNESS_LIMITS_MS.discovery,
    nowMs,
  );
  const discovery = resourceFreshness(
    { successAt: connection.syncSeason === season ? connection.syncSuccessAt : null, attemptAt: connection.syncAttemptAt, errorAt: connection.syncErrorAt, errorCode: connection.syncErrorCode },
    FRESHNESS_LIMITS_MS.discovery,
    access,
    nowMs,
    discoveryFresh,
  );
  const links = (await readLinksForUser(deps.pool, connection.userId, { season })).filter((link) => link.connectionId === connection.id && link.leftAt === null);
  const syncRows = await readSyncForLeagues(deps.pool, [...new Set(links.map((link) => link.leagueId))]);
  const currentWeek = await deps.refresh.currentWeek({ call: false }); // health reads stored state only
  const outcomes = syncRows
    .filter((row) => row.week === 0 || row.week === currentWeek)
    .map((row) => ({ ...row, stale: !isFresh(row, freshnessLimitMs(row.resource, row.week, currentWeek), nowMs) }));
  return { connection, health: connectionHealth(connection, outcomes, nowMs), discovery };
}
