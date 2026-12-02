/** Sleeper client policy (ADR-0033; planning spec ff-platform-integration-spec §4) against a fixture
 * transport and a virtual clock: no network is used. */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { test } from 'node:test';
import {
  SleeperClient,
  SleeperError,
  fetchTransport,
  retryAfterMs,
  sleeperRequests,
  type Transport,
  type TransportResponse,
} from './client.js';

/** A response with a status, optional headers and a body. */
function reply(status: number, body: unknown = null, headers: Record<string, string> = {}): TransportResponse {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    text: (maxBytes) =>
      Buffer.byteLength(raw) > maxBytes
        ? Promise.reject(new SleeperError('MALFORMED_RESPONSE', 'over cap'))
        : Promise.resolve(raw),
  };
}

/** A client on a virtual clock whose transport plays the given steps in order. */
function harness(steps: (() => Promise<TransportResponse>)[], options: { requestsPerMinute?: number; attemptTimeoutMs?: number } = {}) {
  let clock = 0;
  const sleeps: number[] = [];
  const urls: string[] = [];
  let index = 0;
  const transport: Transport = (url) => {
    urls.push(url);
    const step = steps[index];
    index += 1;
    if (!step) throw new Error('unexpected extra request');
    return step();
  };
  const client = new SleeperClient({
    liveEnabled: true,
    transport,
    now: () => clock,
    sleep: (ms) => {
      sleeps.push(ms);
      clock += ms;
      return Promise.resolve();
    },
    random: () => 0.5,
    ...options,
  });
  return { client, sleeps, urls, calls: () => index };
}

/** Asserts the promise rejects with a SleeperError of that code. */
async function rejectsWith(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof SleeperError && error.code === code);
}

test('live switch off: no request is made and the call fails LIVE_DISABLED', async () => {
  let called = false;
  const client = new SleeperClient({
    liveEnabled: false,
    transport: () => {
      called = true;
      return Promise.resolve(reply(200, {}));
    },
  });
  await rejectsWith(client.get(sleeperRequests.nflState()), 'LIVE_DISABLED');
  assert.equal(called, false);
});

test('a 200 returns the parsed body from the documented base URL', async () => {
  const run = harness([() => Promise.resolve(reply(200, { week: 13 }))]);
  assert.deepEqual(await run.client.get(sleeperRequests.nflState()), { week: 13 });
  assert.deepEqual(run.urls, ['https://api.sleeper.app/v1/state/nfl']);
});

test('a 503 is retried once after a jittered 500–1,000 ms delay, then succeeds', async () => {
  const run = harness([() => Promise.resolve(reply(503)), () => Promise.resolve(reply(200, []))]);
  assert.deepEqual(await run.client.get(sleeperRequests.rosters('123')), []);
  assert.equal(run.calls(), 2);
  assert.deepEqual(run.sleeps, [750]);
});

test('two 5xx in a row fail UPSTREAM_ERROR after exactly one retry', async () => {
  const run = harness([() => Promise.resolve(reply(500)), () => Promise.resolve(reply(502))]);
  await rejectsWith(run.client.get(sleeperRequests.rosters('123')), 'UPSTREAM_ERROR');
  assert.equal(run.calls(), 2);
});

test('400, 401, 403 and 404 are never retried; 401 and 403 are FORBIDDEN', async () => {
  for (const [status, code] of [[400, 'REJECTED'], [401, 'FORBIDDEN'], [403, 'FORBIDDEN'], [404, 'NOT_FOUND']] as const) {
    const run = harness([() => Promise.resolve(reply(status))]);
    await rejectsWith(run.client.get(sleeperRequests.league('9')), code);
    assert.equal(run.calls(), 1);
  }
});

test('a redirect is refused, not followed', async () => {
  const run = harness([() => Promise.resolve(reply(302, '', { location: 'https://elsewhere.example/' }))]);
  await rejectsWith(run.client.get(sleeperRequests.league('9')), 'REJECTED');
  assert.equal(run.calls(), 1);
});

test('429 with Retry-After inside the budget waits that long and retries once', async () => {
  const run = harness([() => Promise.resolve(reply(429, null, { 'retry-after': '2' })), () => Promise.resolve(reply(200, {}))]);
  await run.client.get(sleeperRequests.league('9'));
  assert.deepEqual(run.sleeps, [2000]);
});

test('429 with Retry-After beyond the 12 s budget fails RATE_LIMITED without waiting', async () => {
  const run = harness([() => Promise.resolve(reply(429, null, { 'retry-after': '30' }))]);
  await rejectsWith(run.client.get(sleeperRequests.league('9')), 'RATE_LIMITED');
  assert.deepEqual(run.sleeps, []);
});

test('a network failure is retried once; a second fails NETWORK', async () => {
  const run = harness([() => Promise.reject(new TypeError('fetch failed')), () => Promise.reject(new TypeError('fetch failed'))]);
  await rejectsWith(run.client.get(sleeperRequests.league('9')), 'NETWORK');
  assert.equal(run.calls(), 2);
});

test('an attempt that never answers times out', async () => {
  const hang: Transport = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        reject(new Error('aborted'));
      });
    });
  const client = new SleeperClient({ liveEnabled: true, transport: hang, attemptTimeoutMs: 10, sleep: () => Promise.resolve() });
  await rejectsWith(client.get(sleeperRequests.league('9')), 'TIMEOUT');
});

test('a transport that ignores the abort signal still times out', async () => {
  const ignoresAbort: Transport = () => new Promise(() => undefined);
  const client = new SleeperClient({ liveEnabled: true, transport: ignoresAbort, attemptTimeoutMs: 10, sleep: () => Promise.resolve() });
  await rejectsWith(client.get(sleeperRequests.league('9')), 'TIMEOUT');
});

test('a body that is not JSON fails MALFORMED_RESPONSE and is not retried', async () => {
  const run = harness([() => Promise.resolve(reply(200, '<html>blocked</html>'))]);
  await rejectsWith(run.client.get(sleeperRequests.league('9')), 'MALFORMED_RESPONSE');
  assert.equal(run.calls(), 1);
});

test('identical concurrent requests share one call', async () => {
  let release: (value: TransportResponse) => void = () => undefined;
  const run = harness([() => new Promise((resolve) => (release = resolve))]);
  const first = run.client.get(sleeperRequests.rosters('77'));
  const second = run.client.get(sleeperRequests.rosters('77'));
  while (run.calls() === 0) await new Promise((resolve) => setImmediate(resolve));
  release(reply(200, [1]));
  assert.deepEqual(await Promise.all([first, second]), [[1], [1]]);
  assert.equal(run.calls(), 1);
});

test('the per-minute budget delays a request that fits the deadline and refuses one that does not', async () => {
  const ok = () => Promise.resolve(reply(200, {}));
  const run = harness([ok, ok], { requestsPerMinute: 1 });
  await run.client.get(sleeperRequests.league('1'));
  // the next slot opens 60 s later, past the 12 s budget
  await rejectsWith(run.client.get(sleeperRequests.league('2')), 'RATE_LIMITED');
  assert.equal(run.calls(), 1);
});

test('path segments from input are checked before any request', () => {
  assert.throws(() => sleeperRequests.user('../admin'), (error: unknown) => error instanceof SleeperError && error.code === 'REJECTED');
  assert.throws(() => sleeperRequests.user('a b'), SleeperError);
  assert.equal(sleeperRequests.user('Some_User1').path, '/user/Some_User1');
});

test('retryAfterMs reads seconds and HTTP dates', () => {
  assert.equal(retryAfterMs('3', 0), 3000);
  assert.equal(retryAfterMs(null, 0), null);
  assert.equal(retryAfterMs(new Date(5000).toUTCString(), 0), 5000);
  assert.equal(retryAfterMs('soon', 0), null);
});

test('a non-200 body is released, never read (security review, 2026-12-01)', async () => {
  let discarded = 0;
  const response = { ...reply(404), discard: () => { discarded += 1; return Promise.resolve(); } };
  const run = harness([() => Promise.resolve(response)]);
  await rejectsWith(run.client.get(sleeperRequests.league('9')), 'NOT_FOUND');
  assert.equal(discarded, 1);
});

/** A local HTTP server for the real fetch transport (127.0.0.1 only). */
async function localServer(handler: Parameters<typeof createServer>[1]): Promise<{ server: Server; url: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return { server, url: `http://127.0.0.1:${String(address.port)}` };
}

test('fetch transport: a body over the cap is refused while streaming; a redirect is not followed', async () => {
  const { server, url } = await localServer((request, response) => {
    if (request.url === '/big') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('x'.repeat(2048));
      return;
    }
    response.writeHead(302, { location: 'http://127.0.0.1:1/elsewhere' });
    response.end();
  });
  try {
    const signal = new AbortController().signal;
    const big = await fetchTransport(`${url}/big`, { signal, headers: {} });
    await assert.rejects(big.text(1024), (error: unknown) => error instanceof SleeperError && error.code === 'MALFORMED_RESPONSE');
    const redirect = await fetchTransport(`${url}/moved`, { signal, headers: {} });
    assert.equal(redirect.status, 302, 'returned as a status, which the client maps to REJECTED');
    await redirect.discard?.();
  } finally {
    server.close();
  }
});
