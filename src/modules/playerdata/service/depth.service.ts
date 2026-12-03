/** Depth-chart changes from dated snapshots (planning spec ff-mcp-and-agent-spec §2.5; owner, 2026-12-02). A player
 * is absent only from a snapshot that includes his team; a day with no snapshot proves nothing. */
import type { Pool } from 'mysql2/promise';
import { findExistingTeams, findPlayerIdentities } from '../model/identity.model.js';
import {
  countUnmatchedRows,
  findDepthLabels,
  findDepthTeams,
  findSlotRuns,
  findTeamSnapshots,
  type SlotRunRow,
} from '../model/depth.model.js';
import { easternToday, requireSince, splitPlayerIds } from './input.js';

/** One place on a depth chart; rank 1 is the starter. */
export interface DepthSlot {
  team: string;
  formation: string;
  position: string;
  slot: number;
  rank: number;
}

/** A change, seen between two snapshots. */
export interface DepthChange {
  observedAt: Date;
  previousObservedAt: Date;
  before: DepthSlot[];
  after: DepthSlot[];
}

/** One player's history. */
export interface PlayerDepthHistory {
  playerId: string;
  name: string;
  /** His slots at the first snapshot used; null when none is held for his team. */
  baseline: { observedAt: Date; slots: DepthSlot[] } | null;
  changes: DepthChange[];
  coverage: { firstSnapshot: Date | null; lastSnapshot: Date | null; startsAfterSince: boolean; unmatchedRows: number };
}

/** Every requested ID is in exactly one of the three lists. */
export interface DepthHistoryResult {
  players: PlayerDepthHistory[];
  notCovered: string[];
  unknownIds: string[];
}

/** Names for formations and positions. */
type Labels = Awaited<ReturnType<typeof findDepthLabels>>;

/** What a player held on one team from a snapshot on, until the next stretch; '' = not on that chart. */
interface Stretch {
  from: Date;
  slots: string;
}

/** A team's snapshot times in order, from its baseline. */
type Snapshots = Map<string, Date[]>;

/** A stored slot list as contract slots. */
function parseSlots(team: string, slots: string, labels: Labels): DepthSlot[] {
  if (slots === '') return [];
  return slots.split(';').map((text) => {
    const [formationId, positionId, slot, rank] = text.split('|');
    return {
      team,
      formation: labels.formations.get(Number(formationId)) ?? '',
      position: positionId ? (labels.positions.get(Number(positionId)) ?? '') : '',
      slot: Number(slot),
      rank: Number(rank),
    };
  });
}

/** One player's stretches on one team, with the absences between his runs filled in. */
function stretchesOn(times: readonly Date[], runs: readonly SlotRunRow[]): Stretch[] {
  const stretches: Stretch[] = [];
  let next = 0; // the first snapshot not yet accounted for
  for (const run of runs) {
    const first = times.findIndex((time) => time >= run.first_at && time <= run.last_at);
    if (first === -1) continue; // the run ended before the baseline
    if (first > next) stretches.push({ from: times[next]!, slots: '' });
    stretches.push({ from: times[first]!, slots: run.slots });
    next = times.findIndex((time) => time > run.last_at);
    if (next === -1) return stretches;
  }
  stretches.push({ from: times[next]!, slots: '' });
  return stretches;
}

/** The slots in force at a moment. */
function slotsAt(stretches: readonly Stretch[], moment: Date): string {
  return stretches.filter((stretch) => stretch.from <= moment).at(-1)?.slots ?? '';
}

/** A player's baseline and changes over every team he appears for. */
function changesOf(teams: readonly string[], runs: readonly SlotRunRow[], snapshots: Snapshots, labels: Labels): Pick<PlayerDepthHistory, 'baseline' | 'changes'> {
  const perTeam = teams
    .map((team) => ({ team, times: snapshots.get(team) ?? [] }))
    .filter(({ times }) => times.length > 0)
    .map(({ team, times }) => ({ team, times, stretches: stretchesOn(times, runs.filter((run) => run.team === team)) }));
  if (perTeam.length === 0) return { baseline: null, changes: [] };

  const stateAt = (moment: Date): DepthSlot[] => perTeam.flatMap(({ team, stretches }) => parseSlots(team, slotsAt(stretches, moment), labels));
  const start = new Date(Math.min(...perTeam.map(({ times }) => times[0]!.getTime())));
  const moments = [...new Set(perTeam.flatMap(({ stretches }) => stretches.map((stretch) => stretch.from.getTime())))].sort((first, second) => first - second);
  const changes: DepthChange[] = [];
  let before = stateAt(start);
  const baseline = { observedAt: start, slots: before };
  for (const moment of moments) {
    const observedAt = new Date(moment);
    const after = stateAt(observedAt);
    if (observedAt <= start || JSON.stringify(after) === JSON.stringify(before)) continue;
    const earlier = perTeam.flatMap(({ times }) => times).filter((time) => time < observedAt);
    changes.push({ observedAt, previousObservedAt: new Date(Math.max(...earlier.map((time) => time.getTime()))), before, after });
    before = after;
  }
  return { baseline, changes };
}

/** Depth-chart changes since a date (from its first moment, UTC). `now` is injectable for tests. */
export async function depthChartHistory(pool: Pool, playerIds: readonly string[], since: string, now: Date = new Date()): Promise<DepthHistoryResult> {
  requireSince(since, easternToday(now));
  const { gsisIds, teamAbbrs } = splitPlayerIds(playerIds);
  const [identities, existingTeams] = await Promise.all([findPlayerIdentities(pool, gsisIds), findExistingTeams(pool, teamAbbrs)]);
  const found = identities.map((row) => row.gsis_id);
  const unknownIds = [...gsisIds.filter((id) => !found.includes(id)), ...teamAbbrs.filter((team) => !existingTeams.includes(team)).map((team) => `DEF-${team}`)];
  const notCovered = existingTeams.map((team) => `DEF-${team}`);
  if (found.length === 0) return { players: [], notCovered, unknownIds };

  const pairs = await findDepthTeams(pool, found, since);
  // a player on no chart is judged by his current team's snapshots
  const teamsOf = new Map(identities.map((identity) => {
    const teams = pairs.filter((pair) => pair.gsisId === identity.gsis_id).map((pair) => pair.team).sort();
    return [identity.gsis_id, teams.length > 0 || identity.latest_team === null ? teams : [identity.latest_team]];
  }));
  const allTeams = [...new Set([...teamsOf.values()].flat())];
  const snapshots: Snapshots = new Map();
  for (const row of await findTeamSnapshots(pool, allTeams, since)) {
    snapshots.set(row.team, [...(snapshots.get(row.team) ?? []), row.observed_at]);
  }
  const starts = [...snapshots.values()].map((times) => times[0]!.getTime());
  if (starts.length === 0) {
    const coverage = { firstSnapshot: null, lastSnapshot: null, startsAfterSince: true, unmatchedRows: 0 };
    return { players: identities.map((row) => ({ playerId: row.gsis_id, name: row.display_name ?? row.gsis_id, baseline: null, changes: [], coverage })), notCovered, unknownIds };
  }
  const from = new Date(Math.min(...starts));
  const [runs, unmatched, labels] = await Promise.all([findSlotRuns(pool, found, allTeams, from), countUnmatchedRows(pool, allTeams, from), findDepthLabels(pool)]);

  const players = identities.map((identity) => {
    const teams = teamsOf.get(identity.gsis_id) ?? [];
    const times = teams.flatMap((team) => snapshots.get(team) ?? []).map((time) => time.getTime());
    const firstSnapshot = times.length > 0 ? new Date(Math.min(...times)) : null;
    return {
      playerId: identity.gsis_id,
      name: identity.display_name ?? identity.gsis_id,
      ...changesOf(teams, runs.filter((run) => run.gsis_id === identity.gsis_id), snapshots, labels),
      coverage: {
        firstSnapshot,
        lastSnapshot: times.length > 0 ? new Date(Math.max(...times)) : null,
        startsAfterSince: firstSnapshot === null || firstSnapshot > new Date(`${since}T00:00:00Z`),
        unmatchedRows: teams.reduce((sum, team) => sum + (unmatched.get(team) ?? 0), 0),
      },
    };
  });
  return { players, notCovered, unknownIds };
}
