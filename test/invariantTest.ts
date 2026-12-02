#!/usr/bin/env node

import assert from 'node:assert/strict';
import fc from 'fast-check';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { clearMetadata, getMetadata, isReadOnly, login, request, requestedToolNames } from '../src/api.js';
import { SERVER_INFO } from '../src/constants.js';
import { activityItemLine, activityLine, activityMemberLine, attachmentLine, commentLine, listing, projectLine, sprintLine, wikiLine, workLine } from '../src/format.js';
import { assertWritable, currentSprintId, findSprintId, isNumericId, resolveItem, resolveMemberId, resolveProjectId, resolveSprintId } from '../src/taiga.js';
import { allTools, enabledTools, registerAllTools } from '../src/tools/index.js';
import type { ActivityKind, ActivityPlace, CallToolResult, JsonValue, TaigaMilestone, TaigaUser } from '../src/types.js';

const BASE = 'https://taiga.test/api/v1';
const ME = 7;
const HOUR = 3_600_000;

interface Reply {
  status: number;
  body?: JsonValue;
  headers?: Record<string, string>;
}

interface Seen {
  method: string;
  url: URL;
  headers: Headers;
  body: { [key: string]: JsonValue } | null;
}

type Handler = (seen: Seen) => Promise<Reply> | Reply;

const net = {
  seen: [] as Seen[],
  issued: 0,
  handler: ((): Reply => ({ status: 404 })) as Handler,
};

const realFetch = globalThis.fetch;
const realNow = Date.now;
const realSetTimeout = globalThis.setTimeout;
const realEnv = { ...process.env };

globalThis.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const raw = init?.body;

  const seen: Seen = {
    method: init?.method ?? 'GET',
    url,
    headers: new Headers(init?.headers),
    body: raw instanceof FormData ? null : (raw ? JSON.parse(String(raw)) : null),
  };

  net.seen.push(seen);

  if (net.seen.length > 400) throw new Error('runaway: more than 400 requests in one check');
  const reply = await net.handler(seen);

  return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
    status: reply.status,
    headers: reply.headers,
  });
};

const isAuth = (seen: Seen): boolean => seen.method === 'POST' && seen.url.pathname.endsWith('/auth');

const issueToken = (): Reply => {
  net.issued += 1;

  return { status: 200, body: { auth_token: `tok-${net.issued}`, id: ME } };
};

const accepting: Handler = (seen) => (isAuth(seen) ? issueToken() : { status: 200, body: {} });

function setEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function defaultEnv(): void {
  setEnv('TAIGA_API_URL', BASE);
  setEnv('TAIGA_USERNAME', 'user');
  setEnv('TAIGA_PASSWORD', 'pass');
  setEnv('TAIGA_READONLY', undefined);
  setEnv('TAIGA_TOOLS', undefined);
}

async function reset(handler: Handler = accepting): Promise<void> {
  Date.now = realNow;
  Object.defineProperty(globalThis, 'setTimeout', { value: realSetTimeout, configurable: true, writable: true });
  defaultEnv();
  net.seen = [];
  net.issued = 0;
  net.handler = () => ({ status: 401 });
  await login('x', 'y').catch(() => undefined);
  clearMetadata();
  net.seen = [];
  net.issued = 0;
  net.handler = handler;
}

const dataRequests = (): Seen[] => net.seen.filter((seen) => !isAuth(seen));

const logins = (): number => net.seen.filter(isAuth).length;

const flush = async (): Promise<void> => {
  await new Promise<void>((resolve) => { setImmediate(resolve); });
};

async function failure<T>(work: Promise<T>): Promise<Error> {
  try {
    await work;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }

  throw new Error('expected a rejection, got a result');
}

interface Entry {
  id: string;
  title: string;
  run: () => Promise<void>;
}

const entries: Entry[] = [];

const holds = (id: string, title: string, run: () => Promise<void>): void => {
  entries.push({ id, title, run });
};

const SEED = Number(process.env.INVARIANT_SEED ?? 20_261_202);
const RUNS = Number(process.env.INVARIANT_RUNS ?? 100);

const params = (runs: number = RUNS) => ({ seed: SEED, numRuns: runs });

const text = (result: CallToolResult): string => result.content
  .map((part) => (part.type === 'text' ? part.text : ''))
  .join('\n');

async function withClient<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const server = new McpServer(SERVER_INFO, { capabilities: { tools: {} } });
  registerAllTools(server);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'invariant-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
  await server.connect(serverSide);
  await client.connect(clientSide);

  try {
    return await work(client);
  } finally {
    await client.close();
    await server.close();
  }
}

const advance = (clock: { now: number }): void => {
  Date.now = () => clock.now;
};

const quickSleeps = (delays: number[]): void => {
  Object.defineProperty(globalThis, 'setTimeout', {
    value: (callback: () => void, delay: number): number => {
      delays.push(delay);
      queueMicrotask(callback);

      return 0;
    },
    configurable: true,
    writable: true,
  });
};

const pick = <T>(...values: [T, ...T[]]): fc.Arbitrary<T> => fc.constantFrom(...values);

const padded = (inner: fc.Arbitrary<string>): fc.Arbitrary<string> => fc.tuple(
  fc.constantFrom('', ' ', '\t', '\n'),
  inner,
  fc.constantFrom('', ' ', '\t', '\n'),
).map(([left, middle, right]) => `${left}${middle}${right}`);

const digits = fc.stringMatching(/^[0-9]{1,9}$/);

const casing = (word: string): fc.Arbitrary<string> => fc.array(fc.boolean(), { minLength: word.length, maxLength: word.length })
  .map((flags) => [...word].map((letter, index) => (flags[index] ? letter.toUpperCase() : letter)).join(''));

holds('PATH-1', 'request() keeps every URL under the API base and round-trips query params without injection (src/api.ts buildApiUrl)', async () => {
  const bases = pick(BASE, `${BASE}/`, `${BASE}?a=b#frag`, 'https://taiga.test/', 'http://127.0.0.1:8000/api/v1');
  const value = fc.oneof(fc.string(), fc.integer(), fc.boolean(), fc.constant(null), fc.constant(undefined));

  await fc.assert(
    fc.asyncProperty(bases, fc.dictionary(fc.string({ minLength: 1 }), value), pick('/projects', 'projects', '///projects'), async (base, query, path) => {
      await reset();
      setEnv('TAIGA_API_URL', base);
      await request('GET', path, { params: query });
      const [seen] = dataRequests();
      const root = new URL(base);
      const prefix = root.pathname.endsWith('/') ? root.pathname : `${root.pathname}/`;
      assert.equal(seen.url.origin, root.origin);
      assert.equal(seen.url.pathname, `${prefix}projects`);
      assert.equal(seen.url.hash, '');
      const expected = Object.entries(query).filter(([, entry]) => entry !== null && entry !== undefined);
      assert.equal([...seen.url.searchParams].length, expected.length, 'query gained or lost a pair');

      for (const [key, entry] of expected) assert.equal(seen.url.searchParams.get(key), String(entry));
    }),
    params(),
  );
});

const PATH_PREFIXES = ['', '/', '//evil.test/', 'http://evil.test/', 'http://evil.test/api/v1/', 'https://taiga.test/other/', 'https://taiga.test:8443/api/v1/', '\\\\evil.test\\', 'a\\'];
const PATH_SEGMENTS = ['projects', '12', '..', '.', '%2e%2e', '%2E', 'a\\b', '', '.\t.', 'x'];

const hostilePath = fc.tuple(fc.constantFrom(...PATH_PREFIXES), fc.array(fc.constantFrom(...PATH_SEGMENTS), { minLength: 1, maxLength: 4 }))
  .map(([prefix, segments]) => `${prefix}${segments.join('/')}`);

const hasDotSegment = (path: string): boolean => path.split('?')[0].replace(/[\t\n\r]/g, '').split('/')
  .some((segment) => ['.', '..'].includes(segment.replace(/%2e/gi, '.')));

async function sendHostilePath(path: string): Promise<void> {
  await reset();
  await request('GET', path).catch(() => undefined);
}

holds('PATH-2', 'request() never sends a request, or the bearer token, to another origin, and refuses any path with a backslash or an absolute URL for another origin (src/api.ts buildApiUrl)', async () => {
  await fc.assert(
    fc.asyncProperty(hostilePath, async (path) => {
      await sendHostilePath(path);

      for (const seen of net.seen) assert.equal(seen.url.origin, 'https://taiga.test', `${JSON.stringify(path)} sent ${seen.url.href}`);

      if (path.includes('\\') || path.includes('://')) assert.equal(dataRequests().length, 0, `${JSON.stringify(path)} was sent`);
    }),
    params(200),
  );
});

holds('PATH-2b', 'request() never leaves the API base path and refuses any "." or ".." segment, however it is spelled (src/api.ts buildApiUrl)', async () => {
  await fc.assert(
    fc.asyncProperty(hostilePath, async (path) => {
      await sendHostilePath(path);

      for (const seen of dataRequests()) assert.ok(seen.url.pathname.startsWith('/api/v1/'), `${JSON.stringify(path)} sent ${seen.url.href}`);

      if (hasDotSegment(path)) assert.equal(dataRequests().length, 0, `${JSON.stringify(path)} was sent`);
    }),
    params(200),
  );
});

const READONLY_METHODS = pick('GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'get', 'post', 'patch', 'delete', 'HEAD', 'OPTIONS', 'GET ');

holds('RO-1', 'with TAIGA_READONLY on, request() sends nothing but GET (and the POST /auth login), including after a 401 retry', async () => {
  await fc.assert(
    fc.asyncProperty(READONLY_METHODS, pick('/tasks', '/tasks/1', '/auth', '/users/me'), fc.boolean(), async (method, path, unauthorizedFirst) => {
      await reset();
      setEnv('TAIGA_READONLY', '1');
      let rejected = false;
      net.handler = (seen) => {
        if (isAuth(seen)) return issueToken();

        if (unauthorizedFirst && !rejected) {
          rejected = true;

          return { status: 401 };
        }

        return { status: 200, body: {} };
      };

      await request(method, path).catch(() => undefined);

      for (const seen of dataRequests()) assert.equal(seen.method, 'GET', `${seen.method} ${seen.url.pathname} reached the network`);

      if (method !== 'GET') assert.equal(net.seen.length, 0, 'a refused write must not even log in');
    }),
    params(),
  );
});

holds('RO-4', 'TAIGA_READONLY=1|true|yes in any case or padding is read-only; unset, empty, 0, false, no, off in any case are not (src/api.ts isReadOnly)', async () => {
  const truthy = fc.oneof(casing('true'), casing('yes'), fc.constant('1'));
  await fc.assert(
    fc.property(padded(truthy), (value) => {
      setEnv('TAIGA_READONLY', value);
      assert.equal(isReadOnly(), true, JSON.stringify(value));
    }),
    params(),
  );

  for (const value of [undefined, '', '0', 'false', 'no', ' no ', 'off', 'OFF', ' Off ', 'FALSE', 'No']) {
    setEnv('TAIGA_READONLY', value);
    assert.equal(isReadOnly(), false, String(value));
  }

  defaultEnv();
});

holds('RO-3', 'TAIGA_READONLY fails closed: it is off only when unset, empty, or 0/false/no/off in any case with padding, and every other value turns it on (src/api.ts isReadOnly)', async () => {
  const off = padded(fc.oneof(casing('false'), casing('no'), casing('off'), fc.constant('0'), fc.constant('')));
  const on = fc.oneof(fc.string().filter((value) => !['', '0', 'false', 'no', 'off'].includes(value.trim().toLowerCase())), pick('on', 'y', 't', 'enabled', 'enable', '2', 'read-only', 'nope', '1', 'true', 'yes'));

  await fc.assert(
    fc.property(off, (value) => {
      setEnv('TAIGA_READONLY', value);
      assert.equal(isReadOnly(), false, JSON.stringify(value));
    }),
    params(),
  );

  await fc.assert(
    fc.property(padded(on), (value) => {
      setEnv('TAIGA_READONLY', value);
      assert.equal(isReadOnly(), true, JSON.stringify(value));
    }),
    params(),
  );

  await fc.assert(
    fc.asyncProperty(pick('on', 'y', 't', 'enabled', 'enable', 'read-only'), async (value) => {
      await reset();
      setEnv('TAIGA_READONLY', value);
      await request('POST', '/tasks', { data: { subject: 'x' } }).catch(() => undefined);
      assert.deepEqual(dataRequests().map((seen) => seen.method), [], `TAIGA_READONLY=${value} let a write through`);
    }),
    params(20),
  );

  defaultEnv();
});

const TOOL_NAMES = allTools.map((tool) => tool.name);

holds('TOOLS-1', 'TAIGA_TOOLS exposes exactly the named tools in registration order, however they are cased, padded, or repeated; separators only means none (src/api.ts requestedToolNames, src/tools/index.ts enabledTools)', async () => {
  const subset = fc.shuffledSubarray(TOOL_NAMES, { minLength: 1 });

  const spelled = subset.chain((names) => fc.tuple(
    fc.constant(names),
    fc.array(fc.tuple(fc.constantFrom(...names), fc.constantFrom('', ' ')), { maxLength: 3 }),
  ));

  await reset();
  await fc.assert(
    fc.asyncProperty(spelled, fc.array(fc.boolean(), { minLength: 12, maxLength: 12 }), async ([names, repeats], flags) => {
      const listed = [...names, ...repeats.map(([name]) => name)];
      setEnv('TAIGA_TOOLS', listed.map((name, index) => ` ${flags[index % 12] ? name.toUpperCase() : name} `).join(', ,'));
      const expected = TOOL_NAMES.filter((name) => names.includes(name));
      assert.deepEqual(enabledTools().map((tool) => tool.name), expected);
      assert.deepEqual(requestedToolNames()?.length, listed.length);
      const advertised = await withClient(async (client) => (await client.listTools()).tools.map((tool) => tool.name));
      assert.deepEqual([...advertised].sort(), [...expected].sort());
    }),
    params(40),
  );

  setEnv('TAIGA_TOOLS', ' , ');
  assert.deepEqual(enabledTools(), []);
  setEnv('TAIGA_TOOLS', '');
  assert.equal(enabledTools().length, TOOL_NAMES.length);
  defaultEnv();
});

holds('TOOLS-2', 'an unknown name in TAIGA_TOOLS aborts registration instead of silently serving a subset', async () => {
  await fc.assert(
    fc.property(fc.string({ minLength: 1 }).filter((name) => !name.includes(',') && name.trim() !== '' && !TOOL_NAMES.includes(name.trim().toLowerCase())), (name) => {
      setEnv('TAIGA_TOOLS', `work, ${name}`);
      assert.throws(() => enabledTools(), /Unknown tool/);
    }),
    params(),
  );
  defaultEnv();
});

holds('AUTH-1', 'a login token is reused for 12 hours and replaced at the 12-hour mark; the bearer sent is always the latest login (src/api.ts getToken, login)', async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(fc.integer({ min: 0, max: 13 * HOUR }), { minLength: 1, maxLength: 12 }), async (steps) => {
      await reset();
      const clock = { now: 1_000_000 };
      advance(clock);
      let expiry = 0;
      let expectedLogins = 0;

      for (const step of steps) {
        clock.now += step;

        if (clock.now >= expiry) {
          expiry = clock.now + 12 * HOUR;
          expectedLogins += 1;
        }

        await request('GET', '/projects');
        assert.equal(logins(), expectedLogins);
        assert.equal(dataRequests().at(-1)?.headers.get('authorization'), `Bearer tok-${expectedLogins}`);
      }
    }),
    params(),
  );
});

holds('AUTH-2', 'a failed login clears the cached token, and missing credentials fail before any request', async () => {
  await reset();
  await request('GET', '/projects');
  net.handler = () => ({ status: 401 });
  await failure(login('user', 'wrong'));
  net.handler = accepting;
  const before = logins();
  await request('GET', '/projects');
  assert.equal(logins(), before + 1, 'next request must log in again after a failed login');
  assert.equal(dataRequests().at(-1)?.headers.get('authorization'), `Bearer tok-${net.issued}`);

  await reset();
  setEnv('TAIGA_USERNAME', undefined);
  const error = await failure(request('GET', '/projects'));
  assert.match(error.message, /credentials missing/);
  assert.equal(net.seen.length, 0);
  defaultEnv();
});

interface Step {
  status: number;
  retryAfter?: string;
}

const RETRY_WAIT_MS = new Map<string | undefined, number>([
  [undefined, 1000],
  ['', 1000],
  ['abc', 1000],
  ['0', 0],
  ['1', 1000],
  ['5', 5000],
  ['5.5', 5500],
  ['6', 6000],
  ['Wed, 21 Oct 2015 07:28:00 GMT', 0],
]);

const stepArbitrary: fc.Arbitrary<Step> = fc.oneof(
  fc.constantFrom(200, 401, 404, 500).map((status): Step => ({ status })),
  fc.constantFrom(...RETRY_WAIT_MS.keys()).map((retryAfter): Step => ({ status: 429, retryAfter })),
);

interface Outcome {
  verdict: string;
  fetches: number;
  logins: number;
  sleeps: number[];
}

function expectedOutcome(script: Step[]): Outcome {
  const queue = [...script];
  const result: Outcome = { verdict: '', fetches: 0, logins: 1, sleeps: [] };
  let throttle = 2;
  let final = false;

  for (;;) {
    result.fetches += 1;
    const step = queue.shift() ?? { status: 200 };

    if (step.status === 200) {
      result.verdict = 'ok';

      return result;
    }

    if (step.status === 401 && !final) {
      final = true;
      result.logins += 1;
      continue;
    }

    if (step.status === 429 && !final && throttle > 0) {
      const wait = RETRY_WAIT_MS.get(step.retryAfter) ?? 1000;

      if (wait > 5000) {
        result.verdict = 'rate limited';

        return result;
      }

      throttle -= 1;
      result.sleeps.push(wait);
      continue;
    }

    result.verdict = `HTTP ${step.status}`;

    return result;
  }
}

holds('RETRY-1', 'one request() makes at most 4 data fetches and 2 logins, retries 401 once with a fresh login, retries 429 at most twice, and never waits over 5s (src/api.ts request)', async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(stepArbitrary, { maxLength: 8 }), async (script) => {
      await reset();
      const delays: number[] = [];
      const queue = [...script];
      net.handler = (seen) => {
        if (isAuth(seen)) return issueToken();
        const step = queue.shift() ?? { status: 200 };

        return { status: step.status, body: {}, headers: step.retryAfter === undefined ? undefined : { 'retry-after': step.retryAfter } };
      };

      quickSleeps(delays);
      let verdict = 'ok';

      try {
        await request('GET', '/projects');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        verdict = message.includes('rate limited') ? 'rate limited' : `HTTP ${/HTTP (\d+)/.exec(message)?.[1]}`;
      }

      Object.defineProperty(globalThis, 'setTimeout', { value: realSetTimeout, configurable: true, writable: true });
      const expected = expectedOutcome(script);
      assert.equal(verdict, expected.verdict);
      assert.equal(dataRequests().length, expected.fetches);
      assert.equal(logins(), expected.logins);
      assert.deepEqual(delays, expected.sleeps);
      assert.ok(dataRequests().length <= 4 && logins() <= 2 && delays.every((delay) => delay <= 5000));
    }),
    params(300),
  );
});

holds('RETRY-2', 'after a 401 the retry carries the token from a new login, not the rejected one', async () => {
  await reset();
  let accepted = '';
  net.handler = (seen) => {
    if (isAuth(seen)) return issueToken();

    return seen.headers.get('authorization') === accepted ? { status: 200, body: {} } : { status: 401 };
  };

  accepted = 'Bearer tok-2';
  await request('GET', '/projects');
  const sent = dataRequests().map((seen) => seen.headers.get('authorization'));
  assert.deepEqual(sent, ['Bearer tok-1', 'Bearer tok-2']);
});

holds('RETRY-3', 'any Retry-After header, including negative, huge, date, or garbage, keeps total waiting bounded and the retry count at most 2', async () => {
  const header = fc.oneof(fc.string(), pick('-3', '1e9', 'Infinity', 'NaN', ' ', '0x10', 'Thu, 01 Jan 2099 00:00:00 GMT', '5.0000001'));
  await fc.assert(
    fc.asyncProperty(header, async (value) => {
      await reset();
      const delays: number[] = [];
      net.handler = (seen) => (isAuth(seen) ? issueToken() : { status: 429, headers: { 'retry-after': value.replace(/[^\x20-\x7e]/g, '') } });
      quickSleeps(delays);
      await failure(request('GET', '/projects'));
      Object.defineProperty(globalThis, 'setTimeout', { value: realSetTimeout, configurable: true, writable: true });
      assert.ok(dataRequests().length <= 3, `${dataRequests().length} fetches`);
      assert.ok(delays.every((delay) => delay <= 5000), JSON.stringify(delays));
    }),
    params(),
  );
});

interface Parked {
  seen: Seen;
  resolve: (reply: Reply) => void;
}

interface Gate {
  take: (match: (seen: Seen) => boolean) => Parked;
  drain: () => Promise<void>;
}

function gate(): Gate {
  const parked: Parked[] = [];
  net.handler = (seen) => new Promise<Reply>((resolve) => { parked.push({ seen, resolve }); });

  return {
    take: (match) => {
      const index = parked.findIndex((entry) => match(entry.seen));
      assert.ok(index >= 0, 'expected request was never sent');

      return parked.splice(index, 1)[0];
    },
    drain: async () => {
      for (let round = 0; round < 6; round += 1) {
        for (const entry of parked.splice(0)) entry.resolve(isAuth(entry.seen) ? issueToken() : { status: 200, body: {} });
        await flush();
      }
    },
  };
}

const endsWith = (path: string) => (seen: Seen): boolean => seen.url.pathname.endsWith(path);

holds('RETRY-4', 'two concurrent requests that both get 401 from a revoked token are both served: the second 401 is retried although the first handler already cleared the token (src/api.ts send)', async () => {
  await reset();
  await request('GET', '/prime');
  const { take, drain } = gate();
  const settled = Promise.allSettled([request('GET', '/first'), request('GET', '/second')]);
  await flush();
  take(endsWith('/first')).resolve({ status: 401, body: {} });
  await flush();
  take(endsWith('/second')).resolve({ status: 401, body: {} });
  await flush();
  await drain();
  const [a, b] = await settled;
  const reasons = [a, b].map((outcome) => (outcome.status === 'rejected' ? String(outcome.reason) : 'succeeded'));
  assert.deepEqual(reasons, ['succeeded', 'succeeded']);
});

holds('RETRY-5', 'one token revocation costs one re-login: a late 401 does not discard the token another request obtained after this request was sent (src/api.ts send)', async () => {
  await reset();
  await request('GET', '/prime');
  const before = logins();
  const { take, drain } = gate();
  const settled = Promise.allSettled([request('GET', '/first'), request('GET', '/second')]);
  await flush();
  take(endsWith('/first')).resolve({ status: 401, body: {} });
  await flush();
  take(isAuth).resolve(issueToken());
  await flush();
  take(endsWith('/second')).resolve({ status: 401, body: {} });
  await flush();
  await drain();
  const outcomes = await settled;
  assert.deepEqual(outcomes.map((outcome) => outcome.status), ['fulfilled', 'fulfilled']);
  assert.equal(logins() - before, 1, 'one revocation must produce one login');
});

holds('META-1', 'metadata is fetched once per (path, params) within 60s, refetched from the 60s mark, and never shared across different params (src/api.ts getMetadata)', async () => {
  const operation = fc.tuple(pick('/a', '/b'), pick(undefined, { project: 1 }, { project: 2 }), fc.oneof(fc.integer({ min: 0, max: 70_000 }), fc.constantFrom(0, 59_999, 60_000, 60_001)));
  await fc.assert(
    fc.asyncProperty(fc.array(operation, { minLength: 1, maxLength: 15 }), async (operations) => {
      await reset();
      const clock = { now: 5_000_000 };
      advance(clock);
      let serial = 0;
      net.handler = (seen) => (isAuth(seen) ? issueToken() : { status: 200, body: [{ id: (serial += 1) }] });
      const cache = new Map<string, { id: number; at: number }>();

      for (const [path, query, step] of operations) {
        clock.now += step;
        const key = `${path}${JSON.stringify(query ?? {})}`;
        const hit = cache.get(key);

        if (!hit || clock.now - hit.at >= 60_000) cache.set(key, { id: serial + 1, at: clock.now });
        const value = await getMetadata<Array<{ id: number }>>(path, query);
        assert.equal(value[0].id, cache.get(key)?.id, `${key} at +${step}`);
      }
    }),
    params(),
  );
});

holds('META-2', 'a failed metadata fetch is not cached, and a fresh login drops the cache (src/api.ts getMetadata, login)', async () => {
  await reset();
  let broken = true;
  net.handler = (seen) => (isAuth(seen) ? issueToken() : (broken ? { status: 500 } : { status: 200, body: [{ id: net.seen.length }] }));
  await failure(getMetadata('/a'));
  broken = false;
  const first = await getMetadata<Array<{ id: number }>>('/a');
  assert.deepEqual(await getMetadata('/a'), first, 'cached within TTL');
  await login('user', 'pass');
  const second = await getMetadata<Array<{ id: number }>>('/a');
  assert.notDeepEqual(second, first, 'login must clear the metadata cache');
});

holds('OWN-1', 'assertWritable lets only the creator delete, and only the creator or an assignee update; an unreported owner is refused (src/taiga.ts assertWritable)', async () => {
  const person = fc.oneof(fc.constant(undefined), fc.constant(null), fc.constantFrom(ME, 8, 9));

  const record = fc.record({
    owner: person,
    assigned_to: person,
    assigned_users: fc.oneof(fc.constant(undefined), fc.constantFrom<number[]>([], [ME], [8, 9], [9, ME])),
  });

  await reset((seen) => (isAuth(seen) ? issueToken() : { status: 200, body: { id: ME } }));
  await fc.assert(
    fc.asyncProperty(record, pick<'update' | 'delete'>('update', 'delete'), async (owned, access) => {
      const mine = owned.owner === ME;
      const assigned = owned.assigned_to === ME || owned.assigned_users?.includes(ME) === true;
      const allowed = owned.owner !== undefined && owned.owner !== null && (mine || (access === 'update' && assigned));
      const outcome = await assertWritable(owned, 'item', access).then(() => true, () => false);
      assert.equal(outcome, allowed, JSON.stringify([owned, access]));
    }),
    params(),
  );
});

holds('ID-1', 'isNumericId is true exactly for non-empty ASCII digit strings after trimming', async () => {
  const input = fc.oneof(fc.string(), padded(digits), fc.integer(), fc.constantFrom(null, undefined, '٣', '²', '1e3', '-1', '1.5', '0x1', ''));
  await fc.assert(
    fc.property(input, (value) => {
      assert.equal(isNumericId(value), /^[0-9]+$/.test(String(value ?? '').trim()), JSON.stringify(value));
    }),
    params(300),
  );
});

function itemHandler(seen: Seen): Reply {
  if (isAuth(seen)) return issueToken();

  if (seen.url.pathname.endsWith('/projects/by_slug')) return { status: 200, body: { id: 1 } };

  return { status: 200, body: { id: 5, ref: 5, project: 1, version: 1 } };
}

holds('ID-2', 'resolveItem treats a #-prefixed identifier as a ref lookup, a digit string as an ID path, and everything else as an error with no request (src/taiga.ts resolveItem)', async () => {
  const identifier = fc.oneof(padded(digits), padded(digits.map((value) => `#${value}`)), fc.string(), fc.integer({ min: 0 }), fc.string().map((value) => `#${value}`));
  const project = fc.oneof(fc.constant(undefined), digits, pick('demo', 'a b'));
  await fc.assert(
    fc.asyncProperty(identifier, project, async (value, scope) => {
      await reset(itemHandler);
      const raw = String(value).trim();
      const outcome = await resolveItem('task', value, scope).then(() => null, (error: Error) => error.message);
      const requests = dataRequests();

      if (raw.startsWith('#')) {
        if (!scope) {
          assert.match(outcome ?? '', /Project identifier is required/);
          assert.equal(requests.length, 0);

          return;
        }

        const last = requests.at(-1);
        assert.equal(outcome, null);
        assert.equal(last?.url.pathname, '/api/v1/tasks/by_ref');
        assert.equal(last?.url.searchParams.get('ref'), raw.slice(1));
        assert.equal(last?.url.searchParams.get('project'), isNumericId(scope) ? String(Number(scope)) : '1');
      } else if (isNumericId(raw)) {
        assert.equal(outcome, null);
        assert.equal(requests.length, 1);
        assert.equal(requests[0].url.pathname, `/api/v1/tasks/${raw}`);
      } else {
        assert.match(outcome ?? '', /not a numeric ID or a #reference/);
        assert.equal(requests.length, 0);
      }
    }),
    params(),
  );
});

holds('ID-3', 'project and member identifiers: digits become numbers without a request, anything else is sent verbatim as a query value, never in the path', async () => {
  await fc.assert(
    fc.asyncProperty(fc.string().filter((value) => !isNumericId(value) && value !== ''), async (slug) => {
      await reset(itemHandler);
      await resolveProjectId(slug);
      const [seen] = dataRequests();
      assert.equal(seen.url.pathname, '/api/v1/projects/by_slug');
      assert.equal(seen.url.searchParams.get('slug'), slug);
    }),
    params(),
  );

  await reset(itemHandler);
  assert.equal(await resolveProjectId(' 42 '), 42);
  assert.equal(await resolveMemberId(1, '17'), 17);
  assert.equal(dataRequests().length, 0);
});

holds('ID-4', 'a name that matches several members or sprints is refused with the candidates and their ids; an exact username or numeric id wins outright; none, null and remove clear a sprint, which is why a sprint with that name is reachable by id only (src/taiga.ts resolveMemberId, resolveSprintId)', async () => {
  const label = pick('bob', 'Bob', 'BOB', 'ann', 'Ann Lee', 'ann lee');

  const user = fc.record({
    username: fc.oneof(fc.constant(undefined), label),
    full_name: fc.oneof(fc.constant(undefined), label),
    full_name_display: fc.oneof(fc.constant(undefined), label),
  });

  await fc.assert(
    fc.asyncProperty(fc.array(user, { maxLength: 5 }), label, async (generated, wanted) => {
      const people: TaigaUser[] = generated.map((entry, index) => ({ id: index + 1, ...entry }));
      await reset((seen) => (isAuth(seen) ? issueToken() : { status: 200, body: JSON.parse(JSON.stringify(people)) }));
      const lower = wanted.toLowerCase();
      const exact = people.filter((entry) => entry.username === wanted);

      const matches = exact.length === 1
        ? exact
        : people.filter((entry) => [entry.username, entry.full_name, entry.full_name_display].some((value) => value?.toLowerCase() === lower));

      const outcome = await resolveMemberId(1, wanted).then((id) => id, (error: Error) => error.message);

      if (matches.length === 1) assert.equal(outcome, matches[0].id);
      else if (matches.length === 0) assert.match(String(outcome), /No member of this project matches/);
      else {
        assert.match(String(outcome), /matches several members/);

        for (const entry of matches) assert.ok(String(outcome).includes(`(id ${entry.id})`), `${String(outcome)} omits #${entry.id}`);
      }
    }),
    params(200),
  );

  const name = pick('Alpha', 'alpha', 'ALPHA', 'Beta', 'beta');

  await fc.assert(
    fc.asyncProperty(fc.array(name, { maxLength: 5 }), name, async (names, wanted) => {
      const sprints: TaigaMilestone[] = names.map((entry, index) => ({ id: 10 + index, name: entry }));
      await reset((seen) => (isAuth(seen) ? issueToken() : { status: 200, body: JSON.parse(JSON.stringify(sprints)) }));
      const matches = sprints.filter((entry) => entry.name?.toLowerCase() === wanted.toLowerCase());
      const outcome = await resolveSprintId(1, wanted).then((id) => id, (error: Error) => error.message);

      if (matches.length === 1) assert.equal(outcome, matches[0].id);
      else if (matches.length === 0) assert.match(String(outcome), /No sprint named/);
      else {
        assert.match(String(outcome), /matches several sprints/);

        for (const entry of matches) assert.ok(String(outcome).includes(`(id ${entry.id})`), `${String(outcome)} omits #${entry.id}`);
      }
    }),
    params(200),
  );

  await reset((seen) => (isAuth(seen) ? issueToken() : { status: 200, body: [{ id: 12, name: 'none' }] }));
  assert.equal(await resolveSprintId(1, 'none'), null);
  assert.equal(await resolveSprintId(1, '12'), 12);
  assert.equal(await resolveMemberId(1, '2'), 2);
  assert.match((await failure(findSprintId(1, 'none'))).message, /only be chosen by its numeric id/);
  assert.equal(dataRequests().length, 0);
});

holds('SPR-1', 'currentSprintId never returns a closed sprint; prefers the open sprint covering today with the latest start; otherwise the open sprint with the latest start (src/taiga.ts currentSprintId)', async () => {
  const now = new Date();

  const dayText = (offset: number): string => {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);

    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  };

  const today = dayText(0);
  const date = fc.oneof(fc.constant(undefined), fc.constant(null), fc.integer({ min: -20, max: 20 }).map(dayText));
  const sprint = fc.record({ closed: fc.constantFrom(true, false, undefined), estimated_start: date, estimated_finish: date });
  await fc.assert(
    fc.asyncProperty(fc.array(sprint, { maxLength: 7 }), async (generated) => {
      const sprints: TaigaMilestone[] = generated.map((entry, index) => ({ id: index + 1, ...entry }));
      await reset((seen) => (isAuth(seen) ? issueToken() : { status: 200, body: JSON.parse(JSON.stringify(sprints)) }));
      const open = sprints.filter((entry) => entry.closed !== true);
      const startOf = (entry: TaigaMilestone): string => entry.estimated_start ?? '';
      const covers = (entry: TaigaMilestone): boolean => startOf(entry) !== '' && startOf(entry) <= today && today <= (entry.estimated_finish ?? '9999-12-31');
      let expected: number | null = null;

      for (const pool of [open.filter(covers), open]) {
        let best: TaigaMilestone | undefined;

        for (const entry of pool) {
          if (!best || startOf(entry) > startOf(best)) best = entry;
        }

        if (best) {
          expected = best.id;
          break;
        }
      }

      assert.equal(await currentSprintId(1), expected, JSON.stringify(sprints));
    }),
    params(300),
  );
});

holds('SPR-2', 'resolveSprintId: none/null/remove (any case, padded) clear with no request, digits are the ID, a name matches case-insensitively, anything else lists the available names (src/taiga.ts resolveSprintId)', async () => {
  const names = ['Alpha', 'Beta Release', 'sprint 9'];

  const identifier = fc.oneof(
    padded(fc.oneof(casing('none'), casing('null'), casing('remove'))),
    padded(digits),
    padded(fc.constantFrom(...names).chain((name) => casing(name))),
    fc.string(),
  );

  await fc.assert(
    fc.asyncProperty(identifier, async (value) => {
      await reset((seen) => (isAuth(seen) ? issueToken() : { status: 200, body: names.map((name, index) => ({ id: 100 + index, name })) }));
      const raw = value.trim();
      const outcome = await resolveSprintId(1, value).then((id) => id, (error: Error) => error.message);
      const index = names.findIndex((name) => name.toLowerCase() === raw.toLowerCase());

      if (raw === '') assert.match(String(outcome), /cannot be empty/);
      else if (['none', 'null', 'remove'].includes(raw.toLowerCase())) assert.equal(outcome, null);
      else if (isNumericId(raw)) assert.equal(outcome, Number(raw));
      else if (index >= 0) assert.equal(outcome, 100 + index);
      else assert.match(String(outcome), /No sprint named/);

      if (raw === '' || ['none', 'null', 'remove'].includes(raw.toLowerCase()) || isNumericId(raw)) assert.equal(dataRequests().length, 0);
    }),
    params(300),
  );
});

const nasty = fc.array(fc.constantFrom('a', 'b', ' ', '|', '-', '\n', '\r', '\r\n', '\t', '\v', '\f'), { maxLength: 8 }).map((parts) => parts.join(''));
const date = fc.integer({ min: 2020, max: 2030 }).map((year) => `${year}-01-02`);

function lineFormatters(nasty: fc.Arbitrary<string>): Array<{ name: string; arbitrary: fc.Arbitrary<string> }> {
  const person = fc.record({ full_name_display: nasty, full_name: nasty, username: nasty });
  const link = fc.record({ id: fc.nat(), ref: fc.nat(), subject: nasty });

  return [
    { name: 'projectLine', arbitrary: fc.record({ id: fc.nat(), slug: nasty, name: nasty, is_private: fc.boolean() }).map(projectLine) },
    {
      name: 'workLine',
      arbitrary: fc.record({
        id: fc.nat(),
        ref: fc.nat(),
        subject: nasty,
        status_extra_info: fc.record({ name: nasty }),
        milestone_name: nasty,
        assigned_to_extra_info: person,
        assigned_users: fc.array(fc.nat(), { maxLength: 3 }),
        priority_extra_info: fc.record({ name: nasty }),
        user_story_extra_info: link,
        due_date: date,
        is_blocked: fc.boolean(),
      }).map((item) => workLine(item, new Map([[1, 'x\ny']]))),
    },
    { name: 'sprintLine', arbitrary: fc.record({ id: fc.nat(), name: nasty, estimated_start: date, estimated_finish: date, closed: fc.boolean() }).map(sprintLine) },
    {
      name: 'activityLine',
      arbitrary: fc.record({
        id: fc.nat(),
        date,
        minutes: fc.nat(),
        place: pick<ActivityPlace>('remote', 'onsite'),
        overtime: fc.boolean(),
        kind: pick<ActivityKind>('learning', 'tasks', 'meetings'),
        title: nasty,
        task: fc.oneof(fc.constant(null), link),
        issue: fc.oneof(fc.constant(null), link),
      }).map(activityLine),
    },
    { name: 'activityItemLine', arbitrary: link.map(activityItemLine) },
    {
      name: 'activityMemberLine',
      arbitrary: fc.record({
        user: fc.record({ id: fc.nat(), name: nasty }),
        member: fc.boolean(),
        total: fc.nat(),
        overtime: fc.nat(),
        by_kind: fc.record({ learning: fc.nat(), research: fc.nat(), administrative: fc.nat(), meetings: fc.nat(), tasks: fc.nat() }),
      }).map(activityMemberLine),
    },
    { name: 'wikiLine', arbitrary: fc.record({ id: fc.nat(), slug: nasty, version: fc.nat(), modified_date: date, owner: fc.constant(1) }).map((page) => wikiLine(page, new Map([[1, 'x\ny']]))) },
    { name: 'commentLine', arbitrary: fc.record({ id: fc.uuid(), created_at: date, comment: nasty, user: fc.record({ username: nasty, full_name: nasty }) }).map(commentLine) },
    { name: 'attachmentLine', arbitrary: fc.record({ id: fc.nat(), name: nasty, size: fc.nat(), created_date: date }).map(attachmentLine) },
  ];
}

holds('FMT-1', 'every record formatter in src/format.ts keeps a record on one line when free-text fields contain \\n, \\r, tabs, or vertical whitespace', async () => {
  for (const { name, arbitrary } of lineFormatters(nasty)) {
    await fc.assert(
      fc.property(arbitrary, (line) => {
        assert.ok(!/[\n\r]/.test(line), `${name}: ${JSON.stringify(line)}`);
      }),
      params(200),
    );
  }
});

const UNICODE_BREAKS = ['\n', '\r', '\u0085', '\u2028', '\u2029', '\u001c', '\u001d', '\u001e'];
const ALL_BREAKS = [...UNICODE_BREAKS, '\v', '\f', '\t'];

const unicodeNasty = fc.array(fc.constantFrom('a', 'b', ' ', '|', '-', '\n', '\u0085', '\u2028', '\u2029', '\u001c', '\u001d', '\u001e'), { maxLength: 8 }).map((parts) => parts.join(''));

holds('FMT-2', 'every record formatter in src/format.ts also flattens U+0085, U+2028, U+2029 and U+001C-1E, which a consumer splitting on Unicode line breaks reads as a new row', async () => {
  for (const { name, arbitrary } of lineFormatters(unicodeNasty)) {
    await fc.assert(
      fc.property(arbitrary, (line) => {
        assert.ok(![...line].some((symbol) => UNICODE_BREAKS.includes(symbol)), `${name}: ${JSON.stringify(line)}`);
      }),
      params(200),
    );
  }
});

const fromServer = (record: JsonValue): any => JSON.parse(JSON.stringify(record));

holds('FMT-5', 'ids, refs, dates, place, kind and counts are flattened too: a server that sends a line break in any field, whatever its documented type, cannot start a second row (src/format.ts row, listing)', async () => {
  const hostileText = fc.array(fc.constantFrom('7', 'x', ' ', '|', '\n', '\r\n', '\u2028', '\u0085', '\v'), { maxLength: 5 }).map((parts) => parts.join(''));

  await fc.assert(
    fc.property(hostileText, hostileText, hostileText, hostileText, (a, b, c, d) => {
      const lines = [
        workLine(fromServer({ id: a, ref: b, subject: 's', due_date: c, milestone_name: d, total_points: 3, user_story_extra_info: { ref: a }, is_blocked: true })),
        projectLine(fromServer({ id: a, slug: b, name: c })),
        sprintLine(fromServer({ id: a, name: b, estimated_start: c, estimated_finish: d, user_stories: [] })),
        activityLine(fromServer({ id: a, date: b, minutes: c, place: d, overtime: true, kind: a, title: 't', task: null, issue: null })),
        activityLine(fromServer({ id: a, date: b, minutes: c, place: d, overtime: false, kind: a, title: 't', task: { id: 1, ref: c, subject: d }, issue: null })),
        activityItemLine(fromServer({ id: a, ref: b, subject: c })),
        wikiLine(fromServer({ id: a, slug: b, version: c, modified_date: d, owner: 1 }), new Map([[1, d]])),
        commentLine(fromServer({ id: a, created_at: b, comment: c, user: { username: d } })),
        attachmentLine(fromServer({ id: a, name: b, size: 2048, created_date: c })),
      ];

      for (const line of lines) assert.ok(![...line].some((symbol) => ALL_BREAKS.includes(symbol)), JSON.stringify(line));
      assert.equal(listing(`rows${a}`, [`x${a}`, `y${b}`], 2).split('\n').length, 3);
    }),
    params(300),
  );
});

type Obj = { [key: string]: JsonValue };

const TAXONOMY_NAMES = new Map<string, string[]>([
  ['/issue-statuses', ['New', 'Closed']],
  ['/userstory-statuses', ['New', 'Done']],
  ['/task-statuses', ['New', 'Done']],
  ['/epic-statuses', ['New', 'Done']],
  ['/priorities', ['Low', 'High']],
  ['/severities', ['Minor', 'Critical']],
  ['/issue-types', ['Bug', 'Idea']],
]);

const named = (names: string[]): Obj[] => names.map((name, index) => ({ id: index + 1, name }));

const workItem = (id: number) => ({
  id,
  ref: id,
  project: 1,
  subject: `item ${id}`,
  version: 1,
  owner: ME,
  assigned_to: ME,
  assigned_users: [ME],
  status: 1,
  milestone: null,
  user_story: 11,
});

interface World {
  count: number;
  failing: Set<string>;
  sprints: Obj[];
  users: Obj[];
  commentId: string;
  attachmentUrl: string;
  override: ((seen: Seen) => Reply | undefined) | null;
}

const freshWorld = (): World => ({
  count: 3,
  failing: new Set(),
  sprints: [{ id: 70, name: 'Cur', closed: false }],
  users: [{ id: ME, username: 'me', full_name: 'Me' }, { id: 8, username: 'ann', full_name: 'Ann' }],
  commentId: 'c1',
  attachmentUrl: 'https://taiga.test/media/a.txt',
  override: null,
});

let world = freshWorld();

type Route = [string, RegExp, (match: RegExpMatchArray, seen: Seen) => Reply | null];

const ok = (body: JsonValue): Reply => ({ status: 200, body });

const routes: Route[] = [
  ['POST', /^\/auth$/, () => issueToken()],
  ['GET', /^\/users\/me$/, () => ok({ id: ME, username: 'me', full_name_display: 'Me' })],
  ['GET', /^\/users$/, () => ok(world.users)],
  ['GET', /^\/projects$/, () => ok([{ id: 1, slug: 'demo', name: 'Demo' }])],
  ['GET', /^\/projects\/(by_slug|\d+)$/, () => ok({ id: 1, slug: 'demo', name: 'Demo' })],
  ['GET', /^(\/[a-z-]+)$/, (match) => {
    const names = TAXONOMY_NAMES.get(match[1]);

    return names ? ok(named(names)) : null;
  }],
  ['GET', /^\/points$/, () => ok([{ id: 1, name: '1', value: 1 }, { id: 2, name: '3', value: 3 }, { id: 3, name: '?', value: null }])],
  ['GET', /^\/roles$/, () => ok([{ id: 1, name: 'Dev', computable: true }])],
  ['GET', /^\/milestones$/, () => ok(world.sprints)],
  ['POST', /^\/milestones$/, (_, seen) => ok({ id: 71, ...seen.body })],
  ['GET', /^\/milestones\/(\d+)$/, (match) => ok({ id: Number(match[1]), name: 'Cur', project: 1 })],
  ['GET', /^\/milestones\/(\d+)\/stats$/, () => ok({ name: 'Cur', total_points: 5, completed_points: 2 })],
  ['GET', /^\/sprint-review$/, () => ok({
    milestone: { id: 70, name: 'Cur', closed: false },
    totals: { stories_total: 1, stories_closed: 1, tasks_total: 1, tasks_closed: 1, points_closed: 1, unestimated_count: 0 },
    members: [{ id: 8, username: 'ann', full_name: world.users[1].full_name, points_closed: 1, closed_stories: [], closed_tasks: [] }],
  })],
  ['GET', /^\/sprint-close$/, () => ok({ milestone: { id: 70, name: 'Cur' }, split: [], moved: [], left_open: [], tasks_without_story: 0, issues: 0, will_close: true })],
  ['GET', /^\/(issues|userstories|tasks|epics)$/, () => ok(Array.from({ length: world.count }, (_, index) => workItem(index + 1)))],
  ['POST', /^\/(issues|userstories|tasks|epics)$/, (_, seen) => ok({ ...seen.body, id: 900, ref: 900, version: 1 })],
  ['GET', /^\/(issues|userstories|tasks|epics)\/by_ref$/, (_, seen) => ok(workItem(Number(seen.url.searchParams.get('ref')) || 5))],
  ['GET', /^\/(issues|userstories|tasks|epics)\/(\d+)$/, (match) => ok(workItem(Number(match[2])))],
  ['PATCH', /^\/(issues|userstories|tasks|epics)\/(\d+)$/, (match, seen) => (seen.body?.version === 1
    ? ok({ ...workItem(Number(match[2])), ...seen.body, version: 2 })
    : { status: 400, body: { version: ['stale'] } })],
  ['DELETE', /^\/(issues|userstories|tasks|epics|wiki)\/(\d+)$/, () => ({ status: 204 })],
  ['POST', /^\/epics\/\d+\/related_userstories$/, () => ok({})],
  ['DELETE', /^\/epics\/\d+\/related_userstories\/\d+$/, () => ({ status: 204 })],
  ['POST', /^\/task-(points|priority)$/, () => ok({})],
  ['GET', /^\/activity\/item-time$/, () => ok({ logged: 0, mine_today: 0, can_log: true })],
  ['GET', /^\/activity\/today$/, () => ok({ today: '2026-01-02', can_log: true, mine: [], tasks: [], issues: [] })],
  ['GET', /^\/activity\/summary$/, () => ok({ view: 'week', period: { label: 'w', start: '2026-01-01', end: '2026-01-07', sprint_id: null }, prev: null, next: null, rows: [] })],
  ['POST', /^\/activity\/entries$/, (_, seen) => ok({ ...seen.body, id: 55, date: '2026-01-02', task: null, issue: null })],
  ['DELETE', /^\/activity\/entries\/\d+$/, () => ({ status: 204 })],
  ['GET', /^\/history\/[a-z]+\/\d+$/, () => ok([{ id: world.commentId, comment: 'hi', created_at: '2026-01-01', user: { id: ME, username: 'me' } }])],
  ['POST', /^\/history\/[a-z]+\/\d+\/(edit|delete)_comment$/, () => ok({})],
  ['GET', /^\/wiki$/, () => ok([{ id: 3, slug: 'home', project: 1, owner: ME, version: 1 }])],
  ['GET', /^\/wiki\/(by_slug|\d+)$/, () => ok({ id: 3, slug: 'home', project: 1, owner: ME, version: 1, content: 'c' })],
  ['POST', /^\/wiki$/, (_, seen) => ok({ id: 4, version: 1, ...seen.body })],
  ['PATCH', /^\/wiki\/\d+$/, (_, seen) => ok({ id: 3, slug: 'home', version: 2, ...seen.body })],
  ['POST', /^\/wiki\/\d+\/(watch|unwatch)$/, () => ok({})],
  ['GET', /^\/[a-z]+\/attachments$/, () => ok([{ id: 4, name: 'a.txt', size: 2, owner: ME }])],
  ['GET', /^\/[a-z]+\/attachments\/(\d+)$/, () => ok({ id: 4, name: 'a.txt', size: 2, owner: ME, url: world.attachmentUrl })],
  ['POST', /^\/[a-z]+\/attachments$/, () => ok({ id: 5, name: 'a.txt', size: 2 })],
  ['DELETE', /^\/[a-z]+\/attachments\/\d+$/, () => ({ status: 204 })],
  ['GET', /^~\//, () => ok('hi')],
];

function route(seen: Seen): Reply {
  const override = world.override?.(seen);

  if (override) return override;
  const path = seen.url.pathname.startsWith('/api/v1') ? seen.url.pathname.slice('/api/v1'.length) : `~${seen.url.pathname}`;

  if (world.failing.has(`${seen.method} ${path}`)) return { status: 500, body: { _error_message: 'boom' } };

  for (const [method, pattern, handle] of routes) {
    const match = method === seen.method ? pattern.exec(path) : null;

    const reply = match ? handle(match, seen) : null;

    if (reply) return reply;
  }

  return { status: 404, body: { _error_message: `no fake route for ${seen.method} ${path}` } };
}

async function scene(configure?: (target: World) => void): Promise<void> {
  world = freshWorld();
  configure?.(world);
  await reset(route);
}

const writes = (): Seen[] => dataRequests().filter((seen) => seen.method !== 'GET');

const summary = (seen: Seen): string => `${seen.method} ${seen.url.pathname.slice('/api/v1'.length)}${seen.body ? ` ${JSON.stringify(seen.body)}` : ''}`;

interface Called {
  text: string;
  isError: boolean;
}

async function call(client: Client, name: string, args: Obj): Promise<Called> {
  const result = await client.callTool({ name, arguments: args });

  return { text: text(result), isError: result.isError === true };
}

interface MatrixCall {
  tool: string;
  args: Obj;
  writes: boolean;
}

const MATRIX: MatrixCall[] = [
  { tool: 'projects', args: { op: 'list' }, writes: false },
  { tool: 'projects', args: { op: 'get', project: 'demo' }, writes: false },
  { tool: 'projects', args: { op: 'whoami' }, writes: false },
  { tool: 'work', args: { op: 'list', type: 'task', project: 'demo' }, writes: false },
  { tool: 'work', args: { op: 'get', type: 'story', item: '#11', project: 'demo' }, writes: false },
  { tool: 'work', args: { op: 'create', type: 'issue', project: 'demo', subject: 'Bug' }, writes: true },
  { tool: 'work', args: { op: 'create', type: 'task', project: 'demo', subject: 'T', parent: 11, points: 3, priority: 'High' }, writes: true },
  { tool: 'work', args: { op: 'create', type: 'story', project: 'demo', items: [{ subject: 'A' }, { subject: 'B' }] }, writes: true },
  { tool: 'work', args: { op: 'update', type: 'task', item: 5, status: 'Done', points: 3 }, writes: true },
  { tool: 'work', args: { op: 'update', type: 'epic', item: 5, subject: 'E' }, writes: true },
  { tool: 'work', args: { op: 'link', type: 'story', item: 11, parent: 12, project: 'demo' }, writes: true },
  { tool: 'work', args: { op: 'unlink', type: 'story', item: 11, parent: 12, project: 'demo' }, writes: true },
  { tool: 'work', args: { op: 'delete', type: 'issue', item: 5 }, writes: true },
  { tool: 'sprints', args: { op: 'list', project: 'demo' }, writes: false },
  { tool: 'sprints', args: { op: 'get', sprint: '70' }, writes: false },
  { tool: 'sprints', args: { op: 'create', project: 'demo', name: 'S' }, writes: true },
  { tool: 'sprints', args: { op: 'stats', sprint: '70' }, writes: false },
  { tool: 'sprints', args: { op: 'review', sprint: '70' }, writes: false },
  { tool: 'sprints', args: { op: 'close_preview', sprint: '70' }, writes: false },
  { tool: 'comments', args: { op: 'list', type: 'task', item: 5 }, writes: false },
  { tool: 'comments', args: { op: 'add', type: 'task', item: 5, text: 'hi' }, writes: true },
  { tool: 'comments', args: { op: 'edit', type: 'task', item: 5, commentId: 'c1', text: 'x' }, writes: true },
  { tool: 'comments', args: { op: 'delete', type: 'task', item: 5, commentId: 'c1' }, writes: true },
  { tool: 'attachments', args: { op: 'list', type: 'task', item: 5 }, writes: false },
  { tool: 'attachments', args: { op: 'upload', type: 'task', item: 5, fileContent: 'aGk=', fileName: 'a.txt' }, writes: true },
  { tool: 'attachments', args: { op: 'download', type: 'task', attachmentId: 4 }, writes: false },
  { tool: 'attachments', args: { op: 'delete', type: 'task', attachmentId: 4 }, writes: true },
  { tool: 'wiki', args: { op: 'list', project: 'demo' }, writes: false },
  { tool: 'wiki', args: { op: 'get', page: '3' }, writes: false },
  { tool: 'wiki', args: { op: 'create', project: 'demo', page: 'new' }, writes: true },
  { tool: 'wiki', args: { op: 'update', page: '3', content: 'x' }, writes: true },
  { tool: 'wiki', args: { op: 'delete', page: '3' }, writes: true },
  { tool: 'wiki', args: { op: 'watch', page: '3' }, writes: true },
  { tool: 'activity', args: { op: 'today', project: 'demo' }, writes: false },
  { tool: 'activity', args: { op: 'summary', project: 'demo' }, writes: false },
  { tool: 'activity', args: { op: 'log', project: 'demo', minutes: 5, task: '5' }, writes: true },
  { tool: 'activity', args: { op: 'delete', entry: '55' }, writes: true },
];

holds('RO-2', 'with TAIGA_READONLY on, every op of every tool reaches the guard and nothing but GET and POST /auth leaves the process (src/tools/*, src/api.ts)', async () => {
  await scene();
  setEnv('TAIGA_READONLY', 'true');

  await withClient(async (client) => {
    for (const entry of MATRIX) {
      const outcome = await call(client, entry.tool, entry.args);
      const label = `${entry.tool} ${JSON.stringify(entry.args)}`;

      if (entry.writes) {
        assert.ok(outcome.isError && /TAIGA_READONLY/.test(outcome.text), `${label} did not stop at the read-only guard: ${outcome.text}`);
      } else {
        assert.ok(!outcome.isError, `${label}: ${outcome.text}`);
      }
    }
  });

  assert.deepEqual(writes().map(summary), []);
  assert.ok(net.seen.filter((seen) => seen.method !== 'GET').every(isAuth));
});

holds('LIST-2', 'work lists ask for one server page and every other request carries x-disable-pagination: true; all carry the bearer token; cached taxonomies, users, points and roles are still what the server sent after every op ran (src/api.ts fetchRequest, getMetadata)', async () => {
  await scene();

  await withClient(async (client) => {
    for (const entry of MATRIX) await call(client, entry.tool, entry.args);
  });

  for (const seen of net.seen.filter((candidate) => !isAuth(candidate) && candidate.url.pathname.startsWith('/api/v1'))) {
    const paged = seen.url.searchParams.has('page_size');
    assert.equal(seen.headers.get('x-disable-pagination'), paged ? null : 'true', summary(seen));
    assert.match(seen.headers.get('authorization') ?? '', /^Bearer tok-\d+$/);
  }

  const cached: Array<[string, Obj[]]> = [...TAXONOMY_NAMES].map(([path, names]) => [path, named(names)]);
  cached.push(['/users', world.users]);

  for (const [path, expected] of cached) {
    const before = net.seen.length;
    assert.deepEqual(await getMetadata(path, { project: 1 }), expected, `${path} was changed in the cache`);
    assert.ok(net.seen.length === before || net.seen.length === before + 1);
  }
});

holds('LIST-1', 'work list shows min(limit or 50, N) rows in server order and the header always reports the full total as "K of N" when truncated (src/tools/work.ts list)', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 0, max: 120 }), fc.oneof(fc.constant(undefined), fc.integer({ min: 1, max: 130 })), async (count, limit) => {
      await scene((target) => { target.count = count; });
      const outcome = await withClient((client) => call(client, 'work', limit === undefined ? { op: 'list', type: 'task', project: 'demo' } : { op: 'list', type: 'task', project: 'demo', limit }));
      const shown = Math.min(limit ?? 50, count);
      const [header, ...rows] = outcome.text.split('\n');
      assert.equal(header, `tasks in demo: ${shown < count ? `${shown} of ${count}` : String(shown)}`);
      assert.equal(rows.length, shown);
      assert.deepEqual(rows.map((row) => row.split(' ')[0]), Array.from({ length: shown }, (_, index) => `#${index + 1}`));
    }),
    params(40),
  );
});

holds('TOOLS-3', 'the time-log nudge after a status change is skipped when TAIGA_TOOLS leaves out the activity tool (src/tools/work.ts timeLogNudge)', async () => {
  for (const [tools, expected] of [[undefined, true], ['work,activity', true], ['work', false], ['work,projects', false]] as const) {
    await scene();
    setEnv('TAIGA_TOOLS', tools);
    await withClient((client) => call(client, 'work', { op: 'update', type: 'task', item: 5, status: 'Done' }));
    const asked = dataRequests().some((seen) => seen.url.pathname.endsWith('/activity/item-time'));
    assert.equal(asked, expected, `TAIGA_TOOLS=${tools}`);
  }
});

const HOSTILE = ['../../x', 'a&injected=1', 'a#b', 'a?injected=1', '\\\\evil.test', 'https://evil.test/x', '%2e%2e', '..', '/../x', 'a/b', '5/../6', '#5&injected=1', '5?injected=1', '#', "a'b", 'a b'];

const hostile = fc.string().filter((value) => Number.isNaN(Number(value)) || /^[0-9]+$/.test(value));

const QUERY_KEYS = new Set([
  'project', 'slug', 'ref', 'member', 'milestone', 'assigned_to', 'assigned_users', 'watchers', 'status', 'tags', 'is_closed',
  'status__is_closed', 'q', 'order_by', 'user_story', 'epic', 'object_id', 'type', 'id', 'view', 'at', 'task', 'issue',
]);

const SAFE_PATH = /^\/api\/v1(\/([a-z_-]+|[0-9]+))+$/;

function hostileCalls(value: string, scope: string): Array<[string, Obj]> {
  return [
    ['projects', { op: 'get', project: scope }],
    ['work', { op: 'get', type: 'task', item: value, project: scope }],
    ['work', { op: 'list', type: 'task', project: scope, assignee: value, q: value, tags: [value], orderBy: value }],
    ['work', { op: 'create', type: 'task', project: scope, subject: 'a', parent: value, sprint: value }],
    ['work', { op: 'update', type: 'story', item: value, project: scope, assignee: value }],
    ['sprints', { op: 'get', sprint: value, project: scope }],
    ['sprints', { op: 'review', sprint: value, project: scope }],
    ['wiki', { op: 'get', page: value, project: scope }],
    ['wiki', { op: 'update', page: value, project: scope, content: 'x' }],
    ['comments', { op: 'edit', type: 'wiki', item: value, project: scope, commentId: value, text: 'x' }],
    ['comments', { op: 'edit', type: 'task', item: 5, commentId: value, text: 'x' }],
    ['attachments', { op: 'list', type: 'wiki', item: value, project: scope }],
    ['attachments', { op: 'download', type: 'task', attachmentId: value }],
    ['attachments', { op: 'delete', type: 'issue', attachmentId: value }],
    ['activity', { op: 'summary', project: scope, at: value }],
    ['activity', { op: 'log', project: scope, minutes: 5, task: value }],
    ['activity', { op: 'delete', entry: value }],
  ];
}

async function probeHostile(value: string, scope: string): Promise<void> {
  await scene((target) => { target.commentId = value; });

  await withClient(async (client) => {
    for (const [tool, args] of hostileCalls(value, scope)) await call(client, tool, args);
  });

  for (const seen of net.seen.filter((candidate) => !isAuth(candidate))) {
    assert.equal(seen.url.origin, 'https://taiga.test', `${summary(seen)} left the API host`);
    assert.match(seen.url.pathname, SAFE_PATH, `${summary(seen)} has a hostile path`);

    for (const key of seen.url.searchParams.keys()) assert.ok(QUERY_KEYS.has(key), `${summary(seen)} gained query key ${key}`);
  }
}

holds('PATH-3', 'whatever an agent passes as project, item, sprint, page, assignee, commentId, attachmentId or entry, every request stays on the API host, the path holds only fixed words and digits, and no query key is added (all src/tools/*)', async () => {
  for (const value of HOSTILE) {
    await probeHostile(value, value);
    await probeHostile(value, 'demo');
  }

  await fc.assert(fc.asyncProperty(hostile, hostile, probeHostile), params(60));
});

holds('PATH-4', 'an identifier that isNumericId accepts reaches the path as bare digits, however it is padded, in every tool that puts an identifier in a path (src/taiga.ts)', async () => {
  const padding = pick(' ', '  ', '\t', '\n', ' \n');

  await fc.assert(
    fc.asyncProperty(padding, padding, async (left, right) => {
      await scene();
      const wrap = (value: string): string => `${left}${value}${right}`;

      await withClient(async (client) => {
        await call(client, 'projects', { op: 'get', project: wrap('12') });
        await call(client, 'work', { op: 'get', type: 'task', item: wrap('5') });
        await call(client, 'wiki', { op: 'get', page: wrap('3') });
        await call(client, 'sprints', { op: 'get', sprint: wrap('70') });
        await call(client, 'comments', { op: 'list', type: 'task', item: wrap('5') });
        await call(client, 'attachments', { op: 'download', type: 'task', attachmentId: wrap('4') });
        await call(client, 'activity', { op: 'delete', entry: wrap('55') });
      });

      const paths = dataRequests().map((seen) => seen.url.pathname).filter((path) => path.startsWith('/api/v1'));
      assert.ok(paths.length >= 7, paths.join(' '));

      for (const path of paths) assert.match(path, SAFE_PATH, `${path} carries padding`);
    }),
    params(20),
  );
});

holds('PATH-5', 'an attachment id must be digits before it reaches the path: "1.5", "1e3", "0x10", "Infinity", "-1", "0" and "" are refused for download and delete with no request (src/tools/attachments.ts)', async () => {
  const bad = ['1.5', '1e3', '0x10', 'Infinity', '-1', '0', '00', '1_0', '٣'];

  for (const op of ['download', 'delete']) {
    for (const id of bad) {
      await scene();
      const outcome = await withClient((client) => call(client, 'attachments', { op, type: 'task', attachmentId: id }));
      assert.ok(outcome.isError, `${op} ${id}: ${outcome.text}`);
      assert.deepEqual(dataRequests().map(summary), [], `${op} attachmentId=${id} reached the network`);
    }
  }

  await scene();
  await withClient((client) => call(client, 'attachments', { op: 'download', type: 'task', attachmentId: ' 4 ' }));
  assert.equal(dataRequests().at(0)?.url.pathname, '/api/v1/tasks/attachments/4');
});

holds('SPR-3', 'the sprint-clear words are for writes: work list sprint=none filters the backlog (milestone=null), and sprints get, stats, review and close_preview refuse them with no request and say a sprint of that name is reachable by id only', async () => {
  const word = padded(fc.oneof(casing('none'), casing('null'), casing('remove')));

  await fc.assert(
    fc.asyncProperty(word, fc.constantFrom('get', 'stats', 'review', 'close_preview'), fc.constantFrom<string | undefined>(undefined, 'demo'), async (clear, op, project) => {
      await scene();

      await withClient(async (client) => {
        await call(client, 'work', { op: 'list', type: 'task', project: 'demo', sprint: clear });
        const list = dataRequests().find((seen) => seen.url.pathname.endsWith('/tasks'));
        assert.equal(list?.url.searchParams.get('milestone'), 'null', `work list sprint=${JSON.stringify(clear)} -> ${list ? summary(list) : 'no request'}`);
        net.seen = [];
        const outcome = await call(client, 'sprints', project === undefined ? { op, sprint: clear } : { op, sprint: clear, project });
        assert.ok(outcome.isError, `${op} ${JSON.stringify(clear)}: ${outcome.text}`);
        assert.match(outcome.text, /numeric id/);
        assert.deepEqual(dataRequests().map(summary), []);
      });
    }),
    params(60),
  );
});

const INJECTED = 'a\nINJECTED';

async function leaks(): Promise<Map<string, boolean>> {
  const marked = { full_name: INJECTED, username: INJECTED, full_name_display: INJECTED, name: INJECTED, subject: INJECTED, slug: INJECTED };
  await scene((target) => {
    target.users = [{ id: ME, ...marked }, { id: 8, ...marked }];
    target.sprints = [{ id: 70, ...marked, closed: false }];
    target.override = (seen) => {
      const path = seen.url.pathname.slice('/api/v1'.length);

      if (seen.method !== 'GET') return undefined;

      if (path === '/projects') return ok([{ id: 1, ...marked }]);

      if (/^\/(issues|userstories|tasks|epics)$/.test(path)) return ok([{ ...workItem(1), ...marked, status_extra_info: marked, milestone_name: INJECTED, assigned_to_extra_info: marked, priority_extra_info: marked }]);

      if (path.startsWith('/history/')) return ok([{ id: 'c1', comment: INJECTED, created_at: '2026-01-01', user: marked }]);

      if (/^\/[a-z]+\/attachments$/.test(path)) return ok([{ id: 4, ...marked }]);

      if (path === '/wiki') return ok([{ id: 3, ...marked, owner: ME, version: 1 }]);

      if (path === '/activity/summary') {
        return ok({
          view: 'week',
          period: { label: 'w', start: '2026-01-01', end: '2026-01-07', sprint_id: null },
          prev: null,
          next: null,
          rows: [{ user: { id: 8, name: INJECTED }, member: true, total: 0, overtime: 0, by_kind: {} }, { user: { id: 9, name: INJECTED }, member: true, total: 5, overtime: 0, by_kind: {} }],
        });
      }

      if (path === '/activity/today') {
        return ok({ today: '2026-01-02', can_log: true, mine: [{ id: 1, date: '2026-01-02', minutes: 5, place: 'onsite', overtime: false, kind: 'meetings', title: INJECTED, task: null, issue: null }], tasks: [], issues: [] });
      }

      return undefined;
    };
  });

  const found = new Map<string, boolean>();

  const probes: Array<[string, Obj]> = [
    ['projects', { op: 'list' }],
    ['work', { op: 'list', type: 'task', project: 'demo' }],
    ['work', { op: 'list', type: 'story', project: 'demo' }],
    ['sprints', { op: 'list', project: 'demo' }],
    ['sprints', { op: 'review', sprint: '70' }],
    ['comments', { op: 'list', type: 'task', item: 5 }],
    ['attachments', { op: 'list', type: 'task', item: 5 }],
    ['wiki', { op: 'list', project: 'demo' }],
    ['activity', { op: 'summary', project: 'demo' }],
    ['activity', { op: 'today', project: 'demo' }],
  ];

  await withClient(async (client) => {
    for (const [tool, args] of probes) {
      const outcome = await call(client, tool, args);
      const key = `${tool} ${String(args.op)}`;
      found.set(key, found.get(key) === true || outcome.text.split('\n').some((line) => line.startsWith('INJECTED')));
    }
  });

  return found;
}

holds('FMT-3', 'a newline inside a name, subject, slug, or comment never starts a new row in projects, work, sprints list, comments, attachments, wiki list, or activity today', async () => {
  const found = await leaks();
  const leaking = [...found].flatMap(([name, leaked]) => (leaked && name !== 'sprints review' && name !== 'activity summary' ? [name] : []));
  assert.deepEqual(leaking, []);
  assert.equal(found.size, 9);
});

holds('FMT-4', 'a newline in a member name never starts a row in sprints review or in the idle members of activity summary (src/format.ts listing)', async () => {
  const found = await leaks();
  assert.deepEqual(['sprints review', 'activity summary'].filter((name) => found.get(name)), []);
});

const WORK_KINDS = ['issue', 'story', 'task', 'epic'] as const;

type WorkKind = (typeof WORK_KINDS)[number];

const SUPPORTED: Record<WorkKind, string[]> = {
  issue: ['subject', 'description', 'status', 'assignee', 'sprint', 'tags', 'priority', 'severity', 'issueType', 'blocked', 'blockedNote', 'dueDate'],
  story: ['subject', 'description', 'status', 'assignee', 'sprint', 'tags', 'points', 'blocked', 'blockedNote', 'dueDate'],
  task: ['subject', 'description', 'status', 'assignee', 'sprint', 'tags', 'parent', 'points', 'priority', 'blocked', 'blockedNote', 'dueDate'],
  epic: ['subject', 'description', 'status', 'assignee', 'tags', 'color', 'blocked', 'blockedNote'],
};

const COLLECTION_OF: Record<WorkKind, string> = { issue: 'issues', story: 'userstories', task: 'tasks', epic: 'epics' };

const STATUS_NAMES: Record<WorkKind, string[]> = { issue: ['New', 'Closed'], story: ['New', 'Done'], task: ['New', 'Done'], epic: ['New', 'Done'] };

interface Fields {
  subject?: string;
  description?: string;
  status?: string;
  assignee?: string | string[];
  sprint?: number | string;
  tags?: string[];
  priority?: string;
  severity?: string;
  issueType?: string;
  points?: number | string;
  parent?: number | string;
  blocked?: boolean;
  blockedNote?: string;
  dueDate?: string;
  color?: string;
}

const fieldArbitraries = (kind: WorkKind) => ({
  subject: fc.constantFrom('S1', 'S two'),
  description: fc.constantFrom('d', 'long text'),
  status: fc.constantFrom(...STATUS_NAMES[kind]),
  assignee: fc.constantFrom<string | string[]>('me', '8', ['me'], ['me', '8'], []),
  sprint: fc.constantFrom<number | string>(77, '88', 'none', 'Cur'),
  tags: fc.constantFrom<string[]>([], ['a', 'b']),
  priority: fc.constantFrom('Low', 'High'),
  severity: fc.constantFrom('Minor', 'Critical'),
  issueType: fc.constantFrom('Bug', 'Idea'),
  points: fc.constantFrom<number | string>(3, '?'),
  parent: fc.constantFrom<number | string>(11, '#11'),
  blocked: fc.boolean(),
  blockedNote: fc.constantFrom('why'),
  dueDate: fc.constantFrom('2026-12-31', 'none'),
  color: fc.constantFrom('#fff', '#A1b2C3'),
});

const memberIds = (value: string): number => (value === 'me' ? ME : Number(value));

function expectedWrites(kind: WorkKind, mode: 'create' | 'update', fields: Fields): string[] | 'refused' {
  if (Object.keys(fields).some((key) => !SUPPORTED[kind].includes(key))) return 'refused';
  const assignees = Array.isArray(fields.assignee) ? fields.assignee : undefined;

  if (assignees && assignees.length > 1 && kind !== 'story') return 'refused';
  const body: Obj = {};

  const copy = (key: keyof Fields, target: string): void => {
    const value = fields[key];

    if (value !== undefined) body[target] = value;
  };

  copy('subject', 'subject');
  copy('description', 'description');
  copy('tags', 'tags');
  copy('color', 'color');
  copy('blocked', 'is_blocked');
  copy('blockedNote', 'blocked_note');

  if (fields.points !== undefined && kind === 'story') body.points = { 1: fields.points === 3 ? 2 : 3 };

  if (fields.status !== undefined) body.status = STATUS_NAMES[kind].indexOf(fields.status) + 1;

  if (fields.priority !== undefined && kind === 'issue') body.priority = ['Low', 'High'].indexOf(fields.priority) + 1;

  if (fields.severity !== undefined) body.severity = ['Minor', 'Critical'].indexOf(fields.severity) + 1;

  if (fields.issueType !== undefined) body.type = ['Bug', 'Idea'].indexOf(fields.issueType) + 1;

  if (fields.assignee !== undefined) {
    const ids = (assignees ?? [fields.assignee as string]).map(memberIds);
    body.assigned_to = ids[0] ?? null;

    if (kind === 'story') body.assigned_users = ids;
  }

  if (fields.dueDate !== undefined) body.due_date = fields.dueDate === 'none' ? null : fields.dueDate;

  if (fields.sprint !== undefined) body.milestone = fields.sprint === 'none' ? null : (fields.sprint === 'Cur' ? 70 : Number(fields.sprint));
  else if (mode === 'create' && (kind === 'story' || kind === 'task')) body.milestone = 70;

  if (kind === 'task' && fields.parent !== undefined) body.user_story = 11;
  const posts: string[] = [];
  const addons: string[] = [];

  if (kind === 'task' && fields.points !== undefined) addons.push(`POST /task-points ${JSON.stringify({ task: mode === 'create' ? 900 : 5, value: fields.points })}`);

  if (kind === 'task' && fields.priority !== undefined) addons.push(`POST /task-priority ${JSON.stringify({ task: mode === 'create' ? 900 : 5, priority: ['Low', 'High'].indexOf(fields.priority) + 1 })}`);

  if (mode === 'create') {
    posts.push(`POST /${COLLECTION_OF[kind]} ${JSON.stringify({ ...body, project: 1 })}`);
  } else if (Object.keys(body).length > 0) {
    posts.push(`PATCH /${COLLECTION_OF[kind]}/5 ${JSON.stringify({ ...body, version: 1 })}`);
  } else if (addons.length === 0) {
    return 'refused';
  }

  return [...posts, ...addons];
}

const canonical = (line: string): string => {
  const split = line.indexOf(' {');

  if (split < 0) return line;
  const sorted = Object.entries(JSON.parse(line.slice(split + 1)) as Obj).sort(([left], [right]) => left.localeCompare(right));

  return `${line.slice(0, split)} ${JSON.stringify(Object.fromEntries(sorted))}`;
};

holds('PAY-1', 'create and update send exactly the documented body for each work type: unsupported fields are refused with no write, supported ones map to the right keys, stories get assigned_users, tasks get points and priority as add-on POSTs, only stories and tasks default to the current sprint (src/tools/work.ts buildPayload)', async () => {
  const input = fc.constantFrom(...WORK_KINDS).chain((kind) => fc.tuple(
    fc.constant(kind),
    fc.constantFrom<'create' | 'update'>('create', 'update'),
    fc.oneof(
      { weight: 3, arbitrary: fc.record(fieldArbitraries(kind), { requiredKeys: [] }).map((record): Fields => Object.fromEntries(Object.entries(record).filter(([key]) => SUPPORTED[kind].includes(key)))) },
      { weight: 1, arbitrary: fc.record(fieldArbitraries(kind), { requiredKeys: [] }) },
    ),
  ));

  await fc.assert(
    fc.asyncProperty(input, async ([kind, mode, generated]) => {
      const fields: Fields = mode === 'create' ? { subject: 'S1', ...generated } : generated;

      if (mode === 'create' && kind === 'task') fields.parent = generated.parent ?? 11;
      await scene();
      const args = Object.fromEntries([['op', mode], ['type', kind], mode === 'create' ? ['project', 'demo'] : ['item', 5], ...Object.entries(fields).filter(([, value]) => value !== undefined)]);
      const outcome = await withClient((client) => call(client, 'work', args));
      const expected = expectedWrites(kind, mode, fields);

      if (expected === 'refused') {
        assert.ok(outcome.isError, `${JSON.stringify(args)} should be refused: ${outcome.text}`);
        assert.deepEqual(writes().map(summary), []);
      } else {
        assert.ok(!outcome.isError, `${JSON.stringify(args)}: ${outcome.text}`);
        assert.deepEqual(writes().map((seen) => canonical(summary(seen))), expected.map(canonical));
      }
    }),
    params(200),
  );

  const sample = {
    subject: 'S', description: 'd', status: 'New', assignee: 'me', sprint: 77, tags: ['a'], priority: 'High', severity: 'Minor', issueType: 'Bug',
    points: 3, parent: 11, blocked: true, blockedNote: 'why', dueDate: '2026-12-31', color: '#fff',
  } satisfies Obj;

  for (const kind of WORK_KINDS) {
    for (const [key, value] of Object.entries(sample)) {
      if (SUPPORTED[kind].includes(key)) continue;
      await scene();
      const given: Obj = kind === 'task' ? { subject: 'S1', parent: 11, [key]: value } : { subject: 'S1', [key]: value };
      const created = await withClient((client) => call(client, 'work', { op: 'create', type: kind, project: 'demo', ...given }));
      const updated = await withClient((client) => call(client, 'work', { op: 'update', type: kind, item: 5, [key]: value }));
      assert.ok(created.isError && updated.isError, `${kind} accepted unsupported ${key}`);
      assert.deepEqual(writes().map(summary), [], `${kind} ${key} reached the network`);
    }
  }
});

holds('PAY-4', 'an argument the work tool accepts is applied: epics take color (#rgb or #rrggbb) on create, batch create and update; a malformed color, or color on another type, is refused with no write (src/tools/work.ts)', async () => {
  const color = pick('#fff', '#A1b2C3', '#000000');

  await fc.assert(
    fc.asyncProperty(color, async (value) => {
      await scene();

      await withClient(async (client) => {
        const created = await call(client, 'work', { op: 'create', type: 'epic', project: 'demo', subject: 'E', color: value });
        assert.ok(!created.isError, created.text);
        const updated = await call(client, 'work', { op: 'update', type: 'epic', item: 5, color: value });
        assert.ok(!updated.isError, updated.text);
        const batch = await call(client, 'work', { op: 'create', type: 'epic', project: 'demo', items: [{ subject: 'B', color: value }] });
        assert.ok(!batch.isError, batch.text);
      });

      assert.deepEqual(writes().map((seen) => seen.body?.color), [value, value, value]);
    }),
    params(30),
  );

  for (const [type, extra, bad] of [['epic', {}, 'red'], ['epic', {}, '#12'], ['epic', {}, '#ggg'], ['epic', {}, '#1234567'], ['epic', {}, ''], ['task', { parent: 11 }, '#fff'], ['story', {}, '#fff'], ['issue', {}, '#fff']] as const) {
    await scene();
    const outcome = await withClient((client) => call(client, 'work', { op: 'create', type, project: 'demo', subject: 'E', color: bad, ...extra }));
    assert.ok(outcome.isError, `${type} color=${JSON.stringify(bad)}: ${outcome.text}`);
    assert.deepEqual(writes().map(summary), []);
  }
});

holds('PAY-2', 'batch create keeps going after a bad item, sends no write for it, and reports created + failed = submitted (src/tools/work.ts create items)', async () => {
  const item = fc.record({ subject: fc.constantFrom<string | undefined>('ok', undefined), status: fc.constantFrom('New', 'Nope', undefined) }, { requiredKeys: [] });
  await fc.assert(
    fc.asyncProperty(fc.constantFrom('story', 'issue', 'task'), fc.array(item, { minLength: 1, maxLength: 6 }), async (kind, items) => {
      await scene();
      const submitted = items.map((entry) => Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined)));
      const valid = items.filter((entry) => entry.subject === 'ok' && entry.status !== 'Nope').length;
      const outcome = await withClient((client) => call(client, 'work', { op: 'create', type: kind, project: 'demo', parent: 11, items: submitted }));
      const created = writes().filter((seen) => seen.url.pathname.endsWith(`/${COLLECTION_OF[kind]}`));
      assert.equal(created.length, valid, outcome.text);

      if (valid === 0) {
        assert.ok(outcome.isError);
        assert.match(outcome.text, new RegExp(`All ${items.length} .* failed`));
      } else {
        assert.match(outcome.text, new RegExp(`^Batch created ${valid} .* \\(${items.length - valid} failed\\)`));
      }
    }),
    params(),
  );
});

holds('PAY-3', 'when the task is created but a points or priority add-on POST fails, create reports success plus a warning naming the failed add-on; in a batch the item counts as created (src/tools/work.ts)', async () => {
  for (const [failing, named] of [[['POST /task-points'], ['points']], [['POST /task-priority'], ['priority']], [['POST /task-points', 'POST /task-priority'], ['points', 'priority']]] as const) {
    await scene((target) => { for (const route of failing) target.failing.add(route); });
    const single = await withClient((client) => call(client, 'work', { op: 'create', type: 'task', project: 'demo', subject: 'T', parent: 11, points: 3, priority: 'High' }));
    assert.ok(!single.isError, single.text);
    assert.match(single.text, /^Created task:/);
    assert.match(single.text, /Warning: .*not saved/);

    for (const word of ['points', 'priority']) assert.equal(new RegExp(`${word} \\(POST`).test(single.text), named.includes(word as never), `${word} in ${single.text}`);
    assert.equal(writes().filter((seen) => seen.url.pathname.endsWith('/tasks')).length, 1);
    assert.equal(writes().length, 3, 'both add-ons are attempted');

    await scene((target) => { for (const route of failing) target.failing.add(route); });
    const batch = await withClient((client) => call(client, 'work', { op: 'create', type: 'task', project: 'demo', parent: 11, items: [{ subject: 'T', points: 3, priority: 'High' }, { subject: 'U' }] }));
    assert.ok(!batch.isError, batch.text);
    assert.match(batch.text, /^Batch created 2 tasks \(0 failed\)/);
    assert.match(batch.text, /Warnings:\n- T: task created, but .*not saved/);
    assert.ok(!batch.text.includes('- U: task created'), batch.text);
  }
});

holds('ACT-1', 'activity log sends exactly one target: a task or issue id with an empty title for kind tasks, or a non-empty trimmed title with no task or issue for other kinds; anything else is refused before any write (src/tools/activity.ts draftTarget, entryBody)', async () => {
  const input = fc.record({
    kind: fc.constantFrom<string | undefined>(undefined, 'tasks', 'learning', 'meetings'),
    task: fc.constantFrom<string | undefined>(undefined, '5', '#5'),
    issue: fc.constantFrom<string | undefined>(undefined, '6'),
    title: fc.constantFrom<string | undefined>(undefined, '', '  ', ' work '),
    minutes: fc.constantFrom(5, 7.5),
  }, { requiredKeys: [] });

  await fc.assert(
    fc.asyncProperty(input, async (given) => {

      await scene();
      const args = Object.fromEntries([['op', 'log'], ['project', 'demo'], ['minutes', 5], ...Object.entries(given).filter(([, value]) => value !== undefined)]);
      const outcome = await withClient((client) => call(client, 'activity', args));
      const kind = given.kind ?? (given.task !== undefined || given.issue !== undefined ? 'tasks' : undefined);
      const title = given.title?.trim() ?? '';
      let expected: Obj | null = null;

      if (given.minutes === 7.5) expected = null;
      else if (kind === 'tasks' && !given.title && (given.task === undefined) !== (given.issue === undefined)) {
        expected = { task: given.task === undefined ? null : 5, issue: given.issue === undefined ? null : 6, title: '', kind: 'tasks' };
      } else if (kind !== undefined && kind !== 'tasks' && given.task === undefined && given.issue === undefined && title !== '') {
        expected = { task: null, issue: null, title, kind };
      }

      const posted = writes();

      if (expected === null) {
        assert.ok(outcome.isError, JSON.stringify(args));
        assert.deepEqual(posted.map(summary), []);
      } else {
        assert.ok(!outcome.isError, `${JSON.stringify(args)}: ${outcome.text}`);
        assert.equal(posted.length, 1);
        assert.deepEqual(posted[0].body, { project: 1, minutes: 5, place: 'onsite', overtime: false, ...expected });
      }
    }),
    params(300),
  );
});

holds('ATT-1', 'attachment download fetches only http(s) URLs whose hostname equals the Taiga host and never sends the bearer token (src/tools/attachments.ts download)', async () => {
  const bad = pick('https://evil.test/f', 'ftp://taiga.test/f', 'file:///etc/passwd', 'https://taiga.test.evil.test/f', 'https://taiga.test@evil.test/f', 'javascript:alert(1)', '/media/f');
  await fc.assert(
    fc.asyncProperty(bad, async (url) => {
      await scene((target) => { target.attachmentUrl = url; });
      const outcome = await withClient((client) => call(client, 'attachments', { op: 'download', type: 'task', attachmentId: 4, includeContent: true }));
      assert.ok(outcome.isError, url);
      assert.ok(net.seen.every((seen) => seen.url.hostname === 'taiga.test'), url);
    }),
    params(),
  );

  await scene();
  const good = await withClient((client) => call(client, 'attachments', { op: 'download', type: 'task', attachmentId: 4 }));
  assert.ok(!good.isError, good.text);
  assert.equal(net.seen.at(-1)?.headers.get('authorization'), null);
});

holds('ATT-2', 'the attachment download URL must share the API full origin: scheme, host and port (src/tools/attachments.ts download)', async () => {
  for (const url of ['http://taiga.test:81/f', 'http://taiga.test/f', 'https://taiga.test:8443/f', 'http://taiga.test:443/f']) {
    await scene((target) => { target.attachmentUrl = url; });
    const outcome = await withClient((client) => call(client, 'attachments', { op: 'download', type: 'task', attachmentId: 4 }));
    assert.ok(outcome.isError, `${url} was fetched: ${outcome.text}`);
    assert.ok(net.seen.every((seen) => seen.url.origin === 'https://taiga.test'), `${url} reached ${net.seen.at(-1)?.url.href}`);
  }

  await scene((target) => { target.attachmentUrl = 'https://taiga.test:443/media/a.txt'; });
  const good = await withClient((client) => call(client, 'attachments', { op: 'download', type: 'task', attachmentId: 4 }));
  assert.ok(!good.isError, good.text);
});

async function main(): Promise<void> {
  const only = process.env.INVARIANT_ONLY ? process.env.INVARIANT_ONLY.split(',') : undefined;
  let failed = 0;
  const started = Date.now();

  for (const entry of entries.filter((candidate) => !only || only.includes(candidate.id))) {
    try {
      await entry.run();
      console.error(`  ok       ${entry.id}  ${entry.title}`);
    } catch (error) {
      failed += 1;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`  FAIL     ${entry.id}  ${entry.title}\n           ${message.split('\n').slice(0, 8).join('\n           ')}`);
    }
  }

  Object.defineProperty(globalThis, 'setTimeout', { value: realSetTimeout, configurable: true, writable: true });
  Date.now = realNow;
  globalThis.fetch = realFetch;
  Object.assign(process.env, realEnv);
  console.error(`${entries.length - failed} hold, ${failed} failed (${((Date.now() - started) / 1000).toFixed(1)}s, seed ${SEED})`);
  process.exitCode = failed === 0 ? 0 : 1;
}

await main();
