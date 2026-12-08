/** Environment settings, read and validated once at startup (see .env.example). */
import 'dotenv/config';
import { readLocalIdentitySettings } from '../middleware/local-identity.js';
import type { ServiceAccount } from 'firebase-admin/app';

/** Reads a numeric variable, or the fallback when unset; throws on a non-number. */
function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw new Error(`${name} must be a number, got "${raw}"`);
  return parsed;
}

const production = process.env.NODE_ENV === 'production';
const allowArbitrary = process.env.GRAPHQL_ALLOW_ARBITRARY === 'true';
if (production && allowArbitrary) {
  throw new Error('GRAPHQL_ALLOW_ARBITRARY must not be set in production (ADR-0017 item 9)');
}

/**
 * Throws when FIREBASE_AUTH_EMULATOR_HOST is set in production (accounts spec §4.4). With it set,
 * firebase-admin sends token checks to the Auth emulator and accepts tokens with no signature.
 *
 * @param source - The environment to check.
 */
export function refuseAuthEmulatorInProduction(source: NodeJS.ProcessEnv): void {
  if (source.NODE_ENV !== 'production') return;
  if (!source.FIREBASE_AUTH_EMULATOR_HOST) return;
  throw new Error('FIREBASE_AUTH_EMULATOR_HOST must not be set in production (accounts spec §4.4)');
}
refuseAuthEmulatorInProduction(process.env);

const evaluationOperations = process.env.EVALUATION_OPERATIONS === 'true';
if (production && evaluationOperations) {
  throw new Error('EVALUATION_OPERATIONS must not be set in production (planning spec ff-mcp-and-agent-spec §2.7)');
}

/** Validated settings; DATABASE_URL is read only when first needed. */
export const env = {
  port: num('PORT', 4000),
  production,

  /** Read lazily so jobs that never touch the database can run without it. */
  databaseUrl(): string {
    const value = process.env.DATABASE_URL;
    if (!value) throw new Error('DATABASE_URL is not set (see .env.example)');
    return value;
  },

  /** The Firebase service-account key: the JSON Firebase downloads (ADR-0015). Read lazily, like databaseUrl. */
  firebaseServiceAccount(): ServiceAccount {
    try {
      return JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT ?? '') as ServiceAccount;
    } catch {
      // the parser's own message would quote part of the key
      throw new Error('FIREBASE_SERVICE_ACCOUNT is missing or is not valid JSON');
    }
  },

  /** The only origin CORS allows (ADR-0014). */
  frontendOrigin: process.env.FRONTEND_ORIGIN ?? 'http://localhost:3000',
  rateLimitPerMinute: num('RATE_LIMIT_PER_MINUTE', 300),
  /** Local development only; see .env.example. */
  allowArbitraryOperations: allowArbitrary,
  /** Local test identity for the MCP server, Phases 3 to 5 only; null = off. Throws at startup when unsafe. */
  localIdentity: readLocalIdentitySettings(process.env),
  /** Loads the evaluation's reference reads (local only). */
  evaluationOperations,

  timezone: process.env.PIPELINE_TZ ?? 'America/New_York',
  cronSchedules: (process.env.PIPELINE_CRON ?? '0 6 * * *')
    .split(';')
    .map((entry) => entry.trim())
    .filter(Boolean),

  /** Quarterly reconciliation (ADR-0028): 07:30 on January 1, April 1, July 1 and October 1, after the 06:00 run. */
  reconcileCron: process.env.RECONCILE_CRON ?? '30 7 1 1,4,7,10 *',

  /** Sleeper live calls (owner decision D-018; planning spec ff-platform-integration-spec §4). Off unless
   * SLEEPER_LIVE_ENABLED=true, which the owner sets only after recording Sleeper's permission. */
  sleeperLiveEnabled: process.env.SLEEPER_LIVE_ENABLED === 'true',
  /** Daily platform history synchronization (planning spec ff-platform-integration-spec §5.5): 06:30, after the ingest. */
  platformHistoryCron: process.env.PLATFORM_HISTORY_CRON ?? '30 6 * * *',

  currentSeasonOverride: process.env.CURRENT_SEASON ? num('CURRENT_SEASON', 0) : undefined,
  historyStartSeason: num('HISTORY_START_SEASON', 2022),
  loadBatchSize: num('LOAD_BATCH_SIZE', 1000),
  /** A load whose staged row count is below (prior rows x this) is blocked (ETL spec §8). */
  rowCountMinRatio: num('ROW_COUNT_MIN_RATIO', 0.5),

  /** Base URL of nflverse release files; configurable so a mirror needs no redeploy (ETL spec §4.1). */
  releaseBase: process.env.RELEASE_BASE ?? 'https://github.com/nflverse/nflverse-data/releases/download',
  /** Hosts the downloader may fetch from, including every redirect hop (SSRF guard, ETL spec §4.2). */
  releaseHostAllowlist: (process.env.RELEASE_HOST_ALLOWLIST ?? 'github.com,githubusercontent.com')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean),
  /** Attempts for a request that fails on a network error, 5xx or 429 (ADR-0006). */
  fetchAttempts: num('FETCH_ATTEMPTS', 3),
  /** Wait before the second attempt, in ms; doubled before each later one. */
  fetchBackoffMs: num('FETCH_BACKOFF_MS', 2000),
  /** Abort a download whose response headers don't arrive within this many ms. */
  downloadHeaderTimeoutMs: num('DOWNLOAD_HEADER_TIMEOUT_MS', 30000),
  /** Abort a download that goes this many ms with no data (stall guard, not a whole-download deadline). */
  downloadIdleTimeoutMs: num('DOWNLOAD_IDLE_TIMEOUT_MS', 60000),
  /** Abort a download exceeding this many bytes. */
  maxDownloadBytes: num('MAX_DOWNLOAD_BYTES', 1_073_741_824),
  /** Abort a gzip stream decompressing beyond this many bytes (decompression-bomb guard). */
  maxDecompressedBytes: num('MAX_DECOMPRESSED_BYTES', 1_073_741_824),
};
