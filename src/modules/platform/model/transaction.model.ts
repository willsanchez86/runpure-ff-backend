/** Transaction writes for one league week (planning spec ff-platform-integration-spec §2.3, §5.3; Appendix A
 * §A10). Upsert only: a transaction or child row missing from a later read is kept and logged (ADR-0038).
 * A completed roster-changing transaction that is new or changed invalidates the league's rosters. */
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { logEvent } from '../../../lib/log.js';
import type { NormalizedTransaction } from '../sleeper/normalize.js';
import { resolveReference, type IdentityMappings } from '../service/identity.service.js';
import { insertRows, upsertRows } from './db.js';
import { invalidateRosters } from './sync.model.js';

interface StoredTransactionRow extends RowDataPacket {
  source_transaction_id: string;
  status: string;
  source_status_updated_at: Date | null;
}

interface StoredPartyRow extends RowDataPacket {
  source_transaction_id: string;
  roster_id: number;
  role: 'party' | 'consenter';
}

/** What a week's write did. */
export interface TransactionWriteSummary {
  transactions: number;
  invalidated: boolean;
  absent: number;
}

/** True when a transaction moves players, picks or budget between rosters. */
function changesRosters(transaction: NormalizedTransaction): boolean {
  return transaction.players.length > 0 || transaction.picks.length > 0 || transaction.budget.length > 0;
}

/** Writes one league week's validated transactions. Creators and rosters must already exist (spec §2.3). */
export async function writeTransactionWeek(
  connection: PoolConnection,
  leagueId: number,
  week: number,
  transactions: readonly NormalizedTransaction[],
  mappings: IdentityMappings,
): Promise<TransactionWriteSummary> {
  const summary: TransactionWriteSummary = { transactions: transactions.length, invalidated: false, absent: 0 };
  const [stored] = await connection.query<StoredTransactionRow[]>(
    'SELECT source_transaction_id, status, source_status_updated_at FROM fantasy_transaction WHERE league_id = ? AND week = ? FOR UPDATE',
    [leagueId, week],
  );
  const listed = new Set(transactions.map((transaction) => transaction.sourceTransactionId));
  // change detection by ID, whatever week a stored row carries, so a row is never "new" twice (review, 2026-12-01)
  const [storedListed] =
    listed.size === 0
      ? [[] as StoredTransactionRow[]]
      : await connection.query<StoredTransactionRow[]>(
          'SELECT source_transaction_id, status, source_status_updated_at FROM fantasy_transaction WHERE league_id = ? AND source_transaction_id IN (?) FOR UPDATE',
          [leagueId, [...listed]],
        );
  const storedById = new Map(storedListed.map((row) => [row.source_transaction_id, row]));
  summary.absent = stored.filter((row) => !listed.has(row.source_transaction_id)).length;
  if (summary.absent > 0) logEvent('platform.anomaly', { kind: 'absent_transaction', league: leagueId, week, count: summary.absent }, 'warn');
  if (transactions.length === 0) return summary;

  // invalidation (spec §5.3): new, or status or status time changed, and complete with roster changes
  for (const transaction of transactions) {
    const before = storedById.get(transaction.sourceTransactionId);
    const changed =
      !before ||
      before.status !== transaction.status ||
      (before.source_status_updated_at?.getTime() ?? null) !== (transaction.sourceStatusUpdatedAt?.getTime() ?? null);
    if (changed && transaction.status === 'complete' && changesRosters(transaction)) summary.invalidated = true;
  }

  await upsertRows(
    connection,
    'fantasy_transaction',
    ['league_id', 'source_transaction_id', 'type', 'status', 'week', 'source_created_at', 'source_status_updated_at', 'creator_source_user_id', 'waiver_bid'],
    ['type', 'status', 'week', 'source_created_at', 'source_status_updated_at', 'creator_source_user_id', 'waiver_bid'],
    transactions.map((transaction) => [
      leagueId, transaction.sourceTransactionId, transaction.type, transaction.status, transaction.week, transaction.sourceCreatedAt,
      transaction.sourceStatusUpdatedAt, transaction.creatorSourceUserId, transaction.waiverBid,
    ]),
  );

  const ids = [...listed];
  const [parties] = await connection.query<StoredPartyRow[]>(
    'SELECT source_transaction_id, roster_id, role FROM fantasy_transaction_roster WHERE league_id = ? AND source_transaction_id IN (?)',
    [leagueId, ids],
  );
  const storedParties = new Set(parties.map((row) => `${row.source_transaction_id}:${String(row.roster_id)}:${row.role}`));
  const newParties = transactions.flatMap((transaction) =>
    transaction.rosters
      .filter((roster) => !storedParties.has(`${transaction.sourceTransactionId}:${String(roster.rosterId)}:${roster.role}`))
      .map((roster) => [leagueId, transaction.sourceTransactionId, roster.rosterId, roster.role]),
  );
  if (newParties.length > 0) await insertRows(connection, 'fantasy_transaction_roster', ['league_id', 'source_transaction_id', 'roster_id', 'role'], newParties);

  const playerRows = transactions.flatMap((transaction) =>
    transaction.players.map((player) => {
      const reference = resolveReference(player.sourcePlayerId, mappings);
      return [leagueId, transaction.sourceTransactionId, player.action, player.sourcePlayerId, player.rosterId, reference.gsisId, reference.teamAbbr];
    }),
  );
  if (playerRows.length > 0) {
    await upsertRows(
      connection,
      'fantasy_transaction_player',
      ['league_id', 'source_transaction_id', 'action', 'source_player_id', 'roster_id', 'gsis_id', 'team_abbr'],
      ['roster_id', 'gsis_id', 'team_abbr'],
      playerRows,
    );
  }
  const pickRows = transactions.flatMap((transaction) =>
    transaction.picks.map((pick) => [leagueId, transaction.sourceTransactionId, pick.pickSeason, pick.pickRound, pick.originalRosterId, pick.previousOwnerRosterId, pick.ownerRosterId]),
  );
  if (pickRows.length > 0) {
    await upsertRows(
      connection,
      'fantasy_transaction_pick',
      ['league_id', 'source_transaction_id', 'pick_season', 'pick_round', 'original_roster_id', 'previous_owner_roster_id', 'owner_roster_id'],
      ['previous_owner_roster_id', 'owner_roster_id'],
      pickRows,
    );
  }
  const budgetRows = transactions.flatMap((transaction) =>
    transaction.budget.map((transfer) => [leagueId, transaction.sourceTransactionId, transfer.senderRosterId, transfer.receiverRosterId, transfer.amount]),
  );
  if (budgetRows.length > 0) {
    await upsertRows(
      connection,
      'fantasy_transaction_budget',
      ['league_id', 'source_transaction_id', 'sender_roster_id', 'receiver_roster_id', 'amount'],
      ['amount'],
      budgetRows,
    );
  }

  if (summary.invalidated) await invalidateRosters(connection, leagueId);
  return summary;
}
