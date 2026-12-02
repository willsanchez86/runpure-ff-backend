/** Sleeper response validation (planning spec ff-platform-integration-spec §1.2 and Appendix A) on synthetic
 * fixtures shaped like the documented examples and the 2023 capture: every mapped field, every exclusion
 * rule, absent versus null versus empty lists, and malformed values. */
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
  type UnmappedFields,
} from './validate.js';

/** Asserts the call throws MALFORMED_RESPONSE. */
function malformed(call: () => unknown): void {
  assert.throws(call, (error: unknown) => error instanceof SleeperError && error.code === 'MALFORMED_RESPONSE');
}

const LEAGUE_ID = '1100000000000000001';

/** Every settings key in the capture: 40 mapped and 7 excluded (Appendix A §A3). */
const SETTINGS = {
  type: 2, best_ball: 0, start_week: 1, last_scored_leg: 12, league_average_match: 0, playoff_week_start: 15,
  playoff_teams: 6, playoff_type: 0, playoff_round_type: 0, playoff_seed_type: 0, reserve_slots: 2,
  reserve_allow_out: 1, reserve_allow_doubtful: 0, reserve_allow_sus: 1, reserve_allow_na: 0, reserve_allow_dnr: 0,
  reserve_allow_cov: 1, taxi_slots: 3, taxi_years: 1, taxi_allow_vets: 0, taxi_deadline: 0, bench_lock: 0,
  capacity_override: 0, disable_adds: 0, offseason_adds: 1, waiver_type: 2, waiver_budget: 100, waiver_bid_min: 0,
  waiver_clear_days: 2, waiver_day_of_week: 2, daily_waivers: 0, daily_waivers_hour: 0, daily_waivers_days: 5461,
  daily_waivers_last_ran: 15, trade_deadline: 11, disable_trades: 0, trade_review_days: 2, veto_votes_needed: 4,
  veto_auto_poll: 0, pick_trading: 1,
  num_teams: 2, leg: 13, max_keepers: 1, draft_rounds: 15, veto_show_votes: 0, commissioner_direct_invite: 0, last_report: 12,
};

const LEAGUE = {
  league_id: LEAGUE_ID,
  name: 'Synthetic League',
  season: '2026',
  status: 'in_season',
  season_type: 'regular',
  sport: 'nfl',
  total_rosters: 2,
  previous_league_id: '0',
  draft_id: '1500000000000000005',
  avatar: 'abc',
  metadata: { division_1: 'East', division_1_avatar: 'x', trophy_winner: 'y', auto_continue: 'on' },
  settings: SETTINGS,
  scoring_settings: { pass_td: 4, rec: 0.5, bonus_rec_te: 0.5, idp_tkl: 1, Weird_Key_2: -0.0625, empty_rule: null },
  roster_positions: ['QB', 'RB', 'RB', 'WR', 'WR', 'TE', 'FLEX', 'SUPER_FLEX', 'IDP_FLEX', 'DEF', 'BN', 'BN'],
};

test('user: IDs stay strings; an unknown user (null body) is NOT_FOUND; avatar excluded', () => {
  const unmapped: UnmappedFields = new Set();
  assert.deepEqual(
    parseUser({ user_id: '1200000000000000002', username: 'synthetic', display_name: 'Synthetic', avatar: 'a', is_bot: false }, unmapped),
    { userId: '1200000000000000002', username: 'synthetic', displayName: 'Synthetic' },
  );
  assert.deepEqual([...unmapped], ['user.is_bot']);
  assert.throws(() => parseUser(null), (error: unknown) => error instanceof SleeperError && error.code === 'NOT_FOUND');
  malformed(() => parseUser({ user_id: 12345 }));
  malformed(() => parseUser({ user_id: '1', username: '' }));
  malformed(() => parseUser({ user_id: '1', display_name: 'x'.repeat(65) }));
});

test('ID rule: 64 word characters accepted, 65 or other characters rejected', () => {
  assert.equal(parseUser({ user_id: 'a'.repeat(64) }).userId, 'a'.repeat(64));
  malformed(() => parseUser({ user_id: 'a'.repeat(65) }));
  malformed(() => parseUser({ user_id: '12-34' }));
});

test('league: the 40 mapped settings are typed; the 7 excluded keys and league metadata are not kept', () => {
  const unmapped: UnmappedFields = new Set();
  const league = parseLeague(LEAGUE, LEAGUE_ID, unmapped);
  assert.equal(Object.keys(league.settings).length, 40);
  assert.deepEqual(league.settings, {
    leagueType: 2, isBestBall: false, startWeek: 1, lastScoredWeek: 12, leagueAverageMatch: 0, playoffWeekStart: 15,
    playoffTeams: 6, playoffType: 0, playoffRoundType: 0, playoffSeedType: 0, reserveSlots: 2, reserveAllowsOut: true,
    reserveAllowsDoubtful: false, reserveAllowsSuspended: true, reserveAllowsNa: false, reserveAllowsDnr: false,
    reserveAllowsCovid: true, taxiSlots: 3, taxiYears: 1, taxiAllowsVeterans: false, taxiDeadlineWeek: 0, benchLock: false,
    capacityOverride: 0, addsDisabled: false, offseasonAddsAllowed: true, waiverType: 2, waiverBudget: 100, waiverBidMin: 0,
    waiverClearDays: 2, waiverDayOfWeek: 2, dailyWaivers: false, dailyWaiversHour: 0, dailyWaiversDaysCode: 5461,
    dailyWaiversLastRan: 15, tradeDeadlineWeek: 11, tradesDisabled: false, tradeReviewDays: 2, vetoVotesNeeded: 4,
    vetoAutoPoll: false, pickTradingAllowed: true,
  });
  assert.equal('settings' in league && 'num_teams' in league.settings, false);
  assert.equal(league.previousLeagueId, null, '"0" means no previous league');
  assert.equal(league.totalRosters, 2);
  assert.deepEqual([...unmapped], [], 'every key in the fixture is mapped or excluded');
});

test('league: a settings key not sent is null, never defaulted; unlisted keys are reported by path', () => {
  const unmapped: UnmappedFields = new Set();
  const league = parseLeague({ ...LEAGUE, settings: { waiver_budget: 200, brand_new_rule: 3 }, metadata: { new_meta: 1 }, new_top: 1 }, undefined, unmapped);
  assert.equal(league.settings.waiverBudget, 200);
  assert.equal(league.settings.taxiSlots, null);
  assert.equal(league.settings.benchLock, null);
  assert.deepEqual([...unmapped].sort(), ['league.metadata.new_meta', 'league.new_top', 'league.settings.brand_new_rule']);
});

test('league: settings are range-checked; a boolean other than 0 or 1 rejects the response', () => {
  malformed(() => parseLeague({ ...LEAGUE, settings: { ...SETTINGS, bench_lock: 2 } }));
  malformed(() => parseLeague({ ...LEAGUE, settings: { ...SETTINGS, bench_lock: true } }));
  malformed(() => parseLeague({ ...LEAGUE, settings: { ...SETTINGS, playoff_week_start: 23 } }));
  malformed(() => parseLeague({ ...LEAGUE, settings: { ...SETTINGS, waiver_budget: 16_777_216 } }));
  malformed(() => parseLeague({ ...LEAGUE, settings: { ...SETTINGS, taxi_slots: 1.5 } }));
  malformed(() => parseLeague({ ...LEAGUE, settings: { ...SETTINGS, waiver_type: -1 } }));
  malformed(() => parseLeague({ ...LEAGUE, settings: undefined }));
});

test('league: every scoring key is kept in order, any case, null kept as null; bad keys and values rejected', () => {
  const league = parseLeague(LEAGUE);
  assert.deepEqual(league.scoring, [
    { statKey: 'pass_td', points: 4 },
    { statKey: 'rec', points: 0.5 },
    { statKey: 'bonus_rec_te', points: 0.5 },
    { statKey: 'idp_tkl', points: 1 },
    { statKey: 'Weird_Key_2', points: -0.0625 },
    { statKey: 'empty_rule', points: null },
  ]);
  assert.equal(parseLeague({ ...LEAGUE, scoring_settings: { ['k'.repeat(64)]: 1 } }).scoring.length, 1);
  malformed(() => parseLeague({ ...LEAGUE, scoring_settings: { ['k'.repeat(65)]: 1 } }));
  malformed(() => parseLeague({ ...LEAGUE, scoring_settings: { 'bad key': 1 } }));
  malformed(() => parseLeague({ ...LEAGUE, scoring_settings: { pass_yd: 0.00001 } }));
  malformed(() => parseLeague({ ...LEAGUE, scoring_settings: { pass_yd: '0.04' } }));
  malformed(() => parseLeague({ ...LEAGUE, scoring_settings: { pass_yd: 100_000_000 } }));
  malformed(() => parseLeague({ ...LEAGUE, scoring_settings: null }));
});

test('league: every lineup position is kept in order, unknown codes included; codes with digits allowed', () => {
  assert.deepEqual(parseLeague(LEAGUE).positions, LEAGUE.roster_positions);
  assert.deepEqual(parseLeague({ ...LEAGUE, roster_positions: ['WR2', 'NEW_SLOT'] }).positions, ['WR2', 'NEW_SLOT']);
  malformed(() => parseLeague({ ...LEAGUE, roster_positions: 'QB' }));
  malformed(() => parseLeague({ ...LEAGUE, roster_positions: ['Q B'] }));
  malformed(() => parseLeague({ ...LEAGUE, roster_positions: null }));
});

test('league: identity checks — requested ID, season, sport, status code, team count', () => {
  malformed(() => parseLeague(LEAGUE, '999'));
  malformed(() => parseLeague({ ...LEAGUE, sport: 'nba' }));
  malformed(() => parseLeague({ ...LEAGUE, status: 'In Season' }));
  malformed(() => parseLeague({ ...LEAGUE, total_rosters: 0 }));
  malformed(() => parseLeague({ ...LEAGUE, name: 'x'.repeat(129) }));
  assert.equal(parseLeague({ ...LEAGUE, status: 'new_status' }).status, 'new_status');
  assert.equal(parseLeague({ ...LEAGUE, previous_league_id: '1000' }).previousLeagueId, '1000');
  assert.deepEqual(parseLeagues([], 2026), []);
  assert.equal(parseLeagues([LEAGUE], 2026).length, 1);
  malformed(() => parseLeagues([LEAGUE], 2025));
  malformed(() => parseLeagues([LEAGUE, LEAGUE], 2026));
  malformed(() => parseLeagues({}, 2026));
});

test('league users: is_owner means commissioner; team name kept whole or rejected, never truncated', () => {
  const unmapped: UnmappedFields = new Set();
  const [member] = parseLeagueUsers(
    [{ user_id: '1200000000000000002', display_name: 'Synthetic', is_owner: true, league_id: LEAGUE_ID, avatar: 'a', is_bot: false, settings: null, metadata: { team_name: 'Team S', allow_pn: 'on', mascot_item_type_id_leg_3: 'x' } }],
    LEAGUE_ID,
    unmapped,
  );
  assert.deepEqual(member, { userId: '1200000000000000002', username: undefined, displayName: 'Synthetic', teamName: 'Team S', isCommissioner: true });
  assert.deepEqual([...unmapped], []);
  assert.equal(parseLeagueUsers([{ user_id: '3', display_name: null }], LEAGUE_ID)[0]?.isCommissioner, false);
  assert.equal(parseLeagueUsers([{ user_id: '3', username: 'handle' }], LEAGUE_ID)[0]?.username, 'handle');
  assert.equal(parseLeagueUsers([{ user_id: '3', metadata: { team_name: 'x'.repeat(64) } }], LEAGUE_ID)[0]?.teamName, 'x'.repeat(64));
  malformed(() => parseLeagueUsers([{ user_id: '3', metadata: { team_name: 'x'.repeat(65) } }], LEAGUE_ID));
  malformed(() => parseLeagueUsers([{ user_id: '3', is_owner: 'yes' }], LEAGUE_ID));
  malformed(() => parseLeagueUsers([{ user_id: '3', league_id: '999' }], LEAGUE_ID));
  malformed(() => parseLeagueUsers([{ user_id: '3' }, { user_id: '3' }], LEAGUE_ID));
});

test('rosters: starters keep order, "0" marks an empty slot, DEF ids are team codes, points combine hundredths', () => {
  const [roster] = parseRosters(
    [
      {
        roster_id: 1,
        owner_id: '1200000000000000002',
        league_id: LEAGUE_ID,
        co_owners: ['1300000000000000003'],
        players: ['4046', 'DET', '6794', '7000'],
        starters: ['4046', '0', 'DET'],
        reserve: ['6794'],
        taxi: ['7000'],
        settings: { wins: 8, losses: 4, ties: 0, fpts: 1450, fpts_decimal: 6, fpts_against: 1300, fpts_against_decimal: 50, waiver_position: 3, waiver_budget_used: 25, total_moves: 9 },
      },
    ],
    LEAGUE_ID,
  );
  assert.deepEqual(roster, {
    rosterId: 1, ownerId: '1200000000000000002', coOwners: ['1300000000000000003'], players: ['4046', 'DET', '6794', '7000'],
    starters: ['4046', '0', 'DET'], reserve: ['6794'], taxi: ['7000'], wins: 8, losses: 4, ties: 0, pointsFor: 1450.06,
    pointsAgainst: 1300.5, waiverPosition: 3, waiverBudgetUsed: 25, totalMoves: 9,
  });
});

test('rosters: absent lists are undefined (not supplied), null keeps its meaning, [] is empty', () => {
  const [absent, nulls, empty] = parseRosters(
    [
      { roster_id: 1, owner_id: null, settings: {} },
      { roster_id: 2, owner_id: null, players: null, starters: null, reserve: null, taxi: null, co_owners: null },
      { roster_id: 3, owner_id: null, players: [], starters: [], reserve: [], taxi: [], co_owners: [] },
    ],
    LEAGUE_ID,
  );
  assert.deepEqual([absent?.players, absent?.starters, absent?.reserve, absent?.taxi, absent?.coOwners], [undefined, undefined, undefined, undefined, undefined]);
  assert.deepEqual([nulls?.players, nulls?.starters, nulls?.reserve, nulls?.taxi, nulls?.coOwners], [null, null, [], [], []]);
  assert.deepEqual([empty?.players, empty?.starters, empty?.reserve, empty?.taxi, empty?.coOwners], [[], [], [], [], []]);
  assert.equal(absent?.wins, null);
  assert.equal(absent?.pointsFor, null);
});

test('rosters: bad shapes, ranges and repeats are rejected; unlisted settings and metadata keys reported', () => {
  const unmapped: UnmappedFields = new Set();
  parseRosters([{ roster_id: 1, settings: { wins: 1, ppts: 5 }, metadata: { streak: '2W' }, keepers: null }], LEAGUE_ID, unmapped);
  assert.deepEqual([...unmapped].sort(), ['roster.keepers', 'roster.metadata.streak', 'roster.settings.ppts']);
  malformed(() => parseRosters([{ roster_id: '1' }], LEAGUE_ID));
  malformed(() => parseRosters([{ roster_id: 65 }], LEAGUE_ID));
  malformed(() => parseRosters([{ roster_id: 1 }, { roster_id: 1 }], LEAGUE_ID));
  malformed(() => parseRosters([{ roster_id: 1, players: ['ok', 'not ok!'] }], LEAGUE_ID));
  malformed(() => parseRosters([{ roster_id: 1, settings: { fpts_decimal: 5 } }], LEAGUE_ID));
  malformed(() => parseRosters([{ roster_id: 1, settings: { fpts: 10, fpts_decimal: 100 } }], LEAGUE_ID));
  malformed(() => parseRosters([{ roster_id: 1, co_owners: ['2', '2'] }], LEAGUE_ID));
  malformed(() => parseRosters([{ roster_id: 1, league_id: '999' }], LEAGUE_ID));
});

test('matchups: missing points stay null; per-player points read when present, undefined when absent or null', () => {
  const matchups = parseMatchups([
    { roster_id: 1, matchup_id: 1, points: 101.5, custom_points: null, starters: ['4046'], players: ['4046', '6794'], starters_points: [20.5], players_points: { '4046': 20.5, '6794': 3 } },
    { roster_id: 2, matchup_id: 1, points: null, starters: ['0'], players: [], starters_points: null },
    { roster_id: 3, matchup_id: null, starters: [], players: [] },
  ]);
  assert.equal(matchups[0]?.playersPoints?.get('6794'), 3);
  assert.deepEqual(matchups[0]?.startersPoints, [20.5]);
  assert.equal(matchups[1]?.points, null);
  assert.equal(matchups[1]?.startersPoints, undefined);
  assert.equal(matchups[2]?.playersPoints, undefined);
  assert.equal(matchups[2]?.matchupId, null);
  malformed(() => parseMatchups([{ roster_id: 1, points: 'a lot' }]));
  malformed(() => parseMatchups([{ roster_id: 1, points: 10_000 }]));
  malformed(() => parseMatchups([{ roster_id: 1, points: 1.234 }]));
  malformed(() => parseMatchups([{ roster_id: 1, starters: ['1', '2'], starters_points: [1] }]));
  malformed(() => parseMatchups([{ roster_id: 1, players_points: { '1': null } }]));
  malformed(() => parseMatchups([{ roster_id: 1 }, { roster_id: 1 }]));
});

test('transactions: parties, assets and timestamps kept; metadata excluded; unlisted settings reported', () => {
  const unmapped: UnmappedFields = new Set();
  const [trade] = parseTransactions(
    [
      {
        transaction_id: '1400000000000000004', type: 'trade', status: 'complete', leg: 5, created: 1760000000000,
        status_updated: 1760000100000, creator: '1200000000000000002', roster_ids: [1, 2], consenter_ids: [1, 2],
        adds: { '4046': 2, '6794': 1 }, drops: { '4046': 1, '6794': 2 },
        draft_picks: [{ season: '2027', round: 1, roster_id: 1, previous_owner_id: 1, owner_id: 2 }],
        waiver_budget: [{ sender: 1, receiver: 2, amount: 10 }], settings: null, metadata: { notes: 'synthetic' },
      },
    ],
    unmapped,
  );
  assert.equal(trade?.week, 5);
  assert.deepEqual([...(trade?.adds ?? [])], [['4046', 2], ['6794', 1]]);
  assert.deepEqual(trade?.draftPicks, [{ season: 2027, round: 1, rosterId: 1, previousOwnerId: 1, ownerId: 2 }]);
  assert.deepEqual(trade?.waiverBudget, [{ sender: 1, receiver: 2, amount: 10 }]);
  assert.equal('metadata' in (trade ?? {}), false);
  assert.equal('extra' in (trade ?? {}), false);
  const [claim] = parseTransactions(
    [{ transaction_id: '15', type: 'waiver', status: 'failed', leg: 6, roster_ids: [1], adds: { '4046': 1 }, drops: null, consenter_ids: null, settings: { waiver_bid: 44, seq: 2 } }],
    unmapped,
  );
  assert.equal(claim?.waiverBid, 44);
  assert.equal(claim?.drops.size, 0);
  assert.deepEqual(claim?.consenterIds, []);
  assert.deepEqual([...unmapped], ['transaction.settings.seq']);
  assert.deepEqual(parseTransactions([]), []);
});

test('transactions: malformed values and repeated keys are rejected', () => {
  const base = { transaction_id: '16', type: 'trade', status: 'complete', leg: 1, roster_ids: [1, 2] };
  malformed(() => parseTransactions([{ ...base, adds: { '4046': 'two' } }]));
  malformed(() => parseTransactions([{ ...base, adds: { '4046': 65 } }]));
  malformed(() => parseTransactions([{ ...base, leg: 23 }]));
  malformed(() => parseTransactions([{ ...base, type: 'Trade!' }]));
  malformed(() => parseTransactions([{ ...base, waiver_budget: [{ sender: 1, receiver: 1, amount: 5 }] }]));
  malformed(() => parseTransactions([{ ...base, draft_picks: [{ season: '2027', round: 1, roster_id: 1, owner_id: 2 }, { season: '2027', round: 1, roster_id: 1, owner_id: 3 }] }]));
  malformed(() => parseTransactions([{ ...base, roster_ids: [1, 1] }]));
  malformed(() => parseTransactions([base, base]));
  malformed(() => parseTransactions([{ ...base, settings: { waiver_bid: -1 } }]));
});

test('nfl state: season and weeks read; excluded fields dropped; a missing week is rejected', () => {
  const unmapped: UnmappedFields = new Set();
  assert.deepEqual(
    parseNflState({ season: '2026', season_type: 'regular', week: 13, leg: 13, display_week: 13, season_start_date: '2026-09-10', previous_season: '2025', league_season: '2026', league_create_season: '2026' }, unmapped),
    { season: 2026, seasonType: 'regular', week: 13, leg: 13, displayWeek: 13 },
  );
  assert.deepEqual([...unmapped], []);
  malformed(() => parseNflState({ season: '2026', season_type: 'regular' }));
  malformed(() => parseNflState({ season: '2026', season_type: 'regular', week: 30 }));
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

test('matchups: absent or null starters and players are not supplied (undefined), never an empty lineup', () => {
  const [absent, nulls] = parseMatchups([{ roster_id: 1, matchup_id: 1, points: 10 }, { roster_id: 2, matchup_id: 1, starters: null, players: null }]);
  assert.deepEqual([absent?.starters, absent?.players, nulls?.starters, nulls?.players], [undefined, undefined, undefined, undefined]);
  malformed(() => parseMatchups([{ roster_id: 1, starters_points: [1] }]));
});

test('transactions: leg and roster_ids are required (Appendix A §A10); times must fit DATETIME', () => {
  const base = { transaction_id: '17', type: 'free_agent', status: 'complete', leg: 3, roster_ids: [1] };
  assert.equal(parseTransactions([base])[0]?.week, 3);
  malformed(() => parseTransactions([{ ...base, leg: null }]));
  malformed(() => parseTransactions([{ ...base, roster_ids: null }]));
  malformed(() => parseTransactions([{ ...base, created: 9_000_000_000_000 }]));
});
