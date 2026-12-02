#!/usr/bin/env node

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { z } from 'zod';
import { login } from '../src/api.js';
import { allTools } from '../src/tools/index.js';
import type { CallToolResult, JsonBody } from '../src/types.js';
import { authRejectingRoutes, serve, taigaRoutes, type RecordedRequest } from './fakeTaiga.js';

type Query = Record<string, string | undefined>;

interface Match {
  q?: Query;
  body?: JsonBody;
  exact?: boolean;
  raw?: string[];
  n?: number;
}

type Expect = [route: string, match?: Match];

interface Call {
  tool: string;
  args: JsonBody;
  err?: boolean;
  text?: (string | RegExp)[];
  not?: string[];
  lines?: number;
  list?: [suffix: string, record?: RegExp];
  maxMs?: number;
  check?: (res: CallToolResult, text: string) => Promise<void> | void;
}

interface Checks {
  reqs?: Expect[];
  no?: Expect[];
  noWrite?: boolean;
  quiet?: boolean;
}

interface Row extends Checks {
  name: string;
  calls?: Call[];
  run?: () => Promise<void>;
}

type CallOptions = Omit<Call, 'tool' | 'args'>;

const WORK_RECORD = /^#\d+ .*id=\d+$/;
const LIST_HEADER = /^[A-Za-z][^:]*: \d+(?: of \d+)?$/;
const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'index.js');

const fake = await serve(taigaRoutes());
const requests = fake.requests;
const exercised = new Set<string>();
const tmp = await mkdtemp(path.join(os.tmpdir(), 'taiga-contract-'));
const existingFile = path.join(tmp, 'existing.txt');
const savedFile = path.join(tmp, 'saved.txt');

await writeFile(existingFile, 'original-unclobbered-content', 'utf8');

async function connect(apiUrl: string, username: string, password: string): Promise<Client> {
  const client = new Client({ name: 'contract-test', version: '1.0.0' });

  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: { ...process.env, TAIGA_API_URL: apiUrl, TAIGA_USERNAME: username, TAIGA_PASSWORD: password },
    stderr: 'pipe',
  }));

  return client;
}

const client = await connect(fake.url, 'tester', 'password');

function textOf(result: CallToolResult): string {
  for (const block of result.content) {
    if (block.type === 'text') return block.text;
  }

  return '';
}

function matching(window: RecordedRequest[], [route, match = {}]: Expect): number[] {
  const [method, rest = ''] = route.split(' ');
  const wanted = rest.startsWith('/media') ? rest : `/api/v1${rest}`;
  const found: number[] = [];

  for (const [index, req] of window.entries()) {
    const sameQuery = Object.entries(match.q ?? {}).every(([key, value]) => req.query[key] === value);

    const sameBody = match.exact
      ? isDeepStrictEqual(req.body, match.body)
      : Object.entries(match.body ?? {}).every(([key, value]) => isDeepStrictEqual(req.body?.[key], value));

    const sameRaw = (match.raw ?? []).every((part) => req.rawBody.includes(part));

    if (req.method === method && req.path === wanted && sameQuery && sameBody && sameRaw) found.push(index);
  }

  return found;
}

function expectRequests(window: RecordedRequest[], checks: Checks): void {
  const seen = window.map((req) => `${req.method} ${req.path} ${JSON.stringify(req.query)} ${req.rawBody.slice(0, 200)}`).join('\n  ');
  let from = 0;

  for (const want of checks.reqs ?? []) {
    const found = matching(window, want);
    const next = found.find((index) => index >= from);
    assert.ok(next !== undefined, `expected ${JSON.stringify(want)} (in order); saw:\n  ${seen}`);
    from = next + 1;

    if (want[1]?.n !== undefined) assert.equal(found.length, want[1].n, `${JSON.stringify(want)} matched ${found.length} requests; saw:\n  ${seen}`);
  }

  for (const banned of checks.no ?? []) assert.equal(matching(window, banned).length, 0, `unexpected ${JSON.stringify(banned)}; saw:\n  ${seen}`);

  if (checks.noWrite) assert.deepEqual(window.flatMap((req) => (req.method === 'GET' ? [] : [`${req.method} ${req.path}`])), [], 'a refused call must issue no write');

  if (checks.quiet) assert.equal(window.length, 0, `expected no HTTP request; saw:\n  ${seen}`);
}

async function runCall(call: Call): Promise<void> {
  const started = Date.now();
  const res = await client.request({ method: 'tools/call', params: { name: call.tool, arguments: call.args } });
  const elapsed = Date.now() - started;
  const text = textOf(res);
  const label = `${call.tool} ${JSON.stringify(call.args)}`;

  if (call.err) {
    assert.equal(res.isError, true, `${label} was expected to fail: ${text}`);
  } else {
    assert.notEqual(res.isError, true, `${label} failed unexpectedly: ${text}`);
    assert.equal(res.structuredContent, undefined, `${call.tool} must not return structuredContent`);
    exercised.add(`${call.tool}:${String(call.args['op'])}`);
  }

  for (const want of call.text ?? []) {
    if (want instanceof RegExp) {
      assert.match(text, want, `${label}: ${text}`);
    } else {
      assert.ok(text.includes(want), `${label}: expected "${want}" in "${text}"`);
    }
  }

  for (const unwanted of call.not ?? []) assert.ok(!text.includes(unwanted), `${label}: unexpected "${unwanted}" in "${text}"`);

  if (call.lines !== undefined) assert.equal(text.split('\n').length, call.lines, `${label}: line count of "${text}"`);

  if (call.maxMs !== undefined) assert.ok(elapsed < call.maxMs, `${label} took ${elapsed}ms, over ${call.maxMs}ms`);

  if (call.list) {
    const [header = '', ...records] = text.split('\n');
    assert.match(header, LIST_HEADER, `${label}: list header "${header}"`);
    assert.ok(header.endsWith(call.list[0]), `${label}: header "${header}" must end with "${call.list[0]}"`);

    for (const line of records) assert.match(line, call.list[1] ?? /./, `${label}: record "${line}"`);
  }

  await call.check?.(res, text);
}

function step(target: string, args: JsonBody, options: CallOptions = {}): Call {
  const [tool = '', op = ''] = target.split(' ');

  return { tool, args: { op, ...args }, ...options };
}

function row(name: string, target: string, args: JsonBody, options: CallOptions & Checks = {}): Row {
  const { reqs, no, noWrite, quiet, ...callOptions } = options;

  return { name, calls: [step(target, args, callOptions)], reqs, no, noWrite, quiet };
}

function bad(name: string, target: string, args: JsonBody, options: CallOptions & Checks = {}): Row {
  return row(name, target, args, { ...options, err: true });
}

function steps(name: string, calls: Call[], checks: Checks = {}): Row {
  return { name, calls, ...checks };
}

const p1 = { project: 'project-1' };
const base64 = (text: string): string => Buffer.from(text).toString('base64');
const resourceBlocks = (res: CallToolResult): number => res.content.filter((block) => block.type === 'resource').length;
const SPRINT_LIST: Expect = ['GET /milestones', { q: { project: '1' } }];
const NO_OBJECT_OR_NAN = ['[object Object]', 'NaN'];
const COMMENT = '11111111-1111-1111-1111-111111111111';
const FOREIGN_COMMENT = '22222222-2222-2222-2222-222222222222';
const POINTS_50 = { '133': 312 };

const WORK_ROOTS: [string, number, string, string, string][] = [
  ['issue', 101, '#1', 'Issue 1', '/issues'],
  ['story', 201, '#2', 'Story 1', '/userstories'],
  ['task', 301, '#3', 'Task 1', '/tasks'],
  ['epic', 401, '#4', 'Epic 1', '/epics'],
];

async function leakCheck(): Promise<void> {
  const canary = 'pw-canary-do-not-leak';
  const rejecting = await serve(authRejectingRoutes);
  const leakClient = await connect(rejecting.url, 'leak-tester', canary);
  const previousUrl = process.env['TAIGA_API_URL'];
  process.env['TAIGA_API_URL'] = rejecting.url;

  try {
    const res = await leakClient.request({ method: 'tools/call', params: { name: 'projects', arguments: { op: 'list' } } });
    assert.equal(res.isError, true, 'a 401 from /auth must fail the tool call');
    assert.ok(!JSON.stringify(res).includes(canary), 'the serialized tool result must not contain the configured password');
    const failure = await login('leak-tester', canary).then(() => undefined, (error: Error) => error);
    assert.ok(failure, 'direct login() against a rejecting server must throw');
    const chain: string[] = [];

    for (let current: Error | undefined = failure; current; current = current.cause instanceof Error ? current.cause : undefined) {
      chain.push(JSON.stringify({ name: current.name, message: current.message, detail: 'detail' in current ? current.detail : undefined, cause: String(current.cause) }));
    }

    assert.ok(!chain.join('\n').includes(canary), `the error chain must not contain the password: ${chain.join('\n')}`);
  } finally {
    if (previousUrl === undefined) {
      delete process.env['TAIGA_API_URL'];
    } else {
      process.env['TAIGA_API_URL'] = previousUrl;
    }

    await leakClient.close();
    await rejecting.close();
  }
}

const rows: Row[] = [
  row('projects whoami renders the /users/me identity', 'projects whoami', {}, { text: ['1 tester Tester User'], reqs: [['GET /users/me']] }),
  row('projects list asks for the member projects of the current user', 'projects list', {}, { list: [': 1'], reqs: [['GET /projects', { q: { member: '1' } }]], no: [['GET /users/me']] }),
  row('projects get renders metadata and active modules', 'projects get', p1, {
    text: ['Name: Project 1', 'ID: 1', 'Owner: Tester User', 'Members: 3', 'Modules: epics, backlog, kanban, wiki, issues'],
    reqs: [['GET /projects/by_slug', { q: { slug: 'project-1' } }]],
  }),
  bad('an unknown op is rejected as invalid input', 'projects invalid_op', {}, { text: [/Invalid option|expected one of|invalid_op|Unknown op/] }),
  bad('a missing required argument is reported by name', 'projects get', {}, { text: [/Project ID|required/], quiet: true }),
  row('a 429 with Retry-After: 0 is retried and then succeeds', 'projects get', { project: 'throttle-recover' }, {
    reqs: [['GET /projects/by_slug', { q: { slug: 'throttle-recover' }, n: 2 }]],
  }),
  bad('a 429 with Retry-After: 120 aborts promptly, reports the wait and is not retried', 'projects get', { project: 'throttle-giveup' }, {
    text: ['rate limited', '120s'],
    maxMs: 2000,
    reqs: [['GET /projects/by_slug', { q: { slug: 'throttle-giveup' }, n: 1 }]],
  }),

  row('issue list: every filter resolves names to ids and renders the assignee', 'work list', {
    type: 'issue',
    ...p1,
    status: 'In progress',
    assignee: 'tester',
    watcher: 'me',
    sprint: 'Sprint 1',
    priority: 'High',
    severity: 'Critical',
    issueType: 'Bug',
    tags: ['bug'],
    closed: false,
    q: 'Issue',
    orderBy: '-created_date',
  }, {
    list: [': 3', WORK_RECORD],
    lines: 4,
    text: ['Tester User'],
    not: ['Unassigned'],
    reqs: [
      SPRINT_LIST,
      ['GET /issues', { q: { project: '1', milestone: '10', status: '12', assigned_to: '1', watchers: '1', tags: 'bug', q: 'Issue', order_by: '-created_date', status__is_closed: 'false' } }],
    ],
  }),
  row('a list with limit renders that many rows and the full total', 'work list', { type: 'issue', ...p1, limit: 1 }, { list: [': 1 of 3', WORK_RECORD], lines: 2 }),
  row('an unfiltered list is capped at the default page size and reports the true total', 'work list', { type: 'issue', ...p1, q: 'bulk' }, { list: [': 50 of 60', WORK_RECORD], lines: 51 }),
  row('a limit above the server page cap still returns that many rows and the true total', 'work list', { type: 'issue', ...p1, q: 'huge', limit: 1050 }, { list: [': 1050 of 1100', WORK_RECORD], text: ['Huge issue 1050'], lines: 1051 }),
  row('a server that ignores paging is sliced locally and still reports the full total', 'work list', { type: 'issue', ...p1, q: 'nopage' }, { list: [': 50 of 60', WORK_RECORD], lines: 51 }),
  row('an empty list is one header line, not an error', 'work list', { type: 'issue', ...p1, q: 'empty' }, { list: [': 0'], lines: 1 }),
  row('story list sends assigned_users (never assigned_to), watchers, epic, sprint and closed filters and names every co-assignee', 'work list', {
    type: 'story',
    ...p1,
    status: 'In progress',
    assignee: 'me',
    watcher: 'alex',
    sprint: '10',
    closed: false,
    parent: '401',
  }, {
    list: [': 1', WORK_RECORD],
    text: ['Tester User', 'Alex Developer'],
    not: ['Unassigned'],
    reqs: [['GET /epics/401'], ['GET /userstories', { q: { assigned_users: '1', assigned_to: undefined, watchers: '2', is_closed: 'false', epic: '401', milestone: '10', status: '52' } }]],
  }),
  row('task list sends assigned_to, watchers, sprint and the parent story id', 'work list', {
    type: 'task',
    ...p1,
    parent: '#2',
    sprint: 10,
    status: 'In progress',
    assignee: 'tester',
    watcher: 'me',
  }, {
    list: [': 1', WORK_RECORD],
    text: ['Tester User'],
    not: ['Unassigned'],
    reqs: [['GET /userstories/by_ref', { q: { ref: '2', project: '1' } }], ['GET /tasks', { q: { assigned_to: '1', watchers: '1', milestone: '10', user_story: '201', status: '62' } }]],
  }),
  row('epic list renders a header', 'work list', { type: 'epic', ...p1 }, { list: [': 1', WORK_RECORD] }),
  bad('an unknown assignee lists the available usernames', 'work list', { type: 'issue', ...p1, assignee: 'nonexistent_user' }, { text: ['Available usernames: tester, alex, jsmith'] }),

  row('issue get by #ref queries by_ref with the resolved project id', 'work get', { type: 'issue', item: '#1', ...p1 }, {
    text: ['ref: #1', 'id: 101', 'subject: Issue 1', 'status: In progress', 'priority: High'],
    reqs: [['GET /issues/by_ref', { q: { ref: '1', project: '1' } }]],
  }),
  row('a description over 2000 characters is truncated', 'work get', { type: 'issue', item: 102 }, { text: [`${'A'.repeat(2000)}…(truncated)`], not: ['A'.repeat(2001)] }),
  row('story get names every co-assignee', 'work get', { type: 'story', item: '#2', ...p1 }, { text: ['subject: Story 1', 'assignees: Tester User/Alex Developer'] }),
  row('task get renders the parent story', 'work get', { type: 'task', item: 301 }, { text: ['subject: Task 1', 'parent story: #2 Story 1'] }),
  row('epic get by #ref', 'work get', { type: 'epic', item: '#4', ...p1 }, { text: ['subject: Epic 1'] }),
  bad('a bare numeric item is an id only and never falls back to a #reference', 'work get', { type: 'issue', item: '9999', ...p1 }, {
    reqs: [['GET /issues/9999', { n: 1 }]],
    no: [['GET /issues/by_ref']],
  }),

  row('issue create sends numeric project and resolved taxonomy ids', 'work create', {
    type: 'issue',
    ...p1,
    subject: 'New Issue',
    status: 'In progress',
    priority: 'High',
    severity: 'Critical',
    issueType: 'Bug',
    assignee: 'tester',
    sprint: 'Sprint 1',
    tags: ['tag1'],
  }, {
    text: ['Created issue:'],
    reqs: [['POST /issues', { body: { project: 1, projectId: undefined, subject: 'New Issue', status: 12, priority: 23, severity: 33, type: 41, assigned_to: 1, milestone: 10, tags: ['tag1'] } }]],
  }),
  row('story create with points: 3 sends the role-keyed point-row id and never total_points', 'work create', {
    type: 'story',
    ...p1,
    subject: 'New Story',
    status: 'In progress',
    sprint: 'Sprint 1',
    assignee: 'tester',
    tags: ['tag1'],
    points: 3,
  }, {
    reqs: [['POST /userstories', { body: { project: 1, projectId: undefined, subject: 'New Story', status: 52, milestone: 10, assigned_to: 1, assigned_users: [1], tags: ['tag1'], points: { '133': 222 }, total_points: undefined } }]],
  }),
  row('story create with points "?" resolves the unestimated point row', 'work create', { type: 'story', ...p1, subject: 'Unestimated Story', points: '?' }, {
    reqs: [['POST /userstories', { body: { subject: 'Unestimated Story', points: { '133': 217 }, total_points: undefined } }]],
  }),
  bad('story create with unknown points lists the available points and issues no write', 'work create', { type: 'story', ...p1, subject: 'Unknown Points Story', points: 7 }, {
    text: ['"7"', 'Available: ?, 1, 3, 50'],
    noWrite: true,
  }),
  row('task create resolves a #ref parent to its numeric story id', 'work create', {
    type: 'task',
    ...p1,
    parent: '#2',
    subject: 'New Task',
    status: 'In progress',
    assignee: 'tester',
    tags: ['tag1'],
  }, {
    reqs: [
      ['GET /userstories/by_ref', { q: { ref: '2', project: '1' } }],
      ['POST /tasks', { body: { project: 1, subject: 'New Task', user_story: 201, userStoryId: undefined, projectId: undefined, status: 62, assigned_to: 1, tags: ['tag1'] } }],
    ],
  }),
  row('epic create sends the status id and description', 'work create', {
    type: 'epic',
    ...p1,
    subject: 'New Epic',
    description: 'Epic desc',
    status: 'In progress',
    tags: ['epic1'],
  }, {
    reqs: [['POST /epics', { body: { project: 1, subject: 'New Epic', description: 'Epic desc', status: 72, tags: ['epic1'] } }]],
  }),
  row('batch issue create resolves taxonomy ids per item', 'work create', {
    type: 'issue',
    ...p1,
    items: [{ subject: 'Batch Issue 1', status: 'In progress', priority: 'High', severity: 'Critical', issueType: 'Bug', tags: ['b1'] }],
  }, {
    text: ['Batch created 1 issues (0 failed)'],
    reqs: [['POST /issues', { body: { project: 1, subject: 'Batch Issue 1', status: 12, priority: 23, severity: 33, type: 41, tags: ['b1'] } }]],
  }),
  row('batch story create without a sprint joins the current sprint and resolves points', 'work create', {
    type: 'story',
    ...p1,
    items: [{ subject: 'Batch Story 1', status: 'In progress', points: 50, tags: ['s1'] }],
  }, {
    reqs: [['POST /userstories', { body: { project: 1, subject: 'Batch Story 1', status: 52, points: POINTS_50, tags: ['s1'], milestone: 10 } }]],
  }),
  row('batch task create attaches every item to the parent story', 'work create', {
    type: 'task',
    ...p1,
    parent: '#2',
    items: [{ subject: 'Batch Task 1', status: 'In progress', tags: ['t1'] }],
  }, {
    reqs: [['POST /tasks', { body: { project: 1, subject: 'Batch Task 1', status: 62, tags: ['t1'], user_story: 201, milestone: 10 } }]],
  }),
  row('batch epic create sends the colour', 'work create', {
    type: 'epic',
    ...p1,
    items: [{ subject: 'Batch Epic 1', status: 'In progress', color: '#112233' }],
  }, {
    reqs: [['POST /epics', { body: { project: 1, subject: 'Batch Epic 1', status: 72, color: '#112233' } }]],
  }),
  bad('a batch whose every item fails is an error that names the failure', 'work create', {
    type: 'issue',
    ...p1,
    items: [{ subject: 'FORCE_FAIL_BATCH', status: 'In progress' }],
  }, {
    text: ['All 1 issues failed to create', 'Invalid issue creation'],
    reqs: [['POST /issues', { n: 1 }]],
  }),
  row('story create without a sprint defaults milestone to the open sprint', 'work create', { type: 'story', ...p1, subject: 'Default Sprint Story' }, {
    reqs: [['POST /userstories', { body: { subject: 'Default Sprint Story', milestone: 10 } }]],
  }),
  row('story create with sprint "none" sends milestone null', 'work create', { type: 'story', ...p1, subject: 'Explicit No Sprint Story', sprint: 'none' }, {
    reqs: [['POST /userstories', { body: { subject: 'Explicit No Sprint Story', milestone: null } }]],
  }),
  row('issue create never defaults a sprint and sends no milestone key', 'work create', { type: 'issue', ...p1, subject: 'No Sprint Issue' }, {
    reqs: [['POST /issues', { body: { subject: 'No Sprint Issue', milestone: undefined } }]],
  }),
  row('batch stories with top-level sprint "none" send milestone null on every POST', 'work create', {
    type: 'story',
    ...p1,
    sprint: 'none',
    items: [{ subject: 'Batch No Sprint Story 1', status: 'In progress' }, { subject: 'Batch No Sprint Story 2', status: 'In progress' }],
  }, {
    reqs: [
      ['POST /userstories', { body: { subject: 'Batch No Sprint Story 1', milestone: null }, n: 1 }],
      ['POST /userstories', { body: { subject: 'Batch No Sprint Story 2', milestone: null }, n: 1 }],
    ],
  }),
  row('batch stories with a top-level sprint name send that sprint id on every POST', 'work create', {
    type: 'story',
    ...p1,
    sprint: 'Sprint 1',
    items: [{ subject: 'Batch Sprint Story 1', status: 'In progress' }, { subject: 'Batch Sprint Story 2', status: 'In progress' }],
  }, {
    reqs: [
      ['POST /userstories', { body: { subject: 'Batch Sprint Story 1', milestone: 10 }, n: 1 }],
      ['POST /userstories', { body: { subject: 'Batch Sprint Story 2', milestone: 10 }, n: 1 }],
    ],
  }),
  row('a per-item sprint overrides the top-level sprint in a batch', 'work create', {
    type: 'story',
    ...p1,
    sprint: 'Sprint 1',
    items: [{ subject: 'Batch Sprint Story Override', status: 'In progress', sprint: 'none' }],
  }, {
    reqs: [['POST /userstories', { body: { subject: 'Batch Sprint Story Override', milestone: null } }]],
  }),
  row('a multi-assignee story sends assigned_users and the first user as assigned_to', 'work create', {
    type: 'story',
    ...p1,
    subject: 'Multi Assignee Created Story',
    assignee: ['tester', 'alex'],
  }, {
    reqs: [['POST /userstories', { body: { subject: 'Multi Assignee Created Story', assigned_users: [1, 2], assigned_to: 1 } }]],
  }),

  row('issue update reads the item once, then PATCHes with its version', 'work update', {
    type: 'issue',
    item: 101,
    subject: 'Updated Issue',
    status: 'In progress',
  }, {
    text: [/^Updated issue:/],
    reqs: [['GET /issues/101', { n: 1 }], ['PATCH /issues/101', { body: { subject: 'Updated Issue', status: 12, version: 1 }, n: 1 }]],
  }),
  row('story update with points: 50 sends the role-keyed map and never scalar points or total_points', 'work update', {
    type: 'story',
    item: 201,
    subject: 'Updated Story',
    status: 'In progress',
    sprint: 'Sprint 1',
    points: 50,
  }, {
    reqs: [['PATCH /userstories/201', { body: { subject: 'Updated Story', status: 52, milestone: 10, points: POINTS_50, total_points: undefined, version: 1 }, n: 1 }]],
  }),
  row('task update of the status appends the time-log nudge', 'work update', { type: 'task', item: 301, subject: 'Updated Task', status: 'In progress' }, {
    text: [/^Updated task:/, 'activity op=log project=1 task=301'],
    reqs: [['PATCH /tasks/301', { body: { subject: 'Updated Task', status: 62, version: 1 } }], ['GET /activity/item-time', { q: { task: '301' } }]],
  }),
  row('epic update sends the status id', 'work update', { type: 'epic', item: 401, subject: 'Updated Epic', status: 'In progress' }, {
    reqs: [['PATCH /epics/401', { body: { subject: 'Updated Epic', status: 72, version: 1 }, n: 1 }]],
  }),
  row('task add-ons write blocked fields, due date, task points and task priority', 'work update', {
    type: 'task',
    item: 301,
    points: 5,
    priority: 'High',
    blocked: true,
    blockedNote: 'Waiting on hardware',
    dueDate: '2026-08-20',
  }, {
    reqs: [
      ['PATCH /tasks/301', { body: { is_blocked: true, blocked_note: 'Waiting on hardware', due_date: '2026-08-20', version: 1 } }],
      ['POST /task-points', { body: { task: 301, value: 5 } }],
      ['POST /task-priority', { body: { task: 301, priority: 23 } }],
    ],
  }),
  row('task update with a numeric parent sets user_story, never parent or userStoryId', 'work update', { type: 'task', item: 301, parent: 202, subject: 'Task Reparented Numeric' }, {
    reqs: [['PATCH /tasks/301', { body: { subject: 'Task Reparented Numeric', user_story: 202, version: 1, parent: undefined, userStoryId: undefined } }]],
  }),
  row('task update with a #ref parent resolves it through by_ref to the numeric story id', 'work update', { type: 'task', item: 301, parent: '#20', subject: 'Task Reparented By Ref' }, {
    reqs: [
      ['GET /userstories/by_ref', { q: { ref: '20', project: '1' } }],
      ['PATCH /tasks/301', { body: { subject: 'Task Reparented By Ref', user_story: 202, version: 1, parent: undefined, userStoryId: undefined } }],
    ],
  }),
  bad('task update refuses a parent story from another project', 'work update', { type: 'task', item: 301, parent: 204, subject: 'Task Reparented Cross Project' }, { noWrite: true }),
  bad('story update with parent points at link and unlink and issues no write', 'work update', { type: 'story', item: 201, parent: 401 }, {
    text: ['A story\'s epic cannot be set with update. Use op "link" or "unlink" with parent set to the epic.'],
    noWrite: true,
  }),
  bad('issue update rejects parent as an unsupported field', 'work update', { type: 'issue', item: 101, parent: 201 }, { text: ['Field "parent" is not supported for issue.'], noWrite: true }),
  bad('epic update rejects parent as an unsupported field', 'work update', { type: 'epic', item: 401, parent: 201 }, { text: ['Field "parent" is not supported for epic.'], noWrite: true }),
  row('update is allowed for the assignee of another user\'s item', 'work update', { type: 'issue', item: 104, subject: 'Updated Assigned Foreign Issue' }, {
    reqs: [['PATCH /issues/104', { body: { subject: 'Updated Assigned Foreign Issue', version: 1 } }]],
  }),
  row('update is allowed when the caller is only in assigned_users', 'work update', { type: 'issue', item: 106, subject: 'Updated Multi Assignee Foreign Issue' }, {
    reqs: [['PATCH /issues/106', { body: { subject: 'Updated Multi Assignee Foreign Issue', version: 1 } }]],
  }),
  row('a failing item-time lookup leaves the update unchanged and adds no nudge', 'work update', { type: 'issue', item: 104, status: 'In progress' }, {
    text: [/^Updated issue:/],
    not: ['activity op=log'],
    reqs: [['GET /activity/item-time', { q: { issue: '104' } }]],
  }),
  bad('update refuses an unassigned item owned by another user', 'work update', { type: 'issue', item: 103, subject: 'Updated Other Owner Issue' }, { text: ['belongs to another user'], noWrite: true }),
  bad('update fails closed when the item reports no owner', 'work update', { type: 'issue', item: 105, subject: 'Updated Ownerless Issue' }, { text: [/did not report an owner/], noWrite: true }),
  bad('delete refuses an item owned by another user', 'work delete', { type: 'issue', item: 103 }, { noWrite: true }),
  bad('delete refuses an item that is only assigned to the caller', 'work delete', { type: 'issue', item: 104 }, { text: ['only the creator can delete one'], noWrite: true }),
  row('link POSTs to related_userstories and never PATCHes the story', 'work link', { type: 'story', item: '201', parent: '401' }, {
    text: ['Linked user story #2'],
    reqs: [['POST /epics/401/related_userstories', { body: { epic: 401, user_story: 201 }, exact: true }]],
    no: [['PATCH /userstories/201']],
  }),
  row('unlink DELETEs the related_userstories entry', 'work unlink', { type: 'story', item: '201', parent: '401' }, {
    text: ['Unlinked user story #2'],
    reqs: [['DELETE /epics/401/related_userstories/201']],
  }),
  steps('link and unlink refuse a story owned and assigned to another user', [
    step('work link', { type: 'story', item: 203, parent: '401' }, { err: true }),
    step('work unlink', { type: 'story', item: 203, parent: '401' }, { err: true }),
  ], { noWrite: true }),

  ...WORK_ROOTS.map(([type, id, ref, subject, root]) => row(`delete ${type} reads the item, then DELETEs ${root}/${id} and says it is permanent`, 'work delete', { type, item: id }, {
    text: [ref, subject, `id=${id}`, 'permanent'],
    reqs: [[`GET ${root}/${id}`], [`DELETE ${root}/${id}`]],
  })),
  row('delete by #ref resolves the id through by_ref', 'work delete', { type: 'issue', item: '#1', ...p1 }, {
    text: ['#1', 'Issue 1', 'id=101', 'permanent'],
    reqs: [['GET /issues/by_ref', { q: { project: '1', ref: '1' } }], ['DELETE /issues/101']],
  }),
  bad('delete without an item names the missing argument', 'work delete', { type: 'issue' }, { text: [/required/], noWrite: true }),
  bad('delete with batch items is refused', 'work delete', { type: 'issue', item: 101, items: [{ subject: 'Batch delete attempt' }] }, { text: [/create-only/], noWrite: true }),

  row('sprints list renders role-keyed points', 'sprints list', p1, { list: [': 1'], text: ['40/90pts'], not: NO_OBJECT_OR_NAN, reqs: [SPRINT_LIST] }),
  row('sprints get renders points and the sprint stories', 'sprints get', { ...p1, sprint: 'Sprint 1' }, {
    text: ['name: Sprint 1', 'points: 40/90'],
    not: NO_OBJECT_OR_NAN,
    reqs: [['GET /milestones/10'], ['GET /userstories', { q: { milestone: '10', project: '1' } }]],
  }),
  row('sprints create sends project, name and dates', 'sprints create', { ...p1, name: 'Sprint 2', start: '2026-09-01', finish: '2026-09-15' }, {
    text: ['Sprint 2'],
    reqs: [['POST /milestones', { body: { project: 1, name: 'Sprint 2', estimated_start: '2026-09-01', estimated_finish: '2026-09-15' } }]],
  }),
  bad('a 5xx on POST surfaces in-band and is not retried', 'sprints create', { ...p1, name: 'server-error-500' }, {
    reqs: [['POST /milestones', { n: 1 }]],
  }),
  row('sprints stats renders role-keyed and array points without [object Object] or NaN', 'sprints stats', { sprint: '10' }, {
    text: ['points: 40/90 (44%)', 'stories: 4/7 (57%)', 'tasks: 28/57 (49%)'],
    not: NO_OBJECT_OR_NAN,
  }),
  row('sprints review renders totals and the member breakdown', 'sprints review', { sprint: '10' }, {
    text: ['stories closed: 4/7', 'Tester User (tester) | 25pts | 1 stories | 1 tasks'],
    reqs: [['GET /sprint-review', { q: { milestone: '10' } }]],
  }),
  row('sprints close_preview renders the verdict and the suggested next sprint', 'sprints close_preview', { sprint: '10' }, {
    text: ['will close: yes', 'Sprint 2 (2026-08-16..2026-08-30)'],
    reqs: [['GET /sprint-close', { q: { milestone: '10' } }]],
  }),

  row('comments list hides soft-deleted comments and asks for type=comment', 'comments list', { type: 'issue', item: '101' }, {
    list: [': 2'],
    text: ['Sample comment text', 'Comment by another user'],
    not: ['Removed comment text'],
    reqs: [['GET /history/issue/101', { q: { type: 'comment' } }]],
  }),
  row('comments add PATCHes the item with the comment and its version', 'comments add', { type: 'issue', item: '101', text: 'Contract test comment' }, {
    reqs: [['PATCH /issues/101', { body: { comment: 'Contract test comment', version: 1 } }]],
  }),
  row('comments edit POSTs to edit_comment with the comment id', 'comments edit', { type: 'issue', item: '101', commentId: COMMENT, text: 'Edited comment content' }, {
    reqs: [['POST /history/issue/101/edit_comment', { q: { id: COMMENT }, body: { comment: 'Edited comment content' } }]],
  }),
  row('comments delete POSTs to delete_comment with the comment id', 'comments delete', { type: 'issue', item: '101', commentId: COMMENT }, {
    reqs: [['POST /history/issue/101/delete_comment', { q: { id: COMMENT } }]],
  }),
  steps('comments edit and delete refuse a comment authored by another user', [
    step('comments edit', { type: 'issue', item: '101', commentId: FOREIGN_COMMENT, text: 'Hijacked comment content' }, { err: true }),
    step('comments delete', { type: 'issue', item: '101', commentId: FOREIGN_COMMENT }, { err: true }),
  ], { noWrite: true }),

  row('attachments list scopes the query to the item and project', 'attachments list', { type: 'issue', item: '101' }, {
    list: [': 1'],
    reqs: [['GET /issues/attachments', { q: { object_id: '101', project: '1' } }]],
  }),
  row('attachments upload sends multipart form data to the issue prefix', 'attachments upload', { type: 'issue', item: '101', fileName: 'test.txt', fileContent: base64('hello attachment') }, {
    reqs: [['POST /issues/attachments', { raw: ['name="object_id"\r\n\r\n101\r\n', 'name="project"\r\n\r\n1\r\n', 'name="attached_file"; filename="test.txt"', 'Content-Type: text/plain', 'hello attachment'] }]],
  }),
  row('attachments upload for a user story hits the userstories prefix, never issues', 'attachments upload', { type: 'user_story', item: '201', fileName: 'story.txt', fileContent: base64('story attachment') }, {
    reqs: [['POST /userstories/attachments']],
    no: [['POST /issues/attachments']],
  }),
  bad('attachments upload refuses both filePath and fileContent', 'attachments upload', { type: 'issue', item: '101', filePath: '/tmp/x', fileContent: base64('x'), fileName: 'x.txt' }, { text: ['Exactly one of filePath or fileContent'], noWrite: true }),
  row('attachments download without savePath returns metadata and no bytes', 'attachments download', { type: 'issue', attachmentId: '701' }, {
    text: ['test-attachment.txt', 'savePath'],
    check: (res) => assert.equal(resourceBlocks(res), 0, 'a metadata-only download must not include file bytes'),
  }),
  row('attachments download with includeContent returns the file bytes', 'attachments download', { type: 'issue', attachmentId: '701', includeContent: true }, {
    check: (res) => assert.equal(resourceBlocks(res), 1, 'an includeContent download must include file bytes'),
  }),
  row('attachments download with savePath writes the file', 'attachments download', { type: 'issue', attachmentId: '701', savePath: savedFile }, {
    text: [savedFile],
    check: async () => assert.equal(await readFile(savedFile, 'utf8'), 'attachment-file-content'),
  }),
  bad('attachments download refuses to overwrite an existing file', 'attachments download', { type: 'issue', attachmentId: '701', savePath: existingFile }, {
    text: [/already exists|Refusing to overwrite/],
    check: async () => assert.equal(await readFile(existingFile, 'utf8'), 'original-unclobbered-content'),
  }),
  bad('attachments download refuses a foreign host and names both hosts', 'attachments download', { type: 'issue', attachmentId: '702' }, { text: ['foreign.example.com', '127.0.0.1'] }),
  bad('attachments download refuses a file: URL', 'attachments download', { type: 'issue', attachmentId: '703' }, { text: ['unsupported protocol "file:"', 'must be http: or https:'] }),
  bad('attachments download refuses a data: URL', 'attachments download', { type: 'issue', attachmentId: '704' }, { text: ['unsupported protocol "data:"', 'must be http: or https:'] }),
  bad('attachments download does not follow redirects', 'attachments download', { type: 'issue', attachmentId: '705' }, {
    reqs: [['GET /media/redirect-source.txt', { n: 1 }]],
    no: [['GET /media/redirect-target.txt']],
  }),
  bad('attachments download refuses an oversized file', 'attachments download', { type: 'issue', attachmentId: '706' }, { text: [/exceeds the maximum/] }),
  row('attachments delete reads the attachment, then DELETEs it', 'attachments delete', { type: 'issue', attachmentId: '701' }, {
    reqs: [['GET /issues/attachments/701'], ['DELETE /issues/attachments/701']],
  }),
  bad('attachments delete refuses an attachment owned by another user', 'attachments delete', { type: 'issue', attachmentId: '707' }, { noWrite: true }),

  row('wiki list scopes the query to the project', 'wiki list', p1, { list: [': 1'], reqs: [['GET /wiki', { q: { project: '1' } }]] }),
  row('wiki create POSTs the project id, slug and content', 'wiki create', { ...p1, page: 'contract-wiki', content: '# Contract Wiki Page' }, {
    reqs: [['POST /wiki', { body: { project: 1, slug: 'contract-wiki', content: '# Contract Wiki Page' } }]],
  }),
  row('wiki get resolves a slug within the project', 'wiki get', { page: 'contract-wiki', ...p1 }, {
    text: ['Slug: contract-wiki', 'Content: Wiki content markdown'],
    reqs: [['GET /wiki/by_slug', { q: { slug: 'contract-wiki', project: '1' } }]],
  }),
  row('wiki update PATCHes the content with the page version', 'wiki update', { page: 'contract-wiki', ...p1, content: '# Updated Contract Wiki Page' }, {
    reqs: [['PATCH /wiki/601', { body: { content: '# Updated Contract Wiki Page', version: 1 } }]],
  }),
  steps('wiki watch and unwatch POST to their own endpoints', [
    step('wiki watch', { page: 'contract-wiki', ...p1, watch: true }, { text: ['Watching: yes'] }),
    step('wiki watch', { page: 'contract-wiki', ...p1, watch: false }, { text: ['Watching: no'] }),
  ], { reqs: [['POST /wiki/601/watch', { n: 1 }], ['POST /wiki/601/unwatch', { n: 1 }]] }),
  row('wiki delete DELETEs the page', 'wiki delete', { page: 'contract-wiki', ...p1 }, { reqs: [['DELETE /wiki/601']] }),
  steps('wiki update and delete refuse a page owned by another user', [
    step('wiki update', { page: 'other-owner-page', ...p1, content: '# Hijacked Other Owner Page' }, { err: true }),
    step('wiki delete', { page: 'other-owner-page', ...p1 }, { err: true }),
  ], { noWrite: true }),

  row('activity today reports an empty day first', 'activity today', { project: '1' }, { text: [/^Nothing logged today/], reqs: [['GET /activity/today', { q: { project: '1' } }]] }),
  row('activity log on a task POSTs the full entry with the onsite default', 'activity log', { project: '1', minutes: 45, task: '#3' }, {
    text: [/45m/],
    reqs: [['GET /tasks/by_ref', { q: { ref: '3', project: '1' } }], ['POST /activity/entries', { body: { project: 1, minutes: 45, place: 'onsite', overtime: false, kind: 'tasks', task: 301, issue: null, title: '' }, exact: true }]],
  }),
  row('activity log of an administrative entry sends the title and no task or issue', 'activity log', {
    project: '1',
    minutes: 30,
    kind: 'administrative',
    title: 'Weekly planning',
    place: 'remote',
    overtime: true,
  }, {
    text: [/Weekly planning/],
    reqs: [['POST /activity/entries', { body: { project: 1, minutes: 30, place: 'remote', overtime: true, kind: 'administrative', task: null, issue: null, title: 'Weekly planning' }, exact: true }]],
  }),
  steps('invalid activity log combinations are rejected before any HTTP request', [
    step('activity log', { project: '1', minutes: 30, kind: 'meetings' }, { err: true, text: [/title is required/i] }),
    step('activity log', { project: '1', minutes: 30, task: '301', issue: '101' }, { err: true, text: ['exactly one of task or issue'] }),
    step('activity log', { project: '1', minutes: 30, kind: 'tasks', title: 'Not allowed' }, { err: true, text: ['not a title'] }),
    step('activity log', { project: '1', minutes: 30, kind: 'meetings', task: '301' }, { err: true, text: ['not a task or issue'] }),
  ], { quiet: true }),
  row('activity today totals the day and lists only my open assigned work', 'activity today', { project: '1' }, {
    text: [/^Logged today: 75m/, '#3 Task 1', '#1 Issue 1'],
    not: ['Colleague task', 'Finished task'],
  }),
  row('activity summary lists logged members, then idle members only', 'activity summary', { project: '1' }, {
    text: ['Alex Developer | 150m | overtime 30m | administrative 30m, tasks 120m', 'not logged: 1\nIdle Member'],
    not: ['Former Member'],
    reqs: [['GET /activity/summary', { q: { view: 'week', project: '1', at: undefined } }]],
  }),
  row('activity delete DELETEs the entry path', 'activity delete', { entry: '901' }, { text: ['901'], reqs: [['DELETE /activity/entries/901']] }),

  steps('metadata is cached per endpoint and project while work items are always refetched', [
    step('work list', { type: 'story', project: 'cached-project', assignee: 'alex' }),
    step('work list', { type: 'story', project: 'cached-project', assignee: 'alex' }),
    step('work list', { type: 'story', project: 'cached-project-b', assignee: 'alex' }),
    step('work list', { type: 'story', project: 'cached-project-b', assignee: 'alex' }),
  ], {
    reqs: [
      ['GET /projects/by_slug', { q: { slug: 'cached-project' }, n: 1 }],
      ['GET /users', { q: { project: '98' }, n: 1 }],
      ['GET /userstories', { q: { project: '98' }, n: 2 }],
      ['GET /projects/by_slug', { q: { slug: 'cached-project-b' }, n: 1 }],
      ['GET /users', { q: { project: '97' }, n: 1 }],
      ['GET /userstories', { q: { project: '97' }, n: 2 }],
    ],
  }),
  { name: 'an auth 401 never leaks the password into tool results or error chains', run: leakCheck },
];

const invariants: [string, () => void][] = [
  ['work lists ask for one server page and every other request disables pagination; all carry a Bearer token and /auth is called once', () => {
    assert.equal(requests.filter((req) => req.method === 'POST' && req.path === '/api/v1/auth').length, 1, 'the token must be cached after one login');
    const api = requests.filter((req) => req.path.startsWith('/api/v1') && req.path !== '/api/v1/auth');
    assert.ok(api.length > 20, 'expected many API requests');

    const paged = api.filter((req) => req.query['page_size'] !== undefined);
    assert.ok(paged.length >= 3, 'expected work lists to request a server page');

    for (const req of paged) {
      assert.equal(req.query['page'], '1', `${req.path} must ask for the first page`);
      assert.equal(req.headers['x-disable-pagination'], undefined, `${req.path} must not disable pagination`);
    }

    for (const req of api) {
      if (req.query['page_size'] === undefined) assert.equal(req.headers['x-disable-pagination'], 'true', `${req.method} ${req.path} missing x-disable-pagination`);
      assert.equal(req.headers['authorization'], 'Bearer contract-test-token', `${req.method} ${req.path} missing Bearer auth`);
    }
  }],
  ['every PATCH carries an integer version', () => {
    const patches = requests.filter((req) => req.method === 'PATCH');
    assert.ok(patches.length >= 5, `expected at least 5 PATCH requests, got ${patches.length}`);

    for (const req of patches) assert.ok(Number.isInteger(req.body?.['version']), `PATCH ${req.path} lacks an integer version: ${req.rawBody}`);
  }],
  ['creates send integer ids and never the deprecated projectId or userStoryId keys', () => {
    const resources: [string, string[]][] = [['issues', ['status', 'priority', 'severity', 'type']], ['userstories', ['status', 'milestone']], ['tasks', ['status', 'milestone', 'user_story']]];

    for (const [resource, keys] of resources) {
      const posts = requests.filter((req) => req.method === 'POST' && req.path === `/api/v1/${resource}`);
      assert.ok(posts.length >= 2, `expected single and batch creates for ${resource}`);

      for (const { body } of posts) {
        assert.ok(Number.isInteger(body?.['project']), `${resource} project must be an integer`);
        assert.equal(body?.['projectId'], undefined, `${resource} must not send projectId`);
        assert.equal(body?.['userStoryId'], undefined, `${resource} must not send userStoryId`);

        for (const key of keys) assert.ok(body?.[key] === undefined || body[key] === null || Number.isInteger(body[key]), `${resource} ${key} must be an integer, got ${JSON.stringify(body?.[key])}`);
      }
    }

    for (const { body } of requests.filter((req) => req.method === 'POST' && req.path === '/api/v1/tasks')) assert.ok(Number.isInteger(body?.['user_story']), 'task user_story is required and numeric');
  }],
  ['no story is ever PATCHed with an epic and no DELETE path carries #ref or undefined', () => {
    assert.deepEqual(requests.filter((req) => req.method === 'PATCH' && req.path.startsWith('/api/v1/userstories') && req.body?.['epic'] !== undefined), []);
    assert.deepEqual(requests.filter((req) => req.method === 'DELETE' && /#|undefined/.test(req.path)), []);
  }],
  ['points and roles are requested once per project because they are cached', () => {
    for (const resource of ['points', 'roles']) {
      assert.equal(requests.filter((req) => req.method === 'GET' && req.path === `/api/v1/${resource}` && req.query['project'] === '1').length, 1, `${resource} must be fetched once`);
    }
  }],
  ['identity comes from the login response: only whoami reads GET /users/me', () => {
    assert.equal(requests.filter((req) => req.method === 'GET' && req.path === '/api/v1/users/me').length, 1);
  }],
  ['no request ever reached a blocked attachment URL', () => {
    assert.deepEqual(requests.filter((req) => /foreign-attachment|passwd|\/etc\/|data-attachment|redirect-target/.test(req.path) || req.headers.host?.includes('foreign.example.com')), []);
  }],
  ['every (tool, op) pair in allTools was exercised', () => {
    const expected = allTools.flatMap((tool) => {
      const op = z.toJSONSchema(tool.inputSchema).properties?.['op'];

      return op && op !== true && Array.isArray(op.enum) ? op.enum.map((name) => `${tool.name}:${String(name)}`) : [];
    });

    assert.ok(expected.length > 0, 'derived op matrix must not be empty');
    assert.deepEqual([...exercised].sort(), expected.sort(), `unexercised: ${expected.filter((pair) => !exercised.has(pair)).join(', ')}`);
  }],
];

let failed = 0;

async function check(name: string, run: () => Promise<void> | void): Promise<void> {
  try {
    await run();
    console.error(`  ok   ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  FAIL ${name}\n       ${error instanceof Error ? error.message : String(error)}`);
  }
}

try {
  for (const scenario of rows) {
    await check(scenario.name, async () => {
      const from = requests.length;
      await scenario.run?.();

      for (const call of scenario.calls ?? []) await runCall(call);

      expectRequests(requests.slice(from), scenario);
    });
  }

  for (const [name, run] of invariants) await check(name, run);
} finally {
  await client.close();
  await fake.close();
  await rm(tmp, { recursive: true, force: true });
}

console.error(`\n${exercised.size} (tool, op) pairs exercised`);

console.error(failed ? `${failed} contract checks FAILED` : 'all contract checks passed');

process.exit(failed ? 1 : 0);
