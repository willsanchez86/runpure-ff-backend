/** Argument checks shared by the targeted reads (planning spec ff-mcp-and-agent-spec §2). */

/** A refused argument; the GraphQL layer reports it as BAD_INPUT. */
export class BadInputError extends Error {}

/** Positions the targeted reads accept; DEF is a team defense. */
export type PlayerPosition = 'QB' | 'RB' | 'WR' | 'TE' | 'K' | 'DEF';

/** Most player IDs one read accepts. */
export const MAX_PLAYER_IDS = 50;

/** Printable ASCII, 1–16 characters (the watch list's rule). */
const PLAYER_ID = /^[\x20-\x7e]{1,16}$/;

/** A team defense's public ID. */
const TEAM_DEFENSE_ID = /^DEF-([A-Z]{2,3})$/;

/** Public IDs split by kind; order kept, each once. */
export interface SplitIds {
  gsisIds: string[];
  /** Team codes of the DEF-<team> IDs. */
  teamAbbrs: string[];
}

/** Checks the IDs' count and form, and splits players from team defenses. */
export function splitPlayerIds(playerIds: readonly string[]): SplitIds {
  if (playerIds.length === 0 || playerIds.length > MAX_PLAYER_IDS) {
    throw new BadInputError(`playerIds needs 1 to ${String(MAX_PLAYER_IDS)} IDs`);
  }
  if (playerIds.some((playerId) => !PLAYER_ID.test(playerId))) {
    throw new BadInputError('a player ID is 1 to 16 plain characters');
  }
  const split: SplitIds = { gsisIds: [], teamAbbrs: [] };
  for (const playerId of new Set(playerIds)) {
    const teamAbbr = TEAM_DEFENSE_ID.exec(playerId)?.[1];
    if (teamAbbr) split.teamAbbrs.push(teamAbbr);
    else split.gsisIds.push(playerId);
  }
  return split;
}

/** Checks a whole number against its bounds. */
export function requireRange(name: string, value: number, least: number, most: number): number {
  if (!Number.isInteger(value) || value < least || value > most) {
    throw new BadInputError(`${name} must be from ${String(least)} to ${String(most)}`);
  }
  return value;
}

/** Today's date in the NFL's calendar (Eastern), as YYYY-MM-DD. */
export function easternToday(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** Most days back a history may start. */
const MAX_HISTORY_DAYS = 365;

/** Checks a history's start date: a real date, at most 365 days ago and not in the future. */
export function requireSince(since: string, today: string): string {
  const parsed = new Date(`${since}T00:00:00Z`);
  const isDate = /^\d{4}-\d{2}-\d{2}$/.test(since) && !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === since;
  if (!isDate) throw new BadInputError('since must be a date, YYYY-MM-DD');
  const ageInDays = (Date.parse(`${today}T00:00:00Z`) - parsed.getTime()) / 86_400_000;
  if (ageInDays < 0) throw new BadInputError('since must not be in the future');
  if (ageInDays > MAX_HISTORY_DAYS) throw new BadInputError(`since must be at most ${String(MAX_HISTORY_DAYS)} days ago`);
  return since;
}
