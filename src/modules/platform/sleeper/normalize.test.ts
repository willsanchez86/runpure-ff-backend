/** Normalization (planning spec ff-platform-integration-spec §2.3 "Absent is not empty", §6.3; Appendix A
 * §A8–§A10): a list the platform didn't send is never treated as empty. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeMatchup, normalizeRoster, normalizeTransaction, transactionRosterIds } from './normalize.js';
import type { SleeperRoster } from './validate.js';

const ROSTER: SleeperRoster = {
  rosterId: 1, ownerId: 'owner', coOwners: ['co'], players: ['A', 'B', 'C', 'D', 'E'], starters: ['A', '0'],
  reserve: ['C'], taxi: ['D'], wins: 1, losses: 0, ties: 0, pointsFor: 10.5, pointsAgainst: 9, waiverPosition: 2,
  waiverBudgetUsed: 5, totalMoves: 3,
};

test('roster: every list supplied → every group, bench = players − starters − reserve − taxi, empty slot kept', () => {
  const roster = normalizeRoster(ROSTER, 'in_season');
  assert.equal(roster.team.listsSupplied, true);
  assert.deepEqual(roster.groups.starter, [{ slotIndex: 0, sourcePlayerId: 'A' }, { slotIndex: 1, sourcePlayerId: null }]);
  assert.deepEqual(roster.groups.bench, [{ slotIndex: 0, sourcePlayerId: 'B' }, { slotIndex: 1, sourcePlayerId: 'E' }]);
  assert.deepEqual(roster.groups.reserve, [{ slotIndex: 0, sourcePlayerId: 'C' }]);
  assert.deepEqual(roster.groups.taxi, [{ slotIndex: 0, sourcePlayerId: 'D' }]);
  assert.deepEqual(roster.coOwners, ['co']);
});

test('roster: empty lists are supplied and empty', () => {
  const roster = normalizeRoster({ ...ROSTER, players: [], starters: [], reserve: [], taxi: [], coOwners: [] }, 'in_season');
  assert.equal(roster.team.listsSupplied, true);
  assert.deepEqual(roster.groups, { starter: [], bench: [], reserve: [], taxi: [] });
  assert.deepEqual(roster.coOwners, []);
});

test('roster: absent players or starters → not supplied; bench kept; listsSupplied false', () => {
  const noPlayers = normalizeRoster({ ...ROSTER, players: undefined }, 'in_season');
  assert.equal(noPlayers.team.listsSupplied, false);
  assert.equal(noPlayers.groups.bench, undefined);
  assert.notEqual(noPlayers.groups.starter, undefined);
  const noStarters = normalizeRoster({ ...ROSTER, starters: undefined }, 'in_season');
  assert.equal(noStarters.groups.starter, undefined);
  assert.equal(noStarters.groups.bench, undefined);
});

test('roster: null players is empty only before or during the draft', () => {
  const inSeason = normalizeRoster({ ...ROSTER, players: null, starters: null }, 'in_season');
  assert.equal(inSeason.team.listsSupplied, false);
  assert.equal(inSeason.groups.bench, undefined);
  assert.equal(inSeason.groups.starter, undefined);
  const preDraft = normalizeRoster({ ...ROSTER, players: null, starters: null, reserve: [], taxi: [] }, 'pre_draft');
  assert.equal(preDraft.team.listsSupplied, true);
  assert.deepEqual(preDraft.groups, { starter: [], bench: [], reserve: [], taxi: [] });
});

test('roster: absent taxi keeps stored taxi players out of the bench; absent co_owners stays undefined', () => {
  const roster = normalizeRoster({ ...ROSTER, taxi: undefined, coOwners: undefined }, 'in_season', ['D']);
  assert.equal(roster.team.listsSupplied, false);
  assert.equal(roster.groups.taxi, undefined);
  assert.deepEqual(roster.groups.bench?.map((slot) => slot.sourcePlayerId), ['B', 'E']);
  assert.equal(roster.coOwners, undefined);
});

test('roster: absent reserve → reserve and bench not supplied', () => {
  const roster = normalizeRoster({ ...ROSTER, reserve: undefined }, 'in_season');
  assert.equal(roster.groups.reserve, undefined);
  assert.equal(roster.groups.bench, undefined);
});

test('matchup: starters_points first, players_points for bench; absent points stay undefined (kept)', () => {
  const both = normalizeMatchup({
    rosterId: 1, matchupId: 2, points: 50, customPoints: null, starters: ['A', '0'], players: ['A', 'B'],
    startersPoints: [10, 0], playersPoints: new Map([['A', 10], ['B', 4]]),
  });
  assert.deepEqual(both.starters, [{ slotIndex: 0, sourcePlayerId: 'A', sourcePoints: 10 }, { slotIndex: 1, sourcePlayerId: null, sourcePoints: 0 }]);
  assert.deepEqual(both.bench, [{ slotIndex: 0, sourcePlayerId: 'B', sourcePoints: 4 }]);
  const none = normalizeMatchup({ rosterId: 1, matchupId: null, points: null, customPoints: null, starters: ['A'], players: ['A', 'B'], startersPoints: undefined, playersPoints: undefined });
  assert.equal(none.starters?.[0]?.sourcePoints, undefined);
  assert.equal(none.bench?.[0]?.sourcePoints, undefined);
  assert.equal(none.sourcePoints, null);
  const playersOnly = normalizeMatchup({ rosterId: 1, matchupId: 1, points: 1, customPoints: null, starters: ['A'], players: ['A', 'C'], startersPoints: undefined, playersPoints: new Map([['A', 7]]) });
  assert.equal(playersOnly.starters?.[0]?.sourcePoints, 7);
  assert.equal(playersOnly.bench?.[0]?.sourcePoints, null, 'sent, but not for this player');
});

test('matchup: absent starters or players are not supplied (undefined), never an empty lineup', () => {
  const absent = normalizeMatchup({ rosterId: 1, matchupId: 1, points: 10, customPoints: null, starters: undefined, players: undefined, startersPoints: undefined, playersPoints: undefined });
  assert.equal(absent.starters, undefined);
  assert.equal(absent.bench, undefined);
  const noPlayers = normalizeMatchup({ rosterId: 1, matchupId: 1, points: 10, customPoints: null, starters: ['A'], players: undefined, startersPoints: undefined, playersPoints: undefined });
  assert.equal(noPlayers.starters?.length, 1);
  assert.equal(noPlayers.bench, undefined, 'the bench needs both lists');
  const empty = normalizeMatchup({ rosterId: 1, matchupId: 1, points: 0, customPoints: null, starters: [], players: [], startersPoints: undefined, playersPoints: undefined });
  assert.deepEqual([empty.starters, empty.bench], [[], []]);
});

test('transaction: parties, consenters, adds, drops, picks and budget become rows; times become dates', () => {
  const row = normalizeTransaction({
    transactionId: 't1', type: 'trade', status: 'complete', week: 5, createdMs: 1760000000000, statusUpdatedMs: null,
    creator: 'u1', rosterIds: [1, 2], consenterIds: [2], adds: new Map([['A', 2]]), drops: new Map([['A', 1]]),
    draftPicks: [{ season: 2027, round: 1, rosterId: 3, previousOwnerId: null, ownerId: 2 }],
    waiverBudget: [{ sender: 1, receiver: 2, amount: 10 }], waiverBid: null,
  });
  assert.equal(row.sourceCreatedAt?.toISOString(), '2025-10-09T08:53:20.000Z');
  assert.equal(row.sourceStatusUpdatedAt, null);
  assert.deepEqual(row.rosters, [{ rosterId: 1, role: 'party' }, { rosterId: 2, role: 'party' }, { rosterId: 2, role: 'consenter' }]);
  assert.deepEqual(row.players, [{ action: 'add', sourcePlayerId: 'A', rosterId: 2 }, { action: 'drop', sourcePlayerId: 'A', rosterId: 1 }]);
  assert.deepEqual([...transactionRosterIds(row)].sort(), [1, 2, 3]);
});
