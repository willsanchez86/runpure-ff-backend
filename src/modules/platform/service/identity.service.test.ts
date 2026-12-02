/** Identity resolution (planning spec ff-platform-integration-spec §3.4; PI-T06): mapped, unresolved,
 * conflicting, the defense alias and legacy codes. The database lookups are covered by the platform
 * integration tests. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UNRESOLVED, conflictingIds, resolveReference, type IdentityMappings } from './identity.service.js';

const MAPPINGS: IdentityMappings = {
  players: new Map([['4046', '00-0033873'], ['CLASH', '00-0000001']]),
  // Sleeper's Rams code LAR maps to nflverse LA; legacy codes (OAK, SD, STL) have no mapping
  teams: new Map([['DET', 'DET'], ['LAR', 'LA'], ['CLASH', 'NE']]),
};

test('a mapped player ID resolves to its gsis_id', () => {
  assert.deepEqual(resolveReference('4046', MAPPINGS), { gsisId: '00-0033873', teamAbbr: null });
});

test('a defense code resolves to its team, including the Rams alias', () => {
  assert.deepEqual(resolveReference('DET', MAPPINGS), { gsisId: null, teamAbbr: 'DET' });
  assert.deepEqual(resolveReference('LAR', MAPPINGS), { gsisId: null, teamAbbr: 'LA' });
});

test('an unmapped ID, a legacy team code and an empty slot stay unresolved', () => {
  assert.deepEqual(resolveReference('9999', MAPPINGS), UNRESOLVED);
  assert.deepEqual(resolveReference('OAK', MAPPINGS), UNRESOLVED);
  assert.deepEqual(resolveReference(null, MAPPINGS), UNRESOLVED);
});

test('an ID mapped both as a player and a team is a conflict and stays unresolved', () => {
  assert.deepEqual(resolveReference('CLASH', MAPPINGS), UNRESOLVED);
  assert.deepEqual(conflictingIds(MAPPINGS), ['CLASH']);
});

test('a mapping that arrives later resolves the same ID on the next refresh', () => {
  const before = resolveReference('7000', MAPPINGS);
  const after = resolveReference('7000', { ...MAPPINGS, players: new Map([...MAPPINGS.players, ['7000', '00-0040000']]) });
  assert.deepEqual(before, UNRESOLVED);
  assert.deepEqual(after, { gsisId: '00-0040000', teamAbbr: null });
});
