/** Access, freshness, completeness, capabilities and health rules (planning spec ff-platform-integration-spec
 * §5.6, §5.7, §6.2–§6.4): the three facts — collection, identity, freshness — are reported independently. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ConnectionRecord } from '../model/connection.model.js';
import type { SlotRecord, TeamRecord } from '../model/read.model.js';
import type { SyncState } from '../model/sync.model.js';
import { accessFromLinks, connectionHealth, identityCoverage, leagueCapabilities, leagueResourceFreshness, rosterCollection } from './access.service.js';

const NOW = Date.parse('2026-12-01T12:00:00Z');
const at = (minutesAgo: number): Date => new Date(NOW - minutesAgo * 60_000);
const link = (connectionActive: boolean, leftAt: Date | null) => ({ leagueId: 1, connectionId: 1, connectionActive, leftAt, season: 2026 });

test('access: ACTIVE needs an active connection with a current link; any other link is RETAINED; none is NONE', () => {
  assert.equal(accessFromLinks([link(true, null)]), 'ACTIVE');
  assert.equal(accessFromLinks([link(false, null), link(true, at(5))]), 'RETAINED');
  assert.equal(accessFromLinks([]), 'NONE');
});

const sync = (overrides: Partial<SyncState>): SyncState => ({
  leagueId: 1, resource: 'rosters', week: 0, attemptAt: at(1), successAt: at(1), errorAt: null, forcedAt: null, errorCode: null,
  invalidationVersion: 0, freshVersion: 0, ...overrides,
});

test('freshness: FRESH, STALE with error, NOT_CURRENT for retained access, UNAVAILABLE when never retrieved', () => {
  const limit = 5 * 60_000;
  assert.equal(leagueResourceFreshness(sync({}), limit, 'ACTIVE', NOW).state, 'FRESH');
  const failed = leagueResourceFreshness(sync({ successAt: at(30), errorAt: at(1), errorCode: 'TIMEOUT' }), limit, 'ACTIVE', NOW);
  assert.equal(failed.state, 'STALE');
  assert.equal(failed.error?.code, 'TIMEOUT');
  assert.equal(leagueResourceFreshness(sync({}), limit, 'RETAINED', NOW).state, 'NOT_CURRENT');
  const never = leagueResourceFreshness(sync({ successAt: null, errorAt: at(1), errorCode: 'LIVE_DISABLED' }), limit, 'ACTIVE', NOW);
  assert.equal(never.state, 'UNAVAILABLE');
  assert.equal(never.error?.code, 'LIVE_DISABLED');
  assert.equal(leagueResourceFreshness(undefined, limit, 'ACTIVE', NOW).state, 'UNAVAILABLE');
});

test('freshness: an invalidated resource is STALE even inside its limit; a forced refresh reports its cooldown', () => {
  const limit = 5 * 60_000;
  assert.equal(leagueResourceFreshness(sync({ invalidationVersion: 1, freshVersion: 0 }), limit, 'ACTIVE', NOW).state, 'STALE');
  const forced = leagueResourceFreshness(sync({ forcedAt: new Date(NOW - 20_000) }), limit, 'ACTIVE', NOW);
  assert.equal(forced.cooldownUntil?.getTime(), NOW + 40_000);
  assert.equal(forced.maxAgeSeconds, 300);
});

const team = (rosterId: number, listsSupplied: boolean): TeamRecord => ({
  rosterId, ownerSourceUserId: null, wins: null, losses: null, ties: null, pointsFor: null, pointsAgainst: null,
  waiverPosition: null, waiverBudgetUsed: null, totalMoves: null, listsSupplied,
});

test('collection: COMPLETE only with total_rosters teams all supplied; a missing list is INCOMPLETE, not empty', () => {
  assert.equal(rosterCollection([team(1, true), team(2, true)], 2), 'COMPLETE');
  assert.equal(rosterCollection([team(1, true), team(2, false)], 2), 'INCOMPLETE');
  assert.equal(rosterCollection([team(1, true)], 2), 'INCOMPLETE');
});

const slot = (sourcePlayerId: string | null, gsisId: string | null, teamAbbr: string | null): SlotRecord => ({
  rosterId: 1, slotGroup: 'bench', slotIndex: 0, sourcePlayerId, gsisId, teamAbbr,
});

test('identity: empty slots are not references; complete only when nothing is unresolved', () => {
  assert.deepEqual(identityCoverage([slot('1', 'g', null), slot('DET', null, 'DET'), slot(null, null, null)]), { references: 2, resolved: 2, unresolved: 0, complete: true });
  assert.deepEqual(identityCoverage([slot('1', 'g', null), slot('9', null, null)]), { references: 2, resolved: 1, unresolved: 1, complete: false });
});

test('capabilities: UNKNOWN before the first attempt and before observation; documented ones UNSUPPORTED', () => {
  const before = leagueCapabilities([], []);
  assert.equal(before.find((capability) => capability.name === 'READ_ROSTERS')?.state, 'UNKNOWN');
  assert.equal(before.find((capability) => capability.name === 'READ_TAXI')?.state, 'UNKNOWN');
  assert.equal(before.find((capability) => capability.name === 'SET_LINEUP')?.state, 'UNSUPPORTED');
  assert.equal(before.find((capability) => capability.name === 'SET_LINEUP')?.basis, 'DOCUMENTED');
  const after = leagueCapabilities(
    [sync({}), sync({ resource: 'matchups', week: 3, successAt: at(60), errorAt: at(1), errorCode: 'FORBIDDEN' })],
    [{ leagueId: 1, capability: 'taxi', checkedAt: at(1), observedAt: at(1) }, { leagueId: 1, capability: 'co_owners', checkedAt: at(1), observedAt: null }],
  );
  assert.equal(after.find((capability) => capability.name === 'READ_ROSTERS')?.state, 'SUPPORTED');
  assert.equal(after.find((capability) => capability.name === 'READ_MATCHUPS')?.state, 'TEMPORARILY_UNAVAILABLE');
  assert.equal(after.find((capability) => capability.name === 'READ_TAXI')?.state, 'SUPPORTED');
  assert.equal(after.find((capability) => capability.name === 'READ_CO_OWNERS')?.state, 'UNKNOWN', 'checked but never present');
});

const connection = (overrides: Partial<ConnectionRecord>): ConnectionRecord => ({
  id: 1, userId: 'a', sourceCode: 'sleeper', sourceUserId: 'u', status: 'active', generation: 1, connectedAt: at(100), disconnectedAt: null,
  syncAttemptAt: at(1), syncSuccessAt: at(1), syncErrorAt: null, syncErrorCode: null, syncSeason: 2026, username: 'x', displayName: null,
  ...overrides,
});

test('health: OK, OUT_OF_DATE, BROKEN and RECONNECT_NEEDED', () => {
  assert.equal(connectionHealth(connection({}), [], NOW), 'OK');
  assert.equal(connectionHealth(connection({}), [{ attemptAt: at(1), successAt: at(40), errorAt: null, errorCode: null, stale: true }], NOW), 'OUT_OF_DATE');
  assert.equal(connectionHealth(connection({ syncErrorAt: at(1), syncErrorCode: 'TIMEOUT', syncSuccessAt: at(60) }), [], NOW), 'OUT_OF_DATE');
  assert.equal(connectionHealth(connection({ syncErrorAt: at(1), syncErrorCode: 'TIMEOUT', syncSuccessAt: at(60 * 30) }), [], NOW), 'BROKEN');
  assert.equal(connectionHealth(connection({ syncErrorAt: at(1), syncErrorCode: 'LIVE_DISABLED' }), [], NOW), 'BROKEN');
  assert.equal(connectionHealth(connection({ syncErrorAt: at(1), syncErrorCode: 'NOT_FOUND' }), [], NOW), 'RECONNECT_NEEDED');
});

test('freshness: a failed latest attempt inside the limit is STALE with its error, never FRESH (§6.2)', () => {
  const limit = 5 * 60_000;
  const failed = leagueResourceFreshness(sync({ successAt: at(2), errorAt: at(1), errorCode: 'TIMEOUT' }), limit, 'ACTIVE', NOW);
  assert.equal(failed.state, 'STALE');
  assert.equal(failed.error?.code, 'TIMEOUT');
});
