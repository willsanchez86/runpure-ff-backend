/** Validated Sleeper records → platform-neutral rows (planning spec ff-platform-integration-spec §1.1, §2.3
 * "Absent is not empty", §3; Appendix A §A8–§A10). Pure functions: no database, no clock. A group or value
 * the response didn't supply is `undefined`, which the writers read as "keep what is stored" — never as
 * empty and never as NULL (owner, 2026-12-01). */
import type { SleeperMatchup, SleeperRoster, SleeperTransaction } from './validate.js';

/** Roster slot groups (fantasy_roster_slot.slot_group). */
export type SlotGroup = 'starter' | 'bench' | 'reserve' | 'taxi';

/** One roster or matchup slot; sourcePlayerId null = an empty slot (Sleeper's "0"). */
export interface SlotRow {
  slotIndex: number;
  sourcePlayerId: string | null;
}

/** The fantasy_team values one roster read supplies. */
export interface TeamRow {
  rosterId: number;
  ownerSourceUserId: string | null;
  wins: number | null;
  losses: number | null;
  ties: number | null;
  pointsFor: number | null;
  pointsAgainst: number | null;
  waiverPosition: number | null;
  waiverBudgetUsed: number | null;
  totalMoves: number | null;
  /** 1 when every roster list was supplied (spec §2.2). */
  listsSupplied: boolean;
}

/** One team's normalized roster: each group, and co-owners, `undefined` when not supplied (keep stored). */
export interface NormalizedRoster {
  team: TeamRow;
  coOwners: string[] | undefined;
  groups: Record<SlotGroup, SlotRow[] | undefined>;
}

/** League statuses in which a null players or starters list means "no players yet" (spec §6.3). */
const DRAFT_PHASE = new Set(['pre_draft', 'drafting']);

/** Sleeper's empty-slot marker in starters (Appendix A §A8). */
const EMPTY_SLOT = '0';

/** A documented list where null means empty only before or during the draft; otherwise not supplied. */
function draftPhaseList(list: string[] | null | undefined, inDraftPhase: boolean): string[] | undefined {
  if (list === undefined) return undefined;
  if (list === null) return inDraftPhase ? [] : undefined;
  return list;
}

/** IDs → slot rows in order, "0" → an empty slot. */
function slots(ids: readonly string[]): SlotRow[] {
  return ids.map((sourcePlayerId, slotIndex) => ({ slotIndex, sourcePlayerId: sourcePlayerId === EMPTY_SLOT ? null : sourcePlayerId }));
}

/**
 * One validated roster → rows. `storedTaxi` holds the player IDs in the team's stored taxi rows; it is used
 * only while the response's taxi list is absent, so those players stay taxi instead of becoming bench
 * (spec §2.3).
 */
export function normalizeRoster(roster: SleeperRoster, leagueStatus: string, storedTaxi: readonly string[] = []): NormalizedRoster {
  const inDraftPhase = DRAFT_PHASE.has(leagueStatus);
  const players = draftPhaseList(roster.players, inDraftPhase);
  const starters = draftPhaseList(roster.starters, inDraftPhase);
  const { reserve, taxi } = roster;
  const listsSupplied = players !== undefined && starters !== undefined && reserve !== undefined && taxi !== undefined;

  // bench = players − starters − reserve − taxi, in players order; needs every list it subtracts
  let bench: SlotRow[] | undefined;
  if (players !== undefined && starters !== undefined && reserve !== undefined) {
    const placed = new Set([...starters, ...reserve, ...(taxi ?? storedTaxi)]);
    const benchIds = [...new Set(players)].filter((playerId) => playerId !== EMPTY_SLOT && !placed.has(playerId));
    bench = slots(benchIds);
  }

  return {
    team: {
      rosterId: roster.rosterId,
      ownerSourceUserId: roster.ownerId,
      wins: roster.wins,
      losses: roster.losses,
      ties: roster.ties,
      pointsFor: roster.pointsFor,
      pointsAgainst: roster.pointsAgainst,
      waiverPosition: roster.waiverPosition,
      waiverBudgetUsed: roster.waiverBudgetUsed,
      totalMoves: roster.totalMoves,
      listsSupplied,
    },
    coOwners: roster.coOwners,
    groups: {
      starter: starters === undefined ? undefined : slots(starters),
      bench,
      reserve: reserve === undefined ? undefined : slots(reserve),
      taxi: taxi === undefined ? undefined : slots(taxi),
    },
  };
}

/** One matchup slot; sourcePoints `undefined` = not supplied (a stored value is kept). */
export interface MatchupSlotRow extends SlotRow {
  sourcePoints: number | null | undefined;
}

/** One team's normalized week. */
export interface NormalizedMatchup {
  rosterId: number;
  matchupId: number | null;
  sourcePoints: number | null;
  sourceCustomPoints: number | null;
  /** undefined: the starters list was not supplied; stored starter slots stay (spec §2.3). */
  starters: MatchupSlotRow[] | undefined;
  /** undefined: players or starters not supplied, so the bench can't be derived; stored bench slots stay. */
  bench: MatchupSlotRow[] | undefined;
}

/** One validated matchup → rows (Appendix A §A9). Per-player points come from starters_points, else
 * players_points; when neither was sent, they are `undefined` and the stored values stay. A list that
 * wasn't sent leaves its group `undefined`, never empty. */
export function normalizeMatchup(matchup: SleeperMatchup): NormalizedMatchup {
  const pointsOf = (playerId: string | null, starterIndex?: number): number | null | undefined => {
    if (starterIndex !== undefined && matchup.startersPoints !== undefined) return matchup.startersPoints[starterIndex] ?? null;
    if (matchup.playersPoints === undefined) return undefined;
    if (playerId === null) return null;
    return matchup.playersPoints.get(playerId) ?? null;
  };
  const starters =
    matchup.starters === undefined ? undefined : slots(matchup.starters).map((slot) => ({ ...slot, sourcePoints: pointsOf(slot.sourcePlayerId, slot.slotIndex) }));
  let bench: MatchupSlotRow[] | undefined;
  if (matchup.players !== undefined && matchup.starters !== undefined) {
    const starting = new Set(matchup.starters);
    const benchIds = [...new Set(matchup.players)].filter((playerId) => playerId !== EMPTY_SLOT && !starting.has(playerId));
    bench = slots(benchIds).map((slot) => ({ ...slot, sourcePoints: pointsOf(slot.sourcePlayerId) }));
  }
  return {
    rosterId: matchup.rosterId,
    matchupId: matchup.matchupId,
    sourcePoints: matchup.points,
    sourceCustomPoints: matchup.customPoints,
    starters,
    bench,
  };
}

/** A transaction's rows (fantasy_transaction and its four child tables). */
export interface NormalizedTransaction {
  sourceTransactionId: string;
  type: string;
  status: string;
  week: number | null;
  sourceCreatedAt: Date | null;
  sourceStatusUpdatedAt: Date | null;
  creatorSourceUserId: string | null;
  waiverBid: number | null;
  rosters: { rosterId: number; role: 'party' | 'consenter' }[];
  players: { action: 'add' | 'drop'; sourcePlayerId: string; rosterId: number }[];
  picks: { pickSeason: number; pickRound: number; originalRosterId: number; previousOwnerRosterId: number | null; ownerRosterId: number }[];
  budget: { senderRosterId: number; receiverRosterId: number; amount: number }[];
}

/** One validated transaction → rows (Appendix A §A10). */
export function normalizeTransaction(transaction: SleeperTransaction): NormalizedTransaction {
  const toDate = (epochMs: number | null): Date | null => (epochMs === null ? null : new Date(epochMs));
  return {
    sourceTransactionId: transaction.transactionId,
    type: transaction.type,
    status: transaction.status,
    week: transaction.week,
    sourceCreatedAt: toDate(transaction.createdMs),
    sourceStatusUpdatedAt: toDate(transaction.statusUpdatedMs),
    creatorSourceUserId: transaction.creator,
    waiverBid: transaction.waiverBid,
    rosters: [
      ...transaction.rosterIds.map((rosterId) => ({ rosterId, role: 'party' as const })),
      ...transaction.consenterIds.map((rosterId) => ({ rosterId, role: 'consenter' as const })),
    ],
    players: [
      ...[...transaction.adds].map(([sourcePlayerId, rosterId]) => ({ action: 'add' as const, sourcePlayerId, rosterId })),
      ...[...transaction.drops].map(([sourcePlayerId, rosterId]) => ({ action: 'drop' as const, sourcePlayerId, rosterId })),
    ],
    picks: transaction.draftPicks.map((pick) => ({
      pickSeason: pick.season,
      pickRound: pick.round,
      originalRosterId: pick.rosterId,
      previousOwnerRosterId: pick.previousOwnerId,
      ownerRosterId: pick.ownerId,
    })),
    budget: transaction.waiverBudget.map((transfer) => ({
      senderRosterId: transfer.sender,
      receiverRosterId: transfer.receiver,
      amount: transfer.amount,
    })),
  };
}

/** Every roster ID a transaction references (for the referenced-teams check). */
export function transactionRosterIds(transaction: NormalizedTransaction): Set<number> {
  const ids = new Set<number>();
  for (const roster of transaction.rosters) ids.add(roster.rosterId);
  for (const player of transaction.players) ids.add(player.rosterId);
  for (const pick of transaction.picks) {
    ids.add(pick.originalRosterId);
    ids.add(pick.ownerRosterId);
    if (pick.previousOwnerRosterId !== null) ids.add(pick.previousOwnerRosterId);
  }
  for (const transfer of transaction.budget) {
    ids.add(transfer.senderRosterId);
    ids.add(transfer.receiverRosterId);
  }
  return ids;
}
