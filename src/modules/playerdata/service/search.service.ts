/** Player search rules (planning spec ff-mcp-and-agent-spec §2.2). */
import type { Pool } from 'mysql2/promise';
import { findCurrentInjuries } from '../../nfl/model/nfl.model.js';
import { toContractDefense, toContractPlayer, type ContractPlayer } from '../../nfl/service/nfl.service.js';
import { currentSeason } from '../../pipeline/service/season.js';
import { searchDefenses, searchSeasonPlayers, type SearchFilter } from '../model/search.model.js';
import { BadInputError, requireRange, type PlayerPosition } from './input.js';

/** What the caller asked for. */
export interface SearchArgs {
  name?: string | null;
  team?: string | null;
  position?: PlayerPosition | null;
  limit: number;
}

/** The matches, best first. */
export interface SearchResult {
  items: ContractPlayer[];
  /** True when more matched than were returned. */
  truncated: boolean;
}

/** Escapes LIKE's own characters, so a name is matched as plain text ("!" is the escape character). */
function likePattern(text: string): string {
  return `%${text.replace(/[!%_]/g, '!$&')}%`;
}

/** Ignores case and accents, as the database's comparison does. */
function fold(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/** Checks the arguments. */
function toFilter(args: SearchArgs): SearchFilter {
  const name = args.name?.trim() ?? '';
  if (args.name != null && (name.length < 2 || name.length > 64)) throw new BadInputError('name must have 2 to 64 characters');
  const team = args.team?.trim().toUpperCase() ?? null;
  if (team !== null && !/^[A-Z]{2,3}$/.test(team)) throw new BadInputError('team must be a team code, such as KC');
  if (!name && team === null && args.position == null) throw new BadInputError('give a name, a team or a position');
  return { namePattern: name ? likePattern(name) : null, exactName: name || null, team, position: args.position ?? null };
}

/** Finds players and team defenses in the current season's list. */
export async function searchPlayers(pool: Pool, args: SearchArgs): Promise<SearchResult> {
  const limit = requireRange('limit', args.limit, 1, 50);
  const filter = toFilter(args);
  const [playerRows, defenseRows, injuries] = await Promise.all([
    searchSeasonPlayers(pool, currentSeason(), filter, limit + 1),
    searchDefenses(pool, filter, limit + 1),
    findCurrentInjuries(pool),
  ]);
  const injuryOf = new Map(injuries.map((row) => [row.gsis_id, row]));
  const items = [
    ...playerRows.map((row) => toContractPlayer(row, injuryOf.get(row.gsis_id))).filter((player) => player !== null),
    ...defenseRows.map((row) => toContractDefense(row.team_abbr, row.team_name)),
  ];
  const wanted = filter.exactName === null ? null : fold(filter.exactName);
  const isExact = (player: ContractPlayer): number => (wanted !== null && fold(player.name) === wanted ? 0 : 1);
  items.sort((first, second) => isExact(first) - isExact(second) || compareText(fold(first.name), fold(second.name)) || compareText(first.id, second.id));
  return { items: items.slice(0, limit), truncated: items.length > limit };
}

/** Plain text order. */
function compareText(first: string, second: string): number {
  if (first === second) return 0;
  return first < second ? -1 : 1;
}
