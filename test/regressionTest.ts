#!/usr/bin/env node

import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { cp, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { mock } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fc from 'fast-check';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type * as ApiModule from '../src/api.js';
import { clearMetadata, del, get, getMetadata, login, patch, post } from '../src/api.js';
import { API_ENDPOINTS } from '../src/constants.js';
import {
  activityItemLine,
  activityLine,
  activityMemberLine,
  assignees,
  attachmentLine,
  commentLine,
  listing,
  pointsSum,
  projectLine,
  sprintLine,
  wikiLine,
  workLine,
} from '../src/format.js';
import { assertSameProject, assertWritable, currentSprintId, isNumericId, resolveItem } from '../src/taiga.js';
import { calculateCompletionPercentage } from '../src/utils.js';
import type { ItemTypeKey, JsonBody, JsonValue, PointsValue, TaigaUser } from '../src/types.js';

const SEED = 20261202;
const ME = 1;

interface Hit {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: http.IncomingHttpHeaders;
  body: JsonBody | null;
}

interface Reply {
  status: number;
  body?: JsonValue | JsonBody;
  headers?: Record<string, string>;
}

interface MediaHit {
  path: string;
  headers: http.IncomingHttpHeaders;
}

type Route = (hit: Hit) => Reply | undefined;

const ok = (body: JsonValue | JsonBody): Reply => ({ status: 200, body });
const fail = (status: number, body: JsonValue | JsonBody): Reply => ({ status, body });

const on = (method: string, target: string | RegExp, respond: (hit: Hit) => Reply): Route => (hit) => {
  const matches = target instanceof RegExp ? target.test(hit.path) : hit.path === target;

  return hit.method === method && matches ? respond(hit) : undefined;
};

const hits: Hit[] = [];
const mediaHits: MediaHit[] = [];
let routes: Route[] = [];
let validToken: string | null = null;
let authCount = 0;
let identity = ME;

const baseRoutes: Route[] = [
  on('GET', '/users/me', () => ok({ id: identity, username: 'me' })),
  on('GET', /\/(userstory-statuses|task-statuses|issue-statuses|epic-statuses|priorities|severities|issue-types)$/, () => ok([{ id: 1, name: 'New' }, { id: 3, name: 'High' }])),
];

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://fake.invalid');
  const chunks: Buffer[] = [];

  for await (const chunk of req) {
    chunks.push(chunk);
  }

  const raw = Buffer.concat(chunks).toString('utf8');
  const route = url.pathname.replace(/^\/api\/v1/, '');

  const send = (reply: Reply): void => {
    res.writeHead(reply.status, { 'Content-Type': 'application/json', ...reply.headers });
    res.end(reply.body === undefined ? undefined : JSON.stringify(reply.body));
  };

  if (url.pathname.startsWith('/media/')) {
    mediaHits.push({ path: url.pathname, headers: req.headers });

    if (url.pathname === '/media/redirect') {
      res.writeHead(302, { Location: `http://127.0.0.1:${(server.address() as AddressInfo).port}/media/target` });
      res.end();
    } else {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('attachment-file-content');
    }

    return;
  }

  if (route === '/auth' && req.method === 'POST') {
    authCount += 1;
    validToken = `tok-${authCount}`;
    send(ok({ auth_token: validToken, id: ME, username: 'me' }));

    return;
  }

  if (req.headers.authorization !== `Bearer ${validToken}`) {
    send(fail(401, { _error_message: 'token revoked' }));

    return;
  }

  const hit: Hit = {
    method: req.method ?? 'GET',
    path: route,
    query: Object.fromEntries(url.searchParams.entries()),
    headers: req.headers,
    body: raw ? JSON.parse(raw) : null,
  };

  hits.push(hit);

  for (const candidate of [...routes, ...baseRoutes]) {
    const reply = candidate(hit);

    if (reply) {
      send(reply);

      return;
    }
  }

  send(fail(404, { _error_message: `no fake route for ${hit.method} ${hit.path}` }));
});

await new Promise<void>((resolve) => {
  server.listen(0, '127.0.0.1', resolve);
});

const address = server.address() as AddressInfo;
const apiUrl = `http://127.0.0.1:${address.port}/api/v1`;

process.env['TAIGA_API_URL'] = apiUrl;

process.env['TAIGA_USERNAME'] = 'tester';

process.env['TAIGA_PASSWORD'] = 'secret';

delete process.env['TAIGA_READONLY'];

delete process.env['TAIGA_TOOLS'];

function reset(...next: Route[]): void {
  hits.length = 0;
  mediaHits.length = 0;
  routes = next;
  identity = ME;
  clearMetadata();
}

const writes = (): Hit[] => hits.filter((hit) => hit.method !== 'GET');

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const serverEntry = path.join(root, 'dist', 'src', 'index.js');

function stdioTransport(entry: string, cwd: string): StdioClientTransport {
  return new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    cwd,
    env: {
      ...process.env,
      TAIGA_API_URL: apiUrl,
      TAIGA_USERNAME: 'tester',
      TAIGA_PASSWORD: 'secret',
      TAIGA_READONLY: '',
      TAIGA_TOOLS: '',
    },
    stderr: 'pipe',
  });
}

const client = new Client({ name: 'regression-test', version: '1.0.0' });

await client.connect(stdioTransport(serverEntry, root));

interface ToolReply {
  error: boolean;
  text: string;
}

async function call(name: string, args: JsonBody): Promise<ToolReply> {
  const result = await client.callTool({ name, arguments: args });
  const blocks = Array.isArray(result.content) ? result.content : [];
  const [first] = blocks;

  return { error: result.isError === true, text: first?.type === 'text' ? first.text : '' };
}

let failed = 0;
let passed = 0;

async function check(name: string, fn: () => Promise<void>): Promise<void> {
  const started = Date.now();

  try {
    await fn();
    passed += 1;
    console.error(`  ok   ${name} (${Date.now() - started}ms)`);
  } catch (error) {
    failed += 1;
    const cause = error instanceof Error && error.cause instanceof Error ? `\nCaused by: ${error.cause.message}` : '';
    const message = `${error instanceof Error ? error.message : String(error)}${cause}`;
    console.error(`  FAIL ${name}\n       ${message.split('\n').join('\n       ')}`);
  }
}

async function holds<Args extends unknown[]>(runs: number, property: fc.IAsyncProperty<Args>): Promise<void> {
  await fc.assert(property, { seed: SEED, numRuns: runs, verbose: 1 });
}

const ITEM_PATHS = {
  issue: '/issues',
  user_story: '/userstories',
  task: '/tasks',
  epic: '/epics',
  wiki: '/wiki',
} satisfies Record<ItemTypeKey, string>;

const itemKeyArb = fc.constantFrom<ItemTypeKey[]>('issue', 'user_story', 'task', 'epic');

type Identifier =
  | { form: 'id'; n: number; raw: string | number }
  | { form: 'ref'; n: number; raw: string };

const identifierArb: fc.Arbitrary<Identifier> = fc.oneof(
  fc.tuple(fc.nat(100000), fc.constantFrom('', ' ', '  ')).map(([n, pad]): Identifier => ({ form: 'id', n, raw: `${pad}${n}${pad}` })),
  fc.nat(100000).map((n): Identifier => ({ form: 'id', n, raw: n })),
  fc.nat(100000).map((n): Identifier => ({ form: 'ref', n, raw: `#${n}` })),
);

await check('028e00b: a bare numeric item is always an id and #n is always a reference, never retried as the other', async () => {
  await holds(150, fc.asyncProperty(itemKeyArb, identifierArb, fc.boolean(), async (type, id, found) => {
    const base = ITEM_PATHS[type];
    const target = id.form === 'id' ? `${base}/${id.n}` : `${base}/by_ref`;
    reset(
      on('GET', target, () => (found ? ok({ id: id.n }) : fail(404, { _error_message: 'not found' }))),
      on('GET', id.form === 'id' ? `${base}/by_ref` : new RegExp(`^${base}/\\d+$`), () => ok({ id: 987654321 })),
    );

    let resolved: number | null = null;
    let message = '';

    try {
      resolved = (await resolveItem(type, id.raw, 1)).id;
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    assert.equal(hits.length, 1, `expected exactly one lookup, saw ${JSON.stringify(hits)}`);
    assert.equal(hits[0]?.path, target);

    if (id.form === 'ref') {
      assert.deepEqual(hits[0]?.query, { ref: String(id.n), project: '1' });
    }

    if (found) {
      assert.equal(resolved, id.n);
    } else {
      assert.match(message, /HTTP 404/);
    }
  }));
});

const projectArb = fc.constantFrom<(number | null)[]>(1, 2, null);

function withProject(record: JsonBody, project: number | null): JsonBody {
  const copy: JsonBody = { ...record };

  if (project !== null) copy.project = project;

  return copy;
}

await check('27e0897: assertSameProject accepts only a reported project equal to the expected one (undefined === undefined must fail)', async () => {
  const optionalIdArb = fc.option(fc.integer({ min: 0, max: 5 }), { nil: undefined });
  const nullableIdArb = fc.oneof(optionalIdArb, fc.constant(null));

  await holds(300, fc.asyncProperty(nullableIdArb, nullableIdArb, async (project, expected) => {
    const accepted = project !== undefined && project !== null && project === expected;
    let threw = false;

    try {
      assertSameProject({ project }, expected, 'thing');
    } catch (error) {
      threw = true;
      assert.match(error instanceof Error ? error.message : '', /Refusing to use thing/);
    }

    assert.equal(threw, !accepted, `project=${String(project)} expected=${String(expected)}`);
  }));
});

type ContainmentFlow = 'link' | 'unlink' | 'task-create' | 'task-update';

await check('27e0897: link, unlink and a task parent only reach a target in the same project; a missing project fails closed', async () => {
  const flowArb = fc.constantFrom<ContainmentFlow[]>('link', 'unlink', 'task-create', 'task-update');

  await holds(60, fc.asyncProperty(flowArb, projectArb, projectArb, fc.constantFrom('7', '#7'), async (flow, ownerProject, targetProject, ident) => {
    const isTask = flow === 'task-create' || flow === 'task-update';
    const itemProject = isTask ? 1 : ownerProject;
    const lookups = ident === '#7' ? /^\/(userstories|epics)\/by_ref$/ : /^\/(userstories|epics)\/7$/;
    const itemRecord = withProject({ id: 5, ref: 5, subject: 'item', owner: ME, version: 1 }, 1);
    const targetRecord = (id: number): JsonBody => withProject({ id, ref: id, subject: 'target', owner: ME, version: 1 }, targetProject);

    reset(
      on('GET', '/tasks/5', () => ok(itemRecord)),
      on('GET', '/milestones', () => ok([])),
      on('GET', lookups, (hit) => ok(hit.path.startsWith('/epics') ? targetRecord(9) : (isTask ? targetRecord(7) : withProject({ id: 7, ref: 7, subject: 'story', owner: ME }, itemProject)))),
      on('GET', '/epics/9', () => ok(targetRecord(9))),
      on('GET', '/userstories/7', () => ok(isTask ? targetRecord(7) : withProject({ id: 7, ref: 7, subject: 'story', owner: ME }, itemProject))),
      on('POST', /^\/(tasks|epics\/9\/related_userstories)$/, () => ok({ id: 50, ref: 50, subject: 'made', project: 1 })),
      on('PATCH', '/tasks/5', () => ok({ ...itemRecord, version: 2 })),
      on('DELETE', '/epics/9/related_userstories/7', () => ({ status: 204 })),
    );

    let reply: ToolReply;

    if (flow === 'link' || flow === 'unlink') {
      reply = await call('work', { op: flow, type: 'story', item: '7', parent: '9' });
    } else if (flow === 'task-create') {
      reply = await call('work', { op: 'create', type: 'task', project: '1', subject: 'child', parent: ident });
    } else {
      reply = await call('work', { op: 'update', type: 'task', item: '5', parent: ident });
    }

    const expectedProject = isTask ? 1 : itemProject;
    const allowed = targetProject !== null && expectedProject !== null && targetProject === expectedProject;
    const sent = writes();

    assert.equal(reply.error, !allowed, `${flow} story=${String(itemProject)} target=${String(targetProject)}: ${reply.text}`);
    assert.equal(sent.length, allowed ? 1 : 0, `writes: ${JSON.stringify(sent)}`);

    if (allowed && isTask) {
      assert.equal(sent[0]?.body?.user_story, 7, 'the task parent must reach Taiga, not be dropped');
    }

    if (!allowed) {
      assert.match(reply.text, /Refusing to use/);
    }
  }));
});

await check('27e0897: link and unlink refuse any type but story without touching Taiga', async () => {
  const typeArb = fc.constantFrom('issue', 'task', 'epic');
  const opArb = fc.constantFrom('link', 'unlink');

  await holds(20, fc.asyncProperty(opArb, typeArb, async (op, type) => {
    reset();
    const reply = await call('work', { op, type, item: '7', parent: '9' });

    assert.equal(reply.error, true);
    assert.match(reply.text, /requires type: "story"/);
    assert.equal(hits.length, 0, 'the guard must reject before any request');
  }));
});

type Own = { owner: number | null; assigned_to: number | null; assigned_users: number[] };

const ownArb: fc.Arbitrary<Own> = fc.record({
  owner: fc.constantFrom<(number | null)[]>(ME, 2, 3, null),
  assigned_to: fc.constantFrom<(number | null)[]>(null, ME, 2),
  assigned_users: fc.constantFrom<number[][]>([], [ME], [2], [2, ME]),
});

const updatable = (own: Own): boolean => own.owner !== null && (own.owner === ME || own.assigned_to === ME || own.assigned_users.includes(ME));

await check('028e00b + 27e0897: assertWritable allows the creator, and on update the assignee or a co-assignee; delete is creator-only; no owner is refused', async () => {
  const accessArb = fc.constantFrom<('update' | 'delete')[]>('update', 'delete');
  const ownerlessArb = fc.option(fc.constantFrom(ME, 2, 3), { nil: undefined });

  await holds(300, fc.asyncProperty(ownArb, ownerlessArb, accessArb, async (own, missingOwner, access) => {
    reset();
    const record = missingOwner === undefined ? { assigned_to: own.assigned_to, assigned_users: own.assigned_users } : { ...own, owner: missingOwner };
    const owner = 'owner' in record ? record.owner : undefined;
    const allowed = owner !== undefined && (owner === ME || (access === 'update' && (own.assigned_to === ME || own.assigned_users.includes(ME))));
    let threw = false;

    try {
      await assertWritable(record, 'thing', access);
    } catch (error) {
      threw = true;
      assert.match(error instanceof Error ? error.message : '', /Refusing to (update|delete) thing/);
    }

    assert.equal(threw, !allowed, JSON.stringify({ record, access }));
  }));
});

await check('27e0897 gap: ownerless records are refused before any request leaves the process', async () => {
  reset();
  await assert.rejects(assertWritable({ owner: null, assigned_to: ME }, 'thing', 'update'), /did not report an owner/);
  assert.equal(hits.length, 0);
});

const LATER = '2999-12-31';

const sprintJson = (id: number, start: string | null, finish: string | null, closed: boolean) => ({
  id,
  name: `S${id}`,
  estimated_start: start,
  estimated_finish: finish,
  closed,
});

const batchRoutes = (): Route[] => [
  on('GET', '/milestones', () => ok([
    sprintJson(10, '2001-01-01', LATER, false),
    sprintJson(20, '2000-01-01', '2000-02-01', false),
  ])),
  on('GET', '/userstories/5', () => ok({ id: 5, ref: 5, subject: 'parent story', project: 1, owner: ME })),
  on('POST', /^\/(userstories|tasks)$/, (hit) => ok({ id: 60, ref: 60, subject: String(hit.body?.subject), project: 1 })),
];

await check('27e0897: work.create (batch and single) honours a top-level sprint, "none" included; a per-item sprint still wins; the default is the current sprint', async () => {
  const typeArb = fc.constantFrom('story', 'task');
  const topArb = fc.constantFrom<(string | number | undefined)[]>(undefined, 'none', 'null', 'remove', 'S20', 20, '20', 10);
  const itemSprintArb = fc.constantFrom<(string | number | undefined)[]>(undefined, 'none', 'S20', 10);

  const resolveName = (value: string | number): number | null => {
    const text = String(value).toLowerCase();

    return ['none', 'null', 'remove'].includes(text) ? null : (text === 's20' ? 20 : Number(text));
  };

  await holds(80, fc.asyncProperty(typeArb, fc.boolean(), topArb, fc.array(itemSprintArb, { minLength: 1, maxLength: 3 }), async (type, batch, top, perItem) => {
    reset(...batchRoutes());
    const topSprint = top === undefined ? undefined : resolveName(top);
    const parentArg: JsonBody = type === 'task' ? { parent: '5' } : {};

    let expected: (number | null)[];
    let reply: ToolReply;

    if (batch) {
      const items: JsonValue[] = [];

      for (const [index, sprint] of perItem.entries()) {
        items.push(sprint === undefined ? { subject: `item ${index}` } : { subject: `item ${index}`, sprint });
      }

      expected = perItem.map((sprint) => (sprint === undefined ? (topSprint === undefined ? 10 : topSprint) : resolveName(sprint)));
      const args: JsonBody = { op: 'create', type, project: '1', items, ...parentArg };

      if (top !== undefined) args.sprint = top;

      reply = await call('work', args);
    } else {
      expected = [topSprint === undefined ? 10 : topSprint];
      const args: JsonBody = { op: 'create', type, project: '1', subject: 'solo', ...parentArg };

      if (top !== undefined) args.sprint = top;

      reply = await call('work', args);
    }

    assert.equal(reply.error, false, reply.text);
    const created = writes().filter((hit) => hit.method === 'POST' && hit.path !== '/task-points' && hit.path !== '/task-priority');

    assert.deepEqual(created.map((hit) => hit.body?.milestone), expected, `top=${String(top)} perItem=${JSON.stringify(perItem)}`);
  }));
});

const nowIso = (ms: number): string => new Date(ms).toISOString();

const localDate = (ms: number, zone: string): string => new Intl.DateTimeFormat('en-CA', {
  timeZone: zone,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
}).format(new Date(ms));

const shiftDays = (day: string, days: number): string => nowIso(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).slice(0, 10);

interface SprintSpec {
  start: number | null;
  length: number | null;
  closed: boolean;
}

const sprintSpecArb: fc.Arbitrary<SprintSpec> = fc.record({
  start: fc.option(fc.integer({ min: -7, max: 4 }), { nil: null }),
  length: fc.option(fc.integer({ min: 0, max: 9 }), { nil: null }),
  closed: fc.boolean(),
});

function expectedSprint(specs: SprintSpec[], today: string): number | null {
  const dated: Array<SprintSpec & { id: number }> = [];

  for (const [index, spec] of specs.entries()) {
    if (!spec.closed) dated.push({ ...spec, id: index + 1 });
  }

  const startOf = (spec: { start: number | null }): string => (spec.start === null ? '' : shiftDays(today, spec.start));
  const latest = (list: typeof dated): number | null => [...list].sort((a, b) => startOf(b).localeCompare(startOf(a)))[0]?.id ?? null;

  const covering = dated.filter((spec) => {
    if (spec.start === null) return false;
    const finish = spec.length === null ? LATER : shiftDays(startOf(spec), spec.length);

    return startOf(spec) <= today && today <= finish;
  });

  return covering.length > 0 ? latest(covering) : latest(dated);
}

await check('27e0897: currentSprintId is the covering open sprint with the latest start, independent of server order and of the UTC offset', async () => {
  const zoneArb = fc.constantFrom('UTC', 'Pacific/Kiritimati', 'Pacific/Pago_Pago', 'America/Los_Angeles', 'Asia/Kolkata', 'Pacific/Auckland', 'America/St_Johns', 'Europe/Berlin');
  const instantArb = fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2035, 0, 1) });
  const specsArb = fc.uniqueArray(sprintSpecArb, { maxLength: 6, selector: (spec) => spec.start });
  const keysArb = fc.array(fc.nat(), { minLength: 6, maxLength: 6 });
  const realFetch = globalThis.fetch;
  const priorZone = process.env['TZ'];

  try {
    await holds(200, fc.asyncProperty(zoneArb, instantArb, specsArb, keysArb, async (zone, instant, specs, keys) => {
      const today = localDate(instant, zone);

      const sprints = specs.map((spec, index) => {
        const start = spec.start === null ? null : shiftDays(today, spec.start);
        const finish = spec.length === null || start === null ? null : shiftDays(start, spec.length);

        return sprintJson(index + 1, start, finish, spec.closed);
      });

      const orders = [sprints, [...sprints].reverse(), sprints.map((sprint, index) => ({ sprint, key: keys[index] ?? 0 })).sort((a, b) => a.key - b.key).map((entry) => entry.sprint)];

      globalThis.fetch = async (input) => {
        const url = String(input);

        if (url.endsWith('/auth')) {
          return Response.json({ auth_token: 't', id: ME });
        }

        return Response.json(orders[served] ?? []);
      };

      let served = 0;
      process.env['TZ'] = zone;
      mock.timers.enable({ apis: ['Date'], now: instant });

      try {
        for (served = 0; served < orders.length; served += 1) {
          const chosen = await currentSprintId(1);

          assert.equal(chosen, expectedSprint(specs, today), `zone=${zone} now=${nowIso(instant)} today=${today} order=${served} sprints=${JSON.stringify(sprints)}`);
        }
      } finally {
        mock.timers.reset();
      }
    }));
  } finally {
    globalThis.fetch = realFetch;

    if (priorZone === undefined) {
      delete process.env['TZ'];
    } else {
      process.env['TZ'] = priorZone;
    }

    await login('tester', 'secret');
  }
});

type Command =
  | { kind: 'read'; key: number }
  | { kind: 'switch' }
  | { kind: 'login' }
  | { kind: 'revoke' };

await check('27e0897: every login, including a silent re-login after a 401, clears the metadata cache (model-based)', async () => {
  const commandArb: fc.Arbitrary<Command> = fc.oneof(
    fc.constantFrom(0, 1).map((key): Command => ({ kind: 'read', key })),
    fc.constant<Command>({ kind: 'switch' }),
    fc.constant<Command>({ kind: 'login' }),
    fc.constant<Command>({ kind: 'revoke' }),
  );

  await holds(150, fc.asyncProperty(fc.array(commandArb, { minLength: 2, maxLength: 14 }), async (commands) => {
    reset(on('GET', '/users/me', () => ok({ id: identity, username: 'me' })));
    await login('tester', 'secret');
    const cached = new Map<number, number>();
    let revoked = false;

    for (const command of commands) {
      if (command.kind === 'switch') {
        identity += 1;
      } else if (command.kind === 'login') {
        await login('tester', 'secret');
        cached.clear();
        revoked = false;
      } else if (command.kind === 'revoke') {
        validToken = null;
        revoked = true;
      } else {
        const known = cached.get(command.key);
        const seen = (await getMetadata<TaigaUser>(API_ENDPOINTS.USERS_ME, { k: command.key })).id;

        if (known !== undefined) {
          assert.equal(seen, known, `cache hit for key ${command.key} must stay served`);
        } else {
          if (revoked) {
            cached.clear();
            revoked = false;
          }

          assert.equal(seen, identity, `key ${command.key} was served a stale identity after ${JSON.stringify(commands)}`);
          cached.set(command.key, seen);
        }
      }
    }
  }));
  await login('tester', 'secret');
});

type PatchKind = 'issue' | 'story' | 'task' | 'epic' | 'wiki';

const patchTargets = {
  issue: { path: '/issues/5', args: { op: 'update', type: 'issue', item: '5', subject: 'renamed' } },
  story: { path: '/userstories/5', args: { op: 'update', type: 'story', item: '5', subject: 'renamed' } },
  task: { path: '/tasks/5', args: { op: 'update', type: 'task', item: '5', subject: 'renamed' } },
  epic: { path: '/epics/5', args: { op: 'update', type: 'epic', item: '5', subject: 'renamed' } },
  wiki: { path: '/wiki/5', args: { op: 'update', page: '5', content: 'renamed' } },
} satisfies Record<PatchKind, { path: string; args: JsonBody }>;

await check('9c3ed82: the version-conflict retry re-checks ownership on the refetched record before the second PATCH (work and wiki)', async () => {
  const kindArb = fc.constantFrom<PatchKind[]>('issue', 'story', 'task', 'epic', 'wiki');

  await holds(120, fc.asyncProperty(kindArb, ownArb, async (kind, fresh) => {
    const target = patchTargets[kind];
    let reads = 0;
    let patches = 0;
    const record = (own: Own, version: number): JsonBody => ({ id: 5, ref: 5, slug: 'home', subject: 'x', project: 1, version, ...own });

    reset(
      on('GET', target.path, () => {
        reads += 1;

        return ok(reads === 1 ? record({ owner: ME, assigned_to: null, assigned_users: [] }, 1) : record(fresh, 2));
      }),
      on('PATCH', target.path, () => {
        patches += 1;

        return patches === 1 ? fail(400, { version: ['The version parameter is not valid.'] }) : ok(record(fresh, 3));
      }),
    );

    const reply = await call(kind === 'wiki' ? 'wiki' : 'work', target.args);
    const allowed = updatable(fresh);

    assert.equal(patches, allowed ? 2 : 1, `${kind} fresh=${JSON.stringify(fresh)}: ${reply.text}`);
    assert.equal(reply.error, !allowed, reply.text);

    if (!allowed) {
      assert.match(reply.text, /Refusing to update/);
    }
  }));
});

await check('031a894 + 9c3ed82: task points and priority are posted only after the PATCH succeeds, and re-checked only when the task changed under us', async () => {
  const failureArb = fc.constantFrom(400, 403, 404, 409, 422, 500);

  await holds(40, fc.asyncProperty(failureArb, fc.boolean(), fc.boolean(), async (status, withPoints, withPriority) => {
    const extras: JsonBody = {};

    if (withPoints || !withPriority) extras.points = 5;

    if (withPriority) extras.priority = 'High';

    reset(
      on('GET', '/tasks/5', () => ok({ id: 5, ref: 5, subject: 'x', project: 1, version: 1, owner: ME })),
      on('PATCH', '/tasks/5', () => fail(status, { _error_message: 'refused by taiga' })),
      on('POST', /^\/task-(points|priority)$/, () => ok({})),
    );

    const reply = await call('work', { op: 'update', type: 'task', item: '5', subject: 'renamed', ...extras });

    assert.equal(reply.error, true, reply.text);
    assert.deepEqual(writes().map((hit) => `${hit.method} ${hit.path}`), ['PATCH /tasks/5'], 'a failing PATCH must leave no add-on writes behind');
  }));

  const versionArb = fc.constantFrom<(number | null)[]>(3, 4, null);

  await holds(120, fc.asyncProperty(versionArb, ownArb, fc.boolean(), fc.boolean(), async (currentVersion, current, withPoints, withPriority) => {
    fc.pre(withPoints || withPriority);
    const extras: JsonBody = {};

    if (withPoints) extras.points = 5;

    if (withPriority) extras.priority = 'High';

    const currentRecord: JsonBody = { id: 5, ref: 5, subject: 'x', project: 1, ...current };

    if (currentVersion !== null) currentRecord.version = currentVersion;

    let reads = 0;

    reset(
      on('GET', '/tasks/5', () => {
        reads += 1;

        return ok(reads === 1 ? { id: 5, ref: 5, subject: 'x', project: 1, version: 2, owner: ME } : currentRecord);
      }),
      on('PATCH', '/tasks/5', () => ok({ id: 5, ref: 5, subject: 'renamed', project: 1, version: 3, owner: ME })),
      on('POST', /^\/task-(points|priority)$/, () => ok({})),
    );

    const reply = await call('work', { op: 'update', type: 'task', item: '5', subject: 'renamed', ...extras });
    const unchanged = currentVersion === 3;
    const allowed = unchanged || updatable(current);
    const sent = writes().map((hit) => `${hit.method} ${hit.path}`);
    const expected = ['PATCH /tasks/5'];

    if (allowed && withPoints) expected.push('POST /task-points');

    if (allowed && withPriority) expected.push('POST /task-priority');

    assert.deepEqual(sent, expected, `version=${String(currentVersion)} current=${JSON.stringify(current)}: ${reply.text}`);
    assert.equal(reply.error, !allowed, reply.text);
  }));
});

await check('cd66ebd + 9b7972f: every tool that offers a delete op declares destructiveHint: true', async () => {
  const { tools } = await client.listTools();

  const deleting = tools.filter((tool) => {
    const properties = tool.inputSchema.properties as Record<string, { enum?: string[] }> | undefined;

    return properties?.['op']?.enum?.includes('delete') === true;
  });

  assert.deepEqual(deleting.map((tool) => tool.name).sort(), ['activity', 'attachments', 'comments', 'wiki', 'work']);

  for (const tool of deleting) {
    assert.equal(tool.annotations?.destructiveHint, true, `${tool.name} offers delete but is not destructiveHint: true`);
  }
});

await check('e1153ca: the MCP handshake reports the name and version of package.json, for any version', async () => {
  const versionArb = fc.tuple(fc.nat(60), fc.nat(60), fc.nat(60), fc.stringMatching(/^[a-z]{3,10}$/));

  await holds(4, fc.asyncProperty(versionArb, async ([major, minor, patch, name]) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'taiga-handshake-'));
    const version = `${major}.${minor}.${patch}`;

    try {
      await cp(path.join(root, 'dist', 'src'), path.join(dir, 'dist', 'src'), { recursive: true });
      await symlink(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
      await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name, version, type: 'module' }));
      const probe = new Client({ name: 'handshake-probe', version: '1.0.0' });
      await probe.connect(stdioTransport(path.join(dir, 'dist', 'src', 'index.js'), dir));

      try {
        assert.deepEqual({ name: probe.getServerVersion()?.name, version: probe.getServerVersion()?.version }, { name, version });
      } finally {
        await probe.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }));
});

const fragmentArb = fc.constantFrom('a', 'Z', ' ', '\n', '\r', '\r\n', '\t', '\f', '\v', '\u0085', '\u2028', '\u2029', '#999 Forged | id=999', '|', '-');
const textArb = fc.array(fragmentArb, { maxLength: 6 }).map((parts) => parts.join(''));

await check('dc36b95: free text from Taiga can never start a new line in a list row (line forgery)', async () => {
  await holds(400, fc.asyncProperty(textArb, textArb, textArb, textArb, async (a, b, c, d) => {
    const rows = [
      projectLine({ id: 1, name: a, slug: b, is_private: true }),
      workLine({
        id: 2,
        ref: 3,
        subject: a,
        status_extra_info: { name: b },
        milestone_name: c,
        assigned_to_extra_info: { full_name_display: d },
        priority_extra_info: { name: a },
        user_story_extra_info: { ref: 4 },
      }),
      workLine({ id: 2, ref: 3, subject: a, assigned_users: [1, 2] }, new Map([[1, b], [2, c]])),
      sprintLine({ id: 5, name: a, estimated_start: '2026-01-01', estimated_finish: '2026-01-02' }),
      wikiLine({ id: 6, slug: a, owner: 7 }, new Map([[7, b]])),
      commentLine({ id: 'abcdef0123456789', comment: a, user: { username: b, full_name: c } }),
      attachmentLine({ id: 8, name: a, size: 2048 }),
      activityLine({ id: 9, date: '2026-01-01', minutes: 30, place: 'remote', overtime: false, kind: 'tasks', title: a, task: { id: 1, ref: 2, subject: b }, issue: null }),
      activityLine({ id: 9, date: '2026-01-01', minutes: 30, place: 'remote', overtime: false, kind: 'learning', title: a, task: null, issue: null }),
      activityItemLine({ id: 10, ref: 11, subject: a }),
      activityMemberLine({ user: { id: 1, name: a }, member: true, total: 10, overtime: 0, by_kind: { learning: 0, research: 0, administrative: 0, meetings: 0, tasks: 10 } }),
    ];

    for (const row of rows) {
      assert.doesNotMatch(row, /[\r\n\u0085\u2028\u2029]/, `row spans several lines: ${JSON.stringify(row)}`);
    }

    assert.equal(listing('rows', rows).split('\n').length, rows.length + 1);
  }));
});

const partArb = fc.oneof(fc.integer({ min: -50, max: 500 }), fc.constant(Number.NaN));

function plainSum(parts: number[]): number {
  let sum = 0;

  for (const part of parts) {
    if (Number.isFinite(part)) sum += part;
  }

  return sum;
}

interface PointsCase {
  value: PointsValue | null | undefined;
  sum: number;
}

interface StatsPoints {
  json: JsonValue;
  sum: number;
}

await check('dc36b95: pointsSum handles number, array, per-role map, null and undefined without ever returning NaN', async () => {
  const pointsCaseArb = fc.oneof(
    fc.integer({ min: -50, max: 500 }).map((n): PointsCase => ({ value: n, sum: n })),
    fc.array(partArb, { maxLength: 6 }).map((parts): PointsCase => ({ value: parts, sum: plainSum(parts) })),
    fc.dictionary(fc.stringMatching(/^[0-9]{1,3}$/), partArb, { maxKeys: 5 }).map((map): PointsCase => ({ value: map, sum: plainSum(Object.values(map)) })),
    fc.constantFrom<(null | undefined)[]>(null, undefined).map((value): PointsCase => ({ value, sum: 0 })),
  );

  await holds(300, fc.asyncProperty(pointsCaseArb, async ({ value, sum }) => {
    const total = pointsSum(value);

    assert.ok(Number.isFinite(total), `pointsSum(${JSON.stringify(value)}) = ${total}`);
    assert.equal(total, sum, JSON.stringify(value));

    const line = workLine({ id: 1, ref: 1, subject: 's', total_points: value });

    assert.doesNotMatch(line, /NaN|undefined/);
    assert.doesNotMatch(sprintLine({ id: 1, closed_points: value, total_points: value }), /NaN|undefined/);
  }));
});

await check('dc36b95: completion percentage is 0, not NaN or Infinity, when nothing is planned', async () => {
  await holds(200, fc.asyncProperty(fc.integer({ min: 0, max: 1000 }), fc.integer({ min: 1, max: 1000 }), async (completed, total) => {
    assert.equal(calculateCompletionPercentage(completed, 0), 0);
    assert.equal(calculateCompletionPercentage(0, 0), 0);
    assert.equal(calculateCompletionPercentage(completed, total), Math.round((completed / total) * 100));
  }));
});

await check('dc36b95: sprint stats on an empty or partly empty sprint print finite percentages', async () => {
  const pointsArb = fc.oneof(
    fc.integer({ min: 0, max: 40 }).map((n): StatsPoints => ({ json: n, sum: n })),
    fc.array(fc.integer({ min: 0, max: 9 }), { maxLength: 4 }).map((list): StatsPoints => ({ json: list, sum: plainSum(list) })),
    fc.dictionary(fc.stringMatching(/^[0-9]{1,2}$/), fc.integer({ min: 0, max: 9 }), { maxKeys: 3 }).map((map): StatsPoints => ({ json: map, sum: plainSum(Object.values(map)) })),
  );

  const countArb = fc.integer({ min: 0, max: 30 });

  await holds(60, fc.asyncProperty(pointsArb, pointsArb, countArb, countArb, countArb, countArb, async (done, all, doneStories, allStories, doneTasks, allTasks) => {
    reset(on('GET', '/milestones/3/stats', () => ok({
      name: 'S3',
      completed_points: done.json,
      total_points: all.json,
      completed_userstories: doneStories,
      total_userstories: allStories,
      completed_tasks: doneTasks,
      total_tasks: allTasks,
    })));

    const reply = await call('sprints', { op: 'stats', sprint: '3' });
    const percent = (completed: number, total: number): number => (total === 0 ? 0 : Math.round((completed / total) * 100));

    assert.equal(reply.error, false, reply.text);
    assert.doesNotMatch(reply.text, /NaN|Infinity/);
    assert.match(reply.text, new RegExp(`points: ${done.sum}/${all.sum} \\(${percent(done.sum, all.sum)}%\\)`));
    assert.match(reply.text, new RegExp(`stories: ${doneStories}/${allStories} \\(${percent(doneStories, allStories)}%\\)`));
    assert.match(reply.text, new RegExp(`tasks: ${doneTasks}/${allTasks} \\(${percent(doneTasks, allTasks)}%\\)`));
  }));
});

const freshApi = async (tag: string): Promise<typeof ApiModule> => {
  const specifier = `${pathToFileURL(path.join(root, 'dist', 'src', 'api.js')).href}?${tag}`;

  return await import(specifier);
};

let freshCount = 0;

await check('27e0897: the missing-credentials error names the environment variables and no tool, for every way credentials can be absent', async () => {
  const envArb = fc.option(fc.string({ maxLength: 6 }), { nil: undefined });

  await holds(60, fc.asyncProperty(envArb, envArb, async (user, pass) => {
    fc.pre(!user || !pass);
    const saved = { user: process.env['TAIGA_USERNAME'], pass: process.env['TAIGA_PASSWORD'] };
    reset();
    freshCount += 1;
    const api = await freshApi(`creds${freshCount}`);

    try {
      for (const [name, value] of [['TAIGA_USERNAME', user], ['TAIGA_PASSWORD', pass]]) {
        if (value === undefined) {
          delete process.env[name ?? ''];
        } else {
          process.env[name ?? ''] = value;
        }
      }

      await assert.rejects(api.get('/projects'), (error: Error) => {
        assert.match(error.message, /TAIGA_USERNAME/);
        assert.match(error.message, /TAIGA_PASSWORD/);
        assert.doesNotMatch(error.message, /authenticate|tool/i);

        return true;
      });
      assert.equal(hits.length, 0);
    } finally {
      process.env['TAIGA_USERNAME'] = saved.user;
      process.env['TAIGA_PASSWORD'] = saved.pass;
    }
  }));
});

await check('dc36b95: apiBaseUrl rejects non-URLs, and warns exactly once about cleartext HTTP to a non-loopback host, never for https or loopback', async () => {
  const hostArb = fc.oneof(
    fc.stringMatching(/^[a-z]{1,8}\.(example|internal|test)$/),
    fc.constantFrom('localhost.example.com', '127.0.0.1.nip.io', 'mylocalhost', '10.0.0.5', '192.168.1.20', '[2001:db8::1]', '127.0.0.2'),
  );

  const loopbackArb = fc.constantFrom('localhost', '127.0.0.1', '[::1]');
    const savedError = console.error;
  const savedUrl = process.env['TAIGA_API_URL'];

  const capture = async (url: string, calls: number): Promise<{ warnings: string[]; returned: string[] }> => {
    freshCount += 1;
    const api = await freshApi(`url${freshCount}`);
    const warnings: string[] = [];
    const returned: string[] = [];
    console.error = (message: string): void => {
      warnings.push(message);
    };

    process.env['TAIGA_API_URL'] = url;

    try {
      for (let index = 0; index < calls; index += 1) {
        returned.push(api.apiBaseUrl());
      }
    } finally {
      console.error = savedError;
    }

    return { warnings, returned };
  };

  try {
    await holds(60, fc.asyncProperty(hostArb, fc.integer({ min: 1, max: 4 }), async (host, calls) => {
      const url = `http://${host}:8000/api/v1`;
      const { warnings, returned } = await capture(url, calls);

      assert.equal(warnings.length, 1, `${url} must warn exactly once over ${calls} calls`);
      assert.match(warnings[0] ?? '', /unencrypted HTTP/);
      assert.ok((warnings[0] ?? '').includes(url));
      assert.deepEqual(returned, Array(calls).fill(url));
    }));

    await holds(40, fc.asyncProperty(loopbackArb, hostArb, async (loopback, host) => {
      for (const url of [`http://${loopback}:8000/api/v1`, `https://${host}/api/v1`, `https://${loopback}`]) {
        const { warnings, returned } = await capture(url, 2);

        assert.deepEqual(warnings, [], `${url} must not warn`);
        assert.deepEqual(returned, [url, url]);
      }
    }));

    await holds(60, fc.asyncProperty(fc.stringMatching(/^[a-z ]{1,10}$/), async (garbage) => {
      freshCount += 1;
      const api = await freshApi(`bad${freshCount}`);
      process.env['TAIGA_API_URL'] = garbage;

      assert.throws(() => api.apiBaseUrl(), new RegExp(`Invalid TAIGA_API_URL: "${garbage}" is not a valid URL`));
    }));
  } finally {
    console.error = savedError;
    process.env['TAIGA_API_URL'] = savedUrl;
  }
});

await check('dc36b95: a list header starts with a letter, so a count can never be read as a record line', async () => {
  const whatArb = fc.stringMatching(/^[a-z][a-z ]{0,14}$/);
  const rowArb = fc.nat(999).map((n) => `${n} record | id=${n}`);

  await holds(200, fc.asyncProperty(whatArb, fc.array(rowArb, { maxLength: 8 }), fc.option(fc.nat(2000), { nil: undefined }), async (what, rows, total) => {
    const lines = listing(what, rows, total).split('\n');
    const shown = total !== undefined && total !== rows.length ? `${rows.length} of ${total}` : String(rows.length);

    assert.match(lines[0] ?? '', /^[A-Za-z]/);
    assert.equal(lines[0], `${what}: ${shown}`);
    assert.deepEqual(lines.slice(1), rows);
  }));
});

await check('dc36b95: assignees read full_name_display, then full_name, then username, and show every co-assignee of a multi-assignee story', async () => {
  const nameArb = fc.option(fc.oneof(fc.constant(''), fc.stringMatching(/^[A-Z][a-z]{2,7}$/)), { nil: undefined });

  await holds(200, fc.asyncProperty(nameArb, nameArb, nameArb, async (display, full, username) => {
    const expected = [display, full, username].find((name) => name !== undefined && name !== '');
    const cells = workLine({ id: 1, ref: 1, subject: 'story', assigned_to_extra_info: { full_name_display: display, full_name: full, username } }).split(' | ');

    if (expected === undefined) {
      assert.deepEqual(cells, ['#1 story', 'id=1']);
    } else {
      assert.deepEqual(cells, ['#1 story', expected, 'id=1']);
    }
  }));

  const idsArb = fc.uniqueArray(fc.integer({ min: 1, max: 30 }), { minLength: 2, maxLength: 5 });
  const knownArb = fc.dictionary(fc.stringMatching(/^[0-9]{1,2}$/), fc.stringMatching(/^[A-Z][a-z]{2,7}$/), { maxKeys: 6 });

  await holds(200, fc.asyncProperty(idsArb, knownArb, async (ids, known) => {
    const names = new Map(Object.entries(known).map(([id, name]) => [Number(id), name]));
    const item = { id: 1, ref: 1, subject: 's', assigned_to: ids[0], assigned_users: ids, assigned_to_extra_info: { full_name_display: 'Primary' } };

    assert.equal(assignees(item, names), ids.map((id) => names.get(id) ?? `#${id}`).join('/'));
    assert.equal(assignees(item), `Primary+${ids.length - 1}`);
  }));
});

await check('dc36b95: sprints get lists the sprint stories with every co-assignee, which the milestone payload alone omits', async () => {
  const idsArb = fc.uniqueArray(fc.constantFrom(2, 3, 4), { maxLength: 3 });
  const people = new Map([[2, 'Ann'], [3, 'Bob'], [4, 'Cyd']]);

  await holds(40, fc.asyncProperty(idsArb, async (ids) => {
    reset(
      on('GET', '/milestones/3', () => ok({
        id: 3,
        name: 'S3',
        project: 1,
        user_stories: [{ id: 11, ref: 11, subject: 'story', assigned_to_extra_info: { full_name_display: 'Ann' } }],
      })),
      on('GET', '/userstories', () => ok([{ id: 11, ref: 11, subject: 'story', assigned_users: ids, assigned_to_extra_info: { full_name_display: 'Ann' } }])),
      on('GET', '/users', () => ok([...people].map(([id, name]) => ({ id, username: name.toLowerCase(), full_name_display: name })))),
    );

    const reply = await call('sprints', { op: 'get', sprint: '3' });
    const expected = ids.length > 1 ? ids.map((id) => people.get(id)).join('/') : 'Ann';

    assert.equal(reply.error, false, reply.text);
    assert.ok(reply.text.split('\n').some((line) => line.split(' | ').includes(expected)), `expected assignee cell ${expected} in:\n${reply.text}`);
    assert.deepEqual(hits.filter((hit) => hit.path === '/userstories').flatMap((hit) => hit.query['milestone'] ?? []), ['3']);
  }));
});

await check('dc36b95: work.delete reads the item first and deletes by numeric id, never by #reference', async () => {
  const typeArb = fc.constantFrom('issue', 'story', 'task', 'epic');
  const collections = { issue: '/issues', story: '/userstories', task: '/tasks', epic: '/epics' };
  const formArb = fc.constantFrom('77', '#5');

  await holds(40, fc.asyncProperty(typeArb, formArb, async (type, form) => {
    const base = collections[type];
    const record = { id: 77, ref: 5, subject: 'doomed', owner: ME, project: 1 };

    reset(
      on('GET', `${base}/77`, () => ok(record)),
      on('GET', `${base}/by_ref`, () => ok(record)),
      on('DELETE', `${base}/77`, () => ({ status: 204 })),
    );

    const reply = await call('work', { op: 'delete', type, item: form, project: '1' });

    assert.equal(reply.error, false, reply.text);
    assert.deepEqual(hits.map((hit) => hit.method), ['GET', 'DELETE']);
    assert.equal(hits[1]?.path, `${base}/77`);
    assert.match(reply.text, /Deleted .* #5 "doomed" \(id=77\)/);
  }));
});

await check('dc36b95: a story epic is never PATCHed (Taiga drops it silently) and unsupported fields are refused before any write', async () => {
  const parentArb = fc.constantFrom<(string | number)[]>('9', '#9', 9);

  await holds(30, fc.asyncProperty(parentArb, async (parent) => {
    reset(on('GET', '/userstories/5', () => ok({ id: 5, ref: 5, subject: 's', owner: ME, project: 1, version: 1 })));
    const reply = await call('work', { op: 'update', type: 'story', item: '5', parent });

    assert.equal(reply.error, true);
    assert.match(reply.text, /op "link" or "unlink"/);
    assert.deepEqual(writes(), []);
  }));

  const fieldArb = fc.constantFrom<JsonBody[]>({ priority: 'High' }, { severity: 'High' }, { points: 3 }, { issueType: 'Bug' });

  await holds(30, fc.asyncProperty(fieldArb, async (field) => {
    reset(on('GET', '/epics/5', () => ok({ id: 5, ref: 5, subject: 'e', owner: ME, project: 1, version: 1 })));
    const reply = await call('work', { op: 'update', type: 'epic', item: '5', ...field });

    assert.equal(reply.error, true);
    assert.match(reply.text, /is not supported for epic/);
    assert.deepEqual(writes(), []);
  }));
});

await check('028e00b: work.list shows at most 50 rows by default, honours limit, and reports the true total in the header', async () => {
  const sizeArb = fc.integer({ min: 0, max: 120 });
  const limitArb = fc.option(fc.integer({ min: 1, max: 80 }), { nil: undefined });

  await holds(40, fc.asyncProperty(sizeArb, limitArb, async (size, limit) => {
    reset(on('GET', '/issues', () => ok(Array.from({ length: size }, (_, index) => ({ id: index + 1, ref: index + 1, subject: `s${index}` })))));
    const args: JsonBody = { op: 'list', type: 'issue', project: '1' };

    if (limit !== undefined) args.limit = limit;

    const reply = await call('work', args);
    const [header, ...rows] = reply.text.split('\n');
    const shown = Math.min(limit ?? 50, size);

    assert.equal(reply.error, false, reply.text);
    assert.equal(rows.length, shown);
    assert.equal(header, `issues in 1: ${shown === size ? shown : `${shown} of ${size}`}`);
  }));
});

await check('dc36b95: a handler failure comes back in-band as a tool error, for every op of every tool', async () => {
  const { tools } = await client.listTools();
  let probed = 0;

  for (const tool of tools) {
    const properties = tool.inputSchema.properties as Record<string, { enum?: string[] }> | undefined;

    for (const op of properties?.['op']?.enum ?? []) {
      reset();
      const reply = await call(tool.name, tool.name === 'work' ? { op, type: 'issue' } : { op });

      probed += 1;

      if (reply.error) {
        assert.match(reply.text, /^❌ /, `${tool.name}.${op} must report through the guard`);
      }
    }
  }

  assert.ok(probed >= 30, `only ${probed} tool ops were probed`);
});

await check('dc36b95: attachments download never sends the Taiga token to the media host, refuses other hosts, protocols and redirects', async () => {
  const media = `http://127.0.0.1:${address.port}/media`;

  const urlArb = fc.constantFrom(
    { url: `${media}/ok.txt`, allowed: true },
    { url: `${media}/ok.txt?x=1#frag`, allowed: true },
    { url: `http://127.0.0.2:${address.port}/media/ok.txt`, allowed: false },
    { url: `http://localhost:${address.port}/media/ok.txt`, allowed: false },
    { url: `http://127.0.0.1.evil.example:${address.port}/media/ok.txt`, allowed: false },
    { url: 'http://evil.example/media/ok.txt', allowed: false },
    { url: 'file:///etc/hostname', allowed: false },
    { url: 'data:text/plain;base64,aGk=', allowed: false },
    { url: 'ftp://127.0.0.1/media/ok.txt', allowed: false },
    { url: `${media}/redirect`, allowed: false },
  );

  await holds(40, fc.asyncProperty(urlArb, async ({ url, allowed }) => {
    reset(on('GET', '/issues/attachments/9', () => ok({ id: 9, name: 'a.txt', url, owner: ME })));
    const reply = await call('attachments', { op: 'download', type: 'issue', attachmentId: '9' });

    assert.equal(reply.error, !allowed, `${url}: ${reply.text}`);

    for (const seen of mediaHits) {
      assert.equal(seen.headers.authorization, undefined, 'the bearer token must not reach the media host');
    }

    assert.equal(mediaHits.length, allowed || url.endsWith('/redirect') ? 1 : 0, `${url}: ${JSON.stringify(mediaHits.map((seen) => seen.path))}`);
  }));
});

const senders = [
  (): Promise<JsonValue> => get('/things'),
  (): Promise<JsonValue> => post('/things', { a: 1 }),
  (): Promise<JsonValue> => patch('/things/1', { a: 1 }),
  (): Promise<JsonValue> => del('/things/1'),
];

const everyMethod = (respond: () => Reply): Route[] => ['GET', 'POST', 'PATCH', 'DELETE'].map((method) => on(method, /^\/things/, respond));

await check('dc36b95: 5xx is never retried, 429 is retried twice at most and only for a short Retry-After, a 401 re-authenticates once', async () => {
  const sendArb = fc.constantFrom(...senders);
  const serverFault = fc.constantFrom(500, 502, 503, 504);

  await holds(40, fc.asyncProperty(sendArb, serverFault, async (send, status) => {
    reset(...everyMethod(() => fail(status, { _error_message: 'boom' })));
    await assert.rejects(send(), new RegExp(`HTTP ${status}`));
    assert.equal(hits.length, 1, 'a 5xx may have been applied, so it must not be repeated');
  }));

  const waitArb = fc.constantFrom('0', '6', '7', '30');

  await holds(40, fc.asyncProperty(waitArb, fc.integer({ min: 0, max: 4 }), async (retryAfter, throttled) => {
    let served = 0;

    reset(on('POST', '/things', () => {
      served += 1;

      return served <= throttled ? { status: 429, body: { _error_message: 'slow down' }, headers: { 'Retry-After': retryAfter } } : ok({ id: 1 });
    }));

    const outcome = await post('/things', { a: 1 }).then(() => 'ok', (error: Error) => error.message);
    const waits = Number(retryAfter) <= 5;
    const attempts = waits ? Math.min(throttled, 2) + 1 : 1;
    const succeeds = throttled === 0 || (waits && throttled <= 2);

    assert.equal(hits.length, attempts, `retryAfter=${retryAfter} throttled=${throttled}`);
    assert.equal(outcome === 'ok', succeeds, outcome);

    if (!succeeds) {
      assert.match(outcome, waits ? /HTTP 429/ : /rate limited; retry in \d+s/);
    }
  }));

  reset(on('GET', '/things', () => fail(401, { _error_message: 'no' })));
  const authsBefore = authCount;

  await assert.rejects(get('/things'), /HTTP 401/);
  assert.equal(hits.length, 2);
  assert.equal(authCount - authsBefore, 1, 'exactly one re-login per rejected request');
});

await check('dc36b95: get, post, patch and delete ask Taiga for whole collections (x-disable-pagination) with the bearer token; only getPage paginates', async () => {
  await holds(20, fc.asyncProperty(fc.constantFrom(...senders), async (send) => {
    reset(...everyMethod(() => ok({})));
    await send();

    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.headers['x-disable-pagination'], 'true');
    assert.match(hits[0]?.headers.authorization ?? '', /^Bearer tok-\d+$/);
  }));
});

await check('dc36b95: only project metadata is cached; reads of work items always reach Taiga', async () => {
  const keysArb = fc.array(fc.nat(2), { minLength: 1, maxLength: 8 });

  await holds(60, fc.asyncProperty(keysArb, async (keys) => {
    reset(on('GET', /^\/(issues|priorities)$/, () => ok([{ id: 1, name: 'x' }])));

    for (const key of keys) {
      await get('/issues', { project: key });
    }

    assert.equal(hits.length, keys.length, 'work item reads must never be served from cache');
    hits.length = 0;

    for (const key of keys) {
      await getMetadata('/priorities', { project: key });
    }

    assert.equal(hits.length, new Set(keys).size, 'metadata is fetched once per distinct query');
  }));
});

await check('dc36b95: isNumericId accepts exactly ASCII decimal digits, so ids, names and #references never blur', async () => {
  const textArb = fc.oneof(
    fc.string({ unit: 'binary', maxLength: 6 }),
    fc.nat().map(String),
    fc.constantFrom('1e3', '0x10', '-3', '+3', '1.5', '٣', '１２', ' 7 ', '', ' ', '#7', '7a', '0'),
  );

  await holds(500, fc.asyncProperty(textArb, async (text) => {
    assert.equal(isNumericId(text), /^[0-9]+$/.test(text.trim()), JSON.stringify(text));
  }));
  assert.equal(isNumericId(42), true);
  assert.equal(isNumericId(null), false);
  assert.equal(isNumericId(undefined), false);
});

await client.close();

server.close();

server.closeAllConnections();

console.error(`\n${failed ? `${failed} regression checks FAILED` : `all ${passed} regression checks passed`}`);

process.exit(failed ? 1 : 0);
