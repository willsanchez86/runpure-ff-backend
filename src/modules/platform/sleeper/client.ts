/** The only code that calls Sleeper's documented read API (planning spec ff-platform-integration-spec §1, §4;
 * ADR-0033): 5 s per attempt, at most one retry after 500–1,000 ms with jitter (network errors and
 * 500/502/503/504 only), a 12 s budget, Retry-After honoured on 429, one in-process rate limit for the
 * platform, coalesced identical requests, no redirects, a body cap, and a live switch that is off until
 * the owner records Sleeper's permission (D-018). Tests inject a fixture transport and a clock. */
import { env } from '../../../config/env.js';
import { logEvent } from '../../../lib/log.js';

/** Why a Sleeper call failed (exposed to clients as PlatformErrorCode). */
export type SleeperErrorCode =
  | 'TIMEOUT'
  | 'NETWORK'
  | 'UPSTREAM_ERROR'
  | 'RATE_LIMITED'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'REJECTED'
  | 'MALFORMED_RESPONSE'
  | 'LIVE_DISABLED';

/** A failed Sleeper call, with a stable code and the HTTP status when there was one. */
export class SleeperError extends Error {
  /** Builds the error; `status` is the HTTP status, when a response arrived. */
  constructor(
    readonly code: SleeperErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'SleeperError';
  }
}

/** The part of a response the client reads. */
export interface TransportResponse {
  status: number;
  headers: { get(name: string): string | null };
  /** The body as text; rejects once more than `maxBytes` arrive. */
  text(maxBytes: number): Promise<string>;
  /** Releases a body that won't be read (a non-200 response), so its socket is freed at once. */
  discard?(): Promise<void>;
}

/** Performs one GET; the default uses fetch. */
export type Transport = (
  url: string,
  init: { signal: AbortSignal; headers: Record<string, string> },
) => Promise<TransportResponse>;

/** Which documented endpoint a call reads (logged instead of the URL, which may carry a username). */
export type SleeperResource =
  | 'user'
  | 'leagues'
  | 'league'
  | 'league_users'
  | 'rosters'
  | 'matchups'
  | 'transactions'
  | 'nfl_state'
  | 'players';

/** One request: what it reads and its path under the base URL. */
export interface SleeperRequest {
  resource: SleeperResource;
  path: string;
}

/** Client settings; the defaults are the approved policy (ADR-0033). */
export interface SleeperClientOptions {
  liveEnabled: boolean;
  transport?: Transport;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  attemptTimeoutMs?: number;
  budgetMs?: number;
  requestsPerMinute?: number;
  maxBodyBytes?: number;
  playersMaxBodyBytes?: number;
}

const BASE_URL = 'https://api.sleeper.app/v1';
/** One path segment: a username (1–32) or a Sleeper ID (1–64, Appendix A rule 6), or a season or week. */
const SEGMENT = /^[A-Za-z0-9_]{1,64}$/;
const RETRYABLE_STATUS = new Set([500, 502, 503, 504]);

/** One path segment from caller input; anything else is refused before a request is made. */
function segment(value: string | number): string {
  const text = String(value);
  if (!SEGMENT.test(text)) throw new SleeperError('REJECTED', 'invalid path segment');
  return text;
}

/** Builders for every documented endpoint the integration uses (spec §1). */
export const sleeperRequests = {
  /** GET /user/{username or user_id}. */
  user: (usernameOrId: string): SleeperRequest => ({ resource: 'user', path: `/user/${segment(usernameOrId)}` }),
  /** GET /user/{user_id}/leagues/nfl/{season}. */
  leagues: (userId: string, season: number): SleeperRequest => ({
    resource: 'leagues',
    path: `/user/${segment(userId)}/leagues/nfl/${segment(season)}`,
  }),
  /** GET /league/{league_id}. */
  league: (leagueId: string): SleeperRequest => ({ resource: 'league', path: `/league/${segment(leagueId)}` }),
  /** GET /league/{league_id}/users. */
  leagueUsers: (leagueId: string): SleeperRequest => ({
    resource: 'league_users',
    path: `/league/${segment(leagueId)}/users`,
  }),
  /** GET /league/{league_id}/rosters. */
  rosters: (leagueId: string): SleeperRequest => ({ resource: 'rosters', path: `/league/${segment(leagueId)}/rosters` }),
  /** GET /league/{league_id}/matchups/{week}. */
  matchups: (leagueId: string, week: number): SleeperRequest => ({
    resource: 'matchups',
    path: `/league/${segment(leagueId)}/matchups/${segment(week)}`,
  }),
  /** GET /league/{league_id}/transactions/{round} (round = week). */
  transactions: (leagueId: string, week: number): SleeperRequest => ({
    resource: 'transactions',
    path: `/league/${segment(leagueId)}/transactions/${segment(week)}`,
  }),
  /** GET /state/nfl. */
  nflState: (): SleeperRequest => ({ resource: 'nfl_state', path: '/state/nfl' }),
  /** GET /players/nfl (~5 MB; at most daily, only when unresolved IDs exist). */
  players: (): SleeperRequest => ({ resource: 'players', path: '/players/nfl' }),
};

/** The default transport: fetch with redirects refused and a streamed body cap (exported for its own tests). */
export const fetchTransport: Transport = async (url, init) => {
  const response = await fetch(url, { ...init, redirect: 'manual' });
  return {
    status: response.status,
    headers: response.headers,
    async discard(): Promise<void> {
      await response.body?.cancel();
    },
    async text(maxBytes: number): Promise<string> {
      const declared = Number(response.headers.get('content-length') ?? '0');
      if (declared > maxBytes) throw new SleeperError('MALFORMED_RESPONSE', 'response body over the cap');
      if (!response.body) return '';
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new SleeperError('MALFORMED_RESPONSE', 'response body over the cap');
        }
        chunks.push(value);
      }
      return Buffer.concat(chunks).toString('utf8');
    },
  };
};

/** Seconds or an HTTP date from Retry-After, as milliseconds; null when absent or unreadable. */
export function retryAfterMs(header: string | null, nowMs: number): number | null {
  if (header == null || header.trim() === '') return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? null : Math.max(0, date - nowMs);
}

/** Sleeper's read client. One instance per process holds the platform's rate-limit budget. */
export class SleeperClient {
  private readonly transport: Transport;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly attemptTimeoutMs: number;
  private readonly budgetMs: number;
  private readonly requestsPerMinute: number;
  private readonly maxBodyBytes: number;
  private readonly playersMaxBodyBytes: number;
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly sentAt: number[] = [];

  /** Builds a client; see SleeperClientOptions for the defaults. */
  constructor(private readonly options: SleeperClientOptions) {
    this.transport = options.transport ?? fetchTransport;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.random = options.random ?? Math.random;
    this.attemptTimeoutMs = options.attemptTimeoutMs ?? 5000;
    this.budgetMs = options.budgetMs ?? 12000;
    this.requestsPerMinute = options.requestsPerMinute ?? 600;
    this.maxBodyBytes = options.maxBodyBytes ?? 8 * 1024 * 1024;
    this.playersMaxBodyBytes = options.playersMaxBodyBytes ?? 16 * 1024 * 1024;
  }

  /** Reads one endpoint as parsed JSON (unvalidated); identical concurrent requests share one call. */
  get(request: SleeperRequest): Promise<unknown> {
    if (!this.options.liveEnabled) {
      logEvent('sleeper.call', { resource: request.resource, outcome: 'LIVE_DISABLED' }, 'warn');
      return Promise.reject(new SleeperError('LIVE_DISABLED', 'Sleeper live calls are disabled (SLEEPER_LIVE_ENABLED)'));
    }
    const existing = this.inFlight.get(request.path);
    if (existing) {
      logEvent('sleeper.call', { resource: request.resource, outcome: 'coalesced' });
      return existing;
    }
    const call = this.callWithPolicy(request).finally(() => {
      this.inFlight.delete(request.path);
    });
    this.inFlight.set(request.path, call);
    return call;
  }

  /** Waits for room in the per-minute budget, or fails RATE_LIMITED when the wait passes the deadline. */
  private async takeRateSlot(deadline: number): Promise<void> {
    for (;;) {
      const now = this.now();
      while (this.sentAt.length > 0 && this.sentAt[0]! <= now - 60_000) this.sentAt.shift();
      if (this.sentAt.length < this.requestsPerMinute) {
        this.sentAt.push(now);
        return;
      }
      const wait = this.sentAt[0]! + 60_000 - now;
      if (now + wait >= deadline) throw new SleeperError('RATE_LIMITED', 'local Sleeper rate budget exhausted');
      await this.sleep(wait);
    }
  }

  /** One attempt with its own timeout; resolves to the status and, on 200, the parsed body. */
  private async attempt(request: SleeperRequest, timeoutMs: number): Promise<{ status: number; body?: unknown; retryAfter: string | null }> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    // the timeout holds even if a transport ignores the abort signal
    const aborted = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => {
        reject(new Error('aborted'));
      });
    });
    aborted.catch(() => undefined);
    try {
      const response = await Promise.race([
        this.transport(`${BASE_URL}${request.path}`, {
          signal: controller.signal,
          headers: { accept: 'application/json', 'user-agent': 'runpure-ff' },
        }),
        aborted,
      ]);
      if (response.status !== 200) {
        // a non-200 body is never read: release it so the socket is freed (security review, 2026-12-01)
        await response.discard?.().catch(() => undefined);
        return { status: response.status, retryAfter: response.headers.get('retry-after') };
      }
      const cap = request.resource === 'players' ? this.playersMaxBodyBytes : this.maxBodyBytes;
      const text = await Promise.race([response.text(cap), aborted]);
      try {
        return { status: 200, body: JSON.parse(text) as unknown, retryAfter: null };
      } catch {
        throw new SleeperError('MALFORMED_RESPONSE', 'response is not JSON', 200);
      }
    } catch (error) {
      if (error instanceof SleeperError) throw error;
      if (controller.signal.aborted) throw new SleeperError('TIMEOUT', `no complete response within ${String(timeoutMs)} ms`);
      throw new SleeperError('NETWORK', 'network failure');
    } finally {
      clearTimeout(timer);
    }
  }

  /** Runs the request under the approved policy and logs the outcome. */
  private async callWithPolicy(request: SleeperRequest): Promise<unknown> {
    const started = this.now();
    const deadline = started + this.budgetMs;
    let attemptNumber = 0;
    let retried = false;
    const finish = (outcome: string, status: number | null, level: 'info' | 'warn' = 'info'): void => {
      logEvent(
        'sleeper.call',
        { resource: request.resource, outcome, status, attempts: attemptNumber, retried, ms: this.now() - started },
        level,
      );
    };
    for (;;) {
      attemptNumber += 1;
      const canRetry = attemptNumber === 1;
      try {
        await this.takeRateSlot(deadline);
        const remaining = deadline - this.now();
        if (remaining <= 0) throw new SleeperError('TIMEOUT', 'request budget spent');
        const result = await this.attempt(request, Math.min(this.attemptTimeoutMs, remaining));
        if (result.status === 200) {
          finish('ok', 200);
          return result.body;
        }
        if (result.status === 429) {
          const wait = retryAfterMs(result.retryAfter, this.now()) ?? 1000;
          if (canRetry && this.now() + wait < deadline) {
            retried = true;
            await this.sleep(wait);
            continue;
          }
          throw new SleeperError('RATE_LIMITED', 'Sleeper returned 429', 429);
        }
        if (RETRYABLE_STATUS.has(result.status)) {
          const delay = 500 + Math.floor(this.random() * 500);
          if (canRetry && this.now() + delay < deadline) {
            retried = true;
            await this.sleep(delay);
            continue;
          }
          throw new SleeperError('UPSTREAM_ERROR', `Sleeper returned ${String(result.status)}`, result.status);
        }
        if (result.status >= 500) throw new SleeperError('UPSTREAM_ERROR', `Sleeper returned ${String(result.status)}`, result.status);
        if (result.status === 404) throw new SleeperError('NOT_FOUND', 'Sleeper returned 404', 404);
        // 401 and 403: the platform refused access (spec §4, §6.2)
        if (result.status === 401 || result.status === 403) throw new SleeperError('FORBIDDEN', `Sleeper returned ${String(result.status)}`, result.status);
        throw new SleeperError('REJECTED', `Sleeper returned ${String(result.status)}`, result.status);
      } catch (error) {
        const failure = error instanceof SleeperError ? error : new SleeperError('NETWORK', 'unexpected failure');
        const transient = failure.code === 'NETWORK' || (failure.code === 'TIMEOUT' && failure.status === undefined);
        const delay = 500 + Math.floor(this.random() * 500);
        if (transient && canRetry && this.now() + delay < deadline) {
          retried = true;
          await this.sleep(delay);
          continue;
        }
        finish(failure.code, failure.status ?? null, 'warn');
        throw failure;
      }
    }
  }
}

let shared: SleeperClient | undefined;

/** The process-wide client, holding the one Sleeper rate budget (guardrail row 8; ADR-0033). */
export function sleeperClient(): SleeperClient {
  shared ??= new SleeperClient({ liveEnabled: env.sleeperLiveEnabled });
  return shared;
}
