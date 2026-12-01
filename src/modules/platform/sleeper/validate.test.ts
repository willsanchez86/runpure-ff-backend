/** Sleeper response validation (planning spec ff-platform-integration-spec §1.1, §1.2) on synthetic
 * fixtures shaped like the documented examples: normal, empty, partial and malformed. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SleeperError } from './client.js';
import {
  parseLeague,
  parseLeagueUsers,
  parseLeagues,
  parseMatchups,
  parseNflState,
  parsePlayerLabels,
  parseRosters,
  parseTransactions,
  parseUser,
} from './validate.js';

/** Asserts the call throws MALFORMED_RESPONSE. */
function malformed(call: () => unknown): void {
  assert.throws(call, (error: unknown) => error instanceof SleeperError && error.code === 'MALFORMED_RESPONSE');
}

const LEAGUE = {
  league_id: '1100000000000000001',
  name: 'Synthetic League',
  season: '2026',
  status: 'in_season',
  season_type: 'regular',
  sport: 'nfl',
  total_rosters: 2,
  previous_league_id: null,
  settings: { playoff_week_start: 15, waiver_type: 2, waiver_budget: 100, taxi_slots: 0, custom_thing: 7 },
  scoring_settings: { pass_td: 4, rec: 0.5, bonus_rec_te: 0.5, idp_tkl: 1 },
  roster_positions: ['QB', 'RB', 'RB', 'WR', 'WR', 'TE', 'FLEX', 'SUPER_FLEX', 'DEF', 'BN', 'BN'],
};

test('user: IDs stay strings; an unknown user (null body) is NOT_FOUND', () => {
  assert.deepEqual(parseUser({ user_id: '1200000000000000002', username: 'synthetic', display_name: 'Synthetic' }), {
    userId: '1200000000000000002',
    username: 'synthetic',
    displayName: 'Synthetic',
  });
  assert.throws(() => parseUser(null), (error: unknown) => error instanceof SleeperError && error.code === 'NOT_FOUND');
  malformed(() => parseUser({ user_id: 12345 }));
});

test('league: every scoring key and roster slot is kept, in order, with unknown settings untouched', () => {
  const league = parseLeague(LEAGUE);
  assert.equal(league.season, 2026);
  assert.deepEqual(league.scoringSettings, { pass_td: 4, rec: 0.5, bonus_rec_te: 0.5, idp_tkl: 1 });
  assert.deepEqual(league.rosterPositions, LEAGUE.roster_positions);
  assert.equal(league.settings.custom_thing, 7);
  assert.deepEqual(parseLeagues([]), []);
  malformed(() => parseLeague({ ...LEAGUE, roster_positions: 'QB' }));
  malformed(() => parseLeague({ ...LEAGUE, scoring_settings: { 'bad key': 1 } }));
  malformed(() => parseLeagues({}));
});

test('league users: is_owner means commissioner; team name comes from metadata', () => {
  const [member] = parseLeagueUsers([
    { user_id: '1200000000000000002', display_name: 'Synthetic', is_owner: true, metadata: { team_name: 'Team S' } },
  ]);
  assert.deepEqual(member, { userId: '1200000000000000002', displayName: 'Synthetic', teamName: 'Team S', isCommissioner: true });
  assert.equal(parseLeagueUsers([{ user_id: '3', display_name: null }])[0]?.isCommissioner, false);
});

test('rosters: starters keep order, "0" marks an empty slot, DEF ids are team codes, points combine decimals', () => {
  const [roster] = parseRosters([
    {
      roster_id: 1,
      owner_id: '1200000000000000002',
      co_owners: ['1300000000000000003'],
      players: ['4046', '0000', 'DET', '6794'],
      starters: ['4046', '0', 'DET'],
      reserve: ['6794'],
      taxi: null,
      settings: { wins: 8, losses: 4, ties: 0, fpts: 1450, fpts_decimal: 36, fpts_against: 1300, fpts_against_decimal: 5 },
    },
  ]);
  assert.deepEqual(roster?.starters, ['4046', '0', 'DET']);
  assert.deepEqual(roster?.coOwners, ['1300000000000000003']);
  assert.deepEqual(roster?.taxi, []);
  assert.equal(roster?.pointsFor, 1450.36);
  assert.equal(roster?.pointsAgainst, 1300.05);
  assert.equal(roster?.waiverPosition, null);
});

test('rosters: a pre-draft roster with null players is valid and empty; bad shapes are rejected', () => {
  const [roster] = parseRosters([{ roster_id: 2, owner_id: null, players: null, starters: null, settings: {} }]);
  assert.deepEqual(roster?.players, []);
  assert.equal(roster?.wins, null);
  malformed(() => parseRosters([{ roster_id: '1' }]));
  malformed(() => parseRosters([{ roster_id: 1 }, { roster_id: 1 }]));
  malformed(() => parseRosters([{ roster_id: 1, players: ['ok', 'not ok!'] }]));
});

test('matchups: missing points stay null, never zero; per-player points are read when present', () => {
  const matchups = parseMatchups([
    { roster_id: 1, matchup_id: 1, points: 101.5, starters: ['4046'], players: ['4046', '6794'], starters_points: [20.5], players_points: { '4046': 20.5, '6794': 3 } },
    { roster_id: 2, matchup_id: 1, points: null, starters: ['0'], players: [] },
    { roster_id: 3, matchup_id: null, starters: [], players: [] },
  ]);
  assert.equal(matchups[0]?.playersPoints?.['6794'], 3);
  assert.equal(matchups[1]?.points, null);
  assert.equal(matchups[1]?.startersPoints, null);
  assert.equal(matchups[2]?.matchupId, null);
  malformed(() => parseMatchups([{ roster_id: 1, points: 'a lot' }]));
});

test('transactions: parties, assets and timestamps are kept; unmodeled fields go to extra', () => {
  const [trade] = parseTransactions([
    {
      transaction_id: '1400000000000000004',
      type: 'trade',
      status: 'complete',
      leg: 5,
      created: 1760000000000,
      status_updated: 1760000100000,
      creator: '1200000000000000002',
      roster_ids: [1, 2],
      consenter_ids: [1, 2],
      adds: { '4046': 2, '6794': 1 },
      drops: { '4046': 1, '6794': 2 },
      draft_picks: [{ season: '2027', round: 1, roster_id: 1, previous_owner_id: 1, owner_id: 2 }],
      waiver_budget: [{ sender: 1, receiver: 2, amount: 10 }],
      settings: null,
      metadata: { notes: 'synthetic' },
    },
  ]);
  assert.equal(trade?.week, 5);
  assert.deepEqual(trade?.draftPicks, [{ season: 2027, round: 1, rosterId: 1, previousOwnerId: 1, ownerId: 2 }]);
  assert.deepEqual(trade?.waiverBudget, [{ sender: 1, receiver: 2, amount: 10 }]);
  assert.deepEqual(trade?.extra, { metadata: { notes: 'synthetic' } });
  const [claim] = parseTransactions([
    { transaction_id: '15', type: 'waiver', status: 'failed', leg: 6, roster_ids: [1], adds: { '4046': 1 }, drops: null, settings: { waiver_bid: 44, seq: 2 } },
  ]);
  assert.equal(claim?.waiverBid, 44);
  assert.deepEqual(claim?.drops, {});
  assert.deepEqual(claim?.extra, { settings: { seq: 2 } });
  assert.deepEqual(parseTransactions([]), []);
  malformed(() => parseTransactions([{ transaction_id: '16', type: 'trade', status: 'complete', adds: { '4046': 'two' } }]));
});

test('nfl state: season and week are read; a missing week is rejected', () => {
  assert.deepEqual(parseNflState({ season: '2026', season_type: 'regular', week: 13, leg: 13, display_week: 13 }), {
    season: 2026,
    seasonType: 'regular',
    week: 13,
    leg: 13,
    displayWeek: 13,
  });
  malformed(() => parseNflState({ season: '2026', season_type: 'regular' }));
});

test('players map: only the requested IDs are labelled', () => {
  const labels = parsePlayerLabels(
    { '9999': { full_name: 'Unmapped Rookie', position: 'WR', team: 'DET' }, '4046': { first_name: 'Other', last_name: 'Player' } },
    new Set(['9999', '1']),
  );
  assert.deepEqual([...labels.keys()], ['9999']);
  assert.equal(labels.get('9999')?.name, 'Unmapped Rookie');
  malformed(() => parsePlayerLabels([], new Set(['1'])));
});
