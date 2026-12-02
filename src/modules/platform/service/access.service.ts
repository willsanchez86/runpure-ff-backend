/** Viewer access, freshness states, collection and identity completeness, capabilities and connection health
 * (planning spec ff-platform-integration-spec §5.6, §5.7, §6.2–§6.5; ADR-0036). Pure functions over stored
 * state, so each rule is unit-tested without a database. */
import type { ConnectionRecord } from '../model/connection.model.js';
import type { LeagueLink, SlotRecord, TeamRecord } from '../model/read.model.js';
import type { CapabilityObservation, LeagueResource, SyncState } from '../model/sync.model.js';
import { COOLDOWN_MS, isFresh } from './refresh.service.js';

/** A viewer's access to a league (spec §5.6). */
export type LeagueAccess = 'NONE' | 'RETAINED' | 'ACTIVE';

/** ACTIVE through an active connection whose link has no left_at; RETAINED through any other link; else NONE. */
export function accessFromLinks(links: readonly LeagueLink[]): LeagueAccess {
  if (links.some((link) => link.connectionActive && link.leftAt === null)) return 'ACTIVE';
  return links.length > 0 ? 'RETAINED' : 'NONE';
}

/** GraphQL FreshnessState. */
export type FreshnessState = 'FRESH' | 'STALE' | 'NOT_CURRENT' | 'UNAVAILABLE';

/** GraphQL ResourceFreshness. */
export interface ResourceFreshness {
  state: FreshnessState;
  maxAgeSeconds: number;
  lastSuccessAt: Date | null;
  lastAttemptAt: Date | null;
  error: { code: string; at: Date } | null;
  cooldownUntil: Date | null;
}

/** Freshness of one stored resource for a viewer (spec §6.2): RETAINED viewers always see NOT_CURRENT. */
export function resourceFreshness(
  state: { successAt: Date | null; attemptAt: Date | null; errorAt: Date | null; errorCode: string | null; forcedAt?: Date | null } | undefined,
  limitMs: number,
  access: LeagueAccess,
  nowMs: number,
  fresh = false,
): ResourceFreshness {
  const successAt = state?.successAt ?? null;
  const errorAt = state?.errorAt ?? null;
  const failing = errorAt !== null && state?.errorCode != null && (successAt === null || errorAt.getTime() >= successAt.getTime());
  const forcedAt = state?.forcedAt ?? null;
  const cooldownEnd = forcedAt === null ? null : forcedAt.getTime() + COOLDOWN_MS;
  let freshnessState: FreshnessState;
  if (successAt === null) freshnessState = 'UNAVAILABLE';
  else if (access !== 'ACTIVE') freshnessState = 'NOT_CURRENT';
  // a latest attempt that failed is STALE even inside the limit (spec §6.2; review, 2026-12-01)
  else freshnessState = fresh && !failing ? 'FRESH' : 'STALE';
  return {
    state: freshnessState,
    maxAgeSeconds: Math.round(limitMs / 1000),
    lastSuccessAt: successAt,
    lastAttemptAt: state?.attemptAt ?? null,
    error: failing ? { code: state?.errorCode ?? 'UNKNOWN', at: errorAt } : null,
    cooldownUntil: cooldownEnd !== null && cooldownEnd > nowMs ? new Date(cooldownEnd) : null,
  };
}

/** Freshness of a league resource from its sync row. */
export function leagueResourceFreshness(state: SyncState | undefined, limitMs: number, access: LeagueAccess, nowMs: number): ResourceFreshness {
  return resourceFreshness(state, limitMs, access, nowMs, isFresh(state, limitMs, nowMs));
}

/** GraphQL RosterCollection. */
export type RosterCollection = 'COMPLETE' | 'INCOMPLETE';

/** COMPLETE only when the league has total_rosters teams and every one had every list supplied (spec §6.3). */
export function rosterCollection(teams: readonly TeamRecord[], totalRosters: number): RosterCollection {
  return teams.length === totalRosters && teams.every((team) => team.listsSupplied) ? 'COMPLETE' : 'INCOMPLETE';
}

/** GraphQL IdentityCoverage. */
export interface IdentityCoverage {
  references: number;
  resolved: number;
  unresolved: number;
  complete: boolean;
}

/** Counts non-empty roster references and how many resolved (spec §6.3). */
export function identityCoverage(slots: readonly SlotRecord[]): IdentityCoverage {
  const references = slots.filter((slot) => slot.sourcePlayerId !== null);
  const resolved = references.filter((slot) => slot.gsisId !== null || slot.teamAbbr !== null).length;
  const unresolved = references.length - resolved;
  return { references: references.length, resolved, unresolved, complete: unresolved === 0 };
}

/** GraphQL CapabilityName. */
export type CapabilityName =
  | 'READ_LEAGUE' | 'READ_MEMBERS' | 'READ_ROSTERS' | 'READ_STANDINGS' | 'READ_MATCHUPS' | 'READ_TRANSACTIONS'
  | 'READ_PLAYER_SCORES' | 'READ_CO_OWNERS' | 'READ_TAXI'
  | 'READ_PENDING_CLAIMS' | 'READ_PENDING_TRADES' | 'SET_LINEUP' | 'ADD_DROP' | 'SUBMIT_CLAIM' | 'TRADE_ACTIONS';

/** GraphQL Capability. */
export interface CapabilityValue {
  name: CapabilityName;
  state: 'SUPPORTED' | 'UNSUPPORTED' | 'UNKNOWN' | 'TEMPORARILY_UNAVAILABLE';
  basis: 'DOCUMENTED' | 'OBSERVED';
  verifiedAt: Date | null;
  checkedAt: Date | null;
}

/** Capabilities Sleeper's read-only API does not offer; set by the documentation review (spec §6.4). */
export const SLEEPER_DOCUMENTED_UNSUPPORTED = {
  reviewedAt: new Date('2026-12-01T00:00:00Z'),
  names: ['READ_PENDING_CLAIMS', 'READ_PENDING_TRADES', 'SET_LINEUP', 'ADD_DROP', 'SUBMIT_CLAIM', 'TRADE_ACTIONS'] as CapabilityName[],
};

const READ_CAPABILITIES: [CapabilityName, LeagueResource][] = [
  ['READ_LEAGUE', 'settings'], ['READ_MEMBERS', 'members'], ['READ_ROSTERS', 'rosters'],
  ['READ_STANDINGS', 'standings'], ['READ_MATCHUPS', 'matchups'], ['READ_TRANSACTIONS', 'transactions'],
];
const OBSERVED_CAPABILITIES: [CapabilityName, CapabilityObservation['capability']][] = [
  ['READ_PLAYER_SCORES', 'player_scores'], ['READ_CO_OWNERS', 'co_owners'], ['READ_TAXI', 'taxi'],
];

/** A league's capabilities from its sync rows and observations (spec §6.4). */
export function leagueCapabilities(syncRows: readonly SyncState[], observations: readonly CapabilityObservation[]): CapabilityValue[] {
  const reads = READ_CAPABILITIES.map(([name, resource]): CapabilityValue => {
    const rows = syncRows.filter((row) => row.resource === resource && row.attemptAt !== null);
    if (rows.length === 0) return { name, state: 'UNKNOWN', basis: 'OBSERVED', verifiedAt: null, checkedAt: null };
    const latest = [...rows].sort((left, right) => (right.attemptAt?.getTime() ?? 0) - (left.attemptAt?.getTime() ?? 0))[0]!;
    const lastSuccess = rows.map((row) => row.successAt).filter((at): at is Date => at !== null).sort((left, right) => right.getTime() - left.getTime())[0] ?? null;
    const failing = latest.errorAt !== null && (latest.successAt === null || latest.errorAt.getTime() >= latest.successAt.getTime());
    if (failing) return { name, state: 'TEMPORARILY_UNAVAILABLE', basis: 'OBSERVED', verifiedAt: lastSuccess, checkedAt: latest.attemptAt };
    if (lastSuccess === null) return { name, state: 'UNKNOWN', basis: 'OBSERVED', verifiedAt: null, checkedAt: latest.attemptAt };
    return { name, state: 'SUPPORTED', basis: 'OBSERVED', verifiedAt: lastSuccess, checkedAt: latest.attemptAt };
  });
  const observed = OBSERVED_CAPABILITIES.map(([name, capability]): CapabilityValue => {
    const observation = observations.find((row) => row.capability === capability);
    if (!observation?.observedAt) return { name, state: 'UNKNOWN', basis: 'OBSERVED', verifiedAt: null, checkedAt: observation?.checkedAt ?? null };
    return { name, state: 'SUPPORTED', basis: 'OBSERVED', verifiedAt: observation.observedAt, checkedAt: observation.checkedAt };
  });
  const documented = SLEEPER_DOCUMENTED_UNSUPPORTED.names.map((name): CapabilityValue => ({
    name, state: 'UNSUPPORTED', basis: 'DOCUMENTED', verifiedAt: SLEEPER_DOCUMENTED_UNSUPPORTED.reviewedAt, checkedAt: null,
  }));
  return [...reads, ...observed, ...documented];
}

/** GraphQL ConnectionHealth. */
export type ConnectionHealth = 'OK' | 'OUT_OF_DATE' | 'BROKEN' | 'RECONNECT_NEEDED';

const DAY_MS = 24 * 60 * 60 * 1000;
const BREAKING_CODES = new Set(['MALFORMED_RESPONSE', 'FORBIDDEN', 'LIVE_DISABLED']);

/** One attempt outcome considered by health. */
interface AttemptOutcome {
  attemptAt: Date | null;
  successAt: Date | null;
  errorAt: Date | null;
  errorCode: string | null;
  stale: boolean;
}

/**
 * Health of one connection (spec §5.7), from its discovery state and the sync state of the leagues it
 * reaches. `leagueOutcomes` carries each league resource's latest attempt and whether it is past its limit.
 */
export function connectionHealth(connection: ConnectionRecord, leagueOutcomes: readonly AttemptOutcome[], nowMs: number): ConnectionHealth {
  if (connection.syncErrorCode === 'NOT_FOUND' && (connection.syncSuccessAt === null || (connection.syncErrorAt?.getTime() ?? 0) >= connection.syncSuccessAt.getTime())) return 'RECONNECT_NEEDED';
  const outcomes: AttemptOutcome[] = [
    { attemptAt: connection.syncAttemptAt, successAt: connection.syncSuccessAt, errorAt: connection.syncErrorAt, errorCode: connection.syncErrorCode, stale: false },
    ...leagueOutcomes,
  ];
  const failing = outcomes.filter((outcome) => outcome.errorAt !== null && outcome.errorCode !== null && (outcome.successAt === null || outcome.errorAt.getTime() >= outcome.successAt.getTime()));
  const latestFailure = [...failing].sort((left, right) => (right.errorAt?.getTime() ?? 0) - (left.errorAt?.getTime() ?? 0))[0];
  if (latestFailure && BREAKING_CODES.has(latestFailure.errorCode ?? '')) return 'BROKEN';
  const recentSuccess = outcomes.some((outcome) => outcome.successAt !== null && nowMs - outcome.successAt.getTime() <= DAY_MS);
  if (failing.length > 0 && !recentSuccess) return 'BROKEN';
  if (failing.length > 0 || leagueOutcomes.some((outcome) => outcome.stale)) return 'OUT_OF_DATE';
  return 'OK';
}
