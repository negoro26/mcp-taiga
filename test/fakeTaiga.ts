import http from 'node:http';
import { MAX_ATTACHMENT_BYTES } from '../src/constants.js';
import type { JsonBody, JsonValue } from '../src/types.js';

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: http.IncomingHttpHeaders;
  body: JsonBody | null;
  rawBody: string;
}

type Payload = JsonValue | JsonBody | JsonBody[] | Buffer;

type Reply = [status: number, body?: Payload, headers?: Record<string, string>];

interface Ctx {
  params: Record<string, string>;
  query: Record<string, string>;
  body: JsonBody;
  origin: string;
}

export type Route = [method: string, pattern: string, handle: (ctx: Ctx) => Reply];

export interface FakeServer {
  url: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

interface Fixture extends JsonBody {
  id: number;
  ref?: number;
}

const API_PREFIX = '/api/v1';

function matchPattern(pattern: string, path: string): Record<string, string> | null {
  const want = pattern.split('/');
  const have = path.split('/');

  if (want.length !== have.length) return null;
  const params: Record<string, string> = {};

  for (const [index, part] of want.entries()) {
    const actual = have[index] ?? '';

    if (part.startsWith(':')) {
      params[part.slice(1)] = actual;
    } else if (part !== actual) {
      return null;
    }
  }

  return params;
}

export async function serve(routes: Route[]): Promise<FakeServer> {
  const requests: RecordedRequest[] = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
    const chunks: Buffer[] = [];

    for await (const chunk of req) {
      chunks.push(chunk);
    }

    const rawBody = Buffer.concat(chunks).toString('utf8');
    const isJson = req.headers['content-type']?.includes('application/json') === true;
    const body: JsonBody | null = rawBody && isJson ? JSON.parse(rawBody) : null;
    const method = req.method ?? 'GET';
    const query = Object.fromEntries(url.searchParams);
    const path = url.pathname.startsWith(API_PREFIX) ? url.pathname.slice(API_PREFIX.length) : url.pathname;
    requests.push({ method, path: url.pathname, query, headers: req.headers, body, rawBody });
    let reply: Reply = [404, { _error_message: `Mock endpoint not found: ${method} ${url.pathname}` }];

    for (const [routeMethod, pattern, handle] of routes) {
      const params = routeMethod === method ? matchPattern(pattern, path) : null;

      if (params) {
        reply = handle({ params, query, body: body ?? {}, origin: `http://${req.headers.host}` });
        break;
      }
    }

    const [status, served, headers = {}] = reply;
    const pageSize = Math.min(Number(query['page_size']), 1000);
    const paginated = method === 'GET' && Array.isArray(served) && pageSize > 0 && !req.headers['x-disable-pagination'] && query['q'] !== 'nopage';
    const payload = paginated ? served.slice((Number(query['page'] ?? 1) - 1) * pageSize, Number(query['page'] ?? 1) * pageSize) : served;

    if (paginated) headers['x-pagination-count'] = String(served.length);

    if (Buffer.isBuffer(payload)) {
      res.writeHead(status, headers);
      res.end(payload);
    } else {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(payload === undefined ? undefined : JSON.stringify(payload));
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();

  if (!(address instanceof Object)) throw new Error('fake Taiga failed to bind a port');

  return {
    url: `http://127.0.0.1:${address.port}${API_PREFIX}`,
    requests,
    close: () => new Promise<void>((resolve) => {
      server.close(() => { resolve(); });
    }),
  };
}

export const authRejectingRoutes: Route[] = [
  ['POST', '/auth', () => [401, { _error_message: 'Invalid credentials' }]],
];

const tester = { id: 1, username: 'tester', full_name_display: 'Tester User' };
const users = [tester, { id: 2, username: 'alex', full_name_display: 'Alex Developer' }, { id: 3, username: 'jsmith', full_name_display: 'John Display' }];
const dates = { created_date: '2026-08-01T00:00:00Z', modified_date: '2026-08-02T00:00:00Z' };
const sprint1 = { milestone_extra_info: { name: 'Sprint 1' }, milestone_name: 'Sprint 1' };
const inProgress = { status_extra_info: { name: 'In progress' } };

const fixture = (id: number, ref: number, subject: string, extra: JsonBody = {}): Fixture => ({
  id, ref, subject, project: 1, version: 1, status_extra_info: { name: 'New' }, ...dates, ...extra,
});

const named = (firstId: number, ...names: string[]): JsonBody[] => names.map((name, index) => ({ id: firstId + index, name }));

const taxonomy: [string, JsonBody[]][] = [
  ['/issue-statuses', named(11, 'New', 'In progress', 'Closed')],
  ['/userstory-statuses', named(51, 'New', 'In progress', 'Done')],
  ['/task-statuses', named(61, 'New', 'In progress', 'Closed')],
  ['/epic-statuses', named(71, 'New', 'In progress', 'Closed')],
  ['/priorities', named(21, 'Low', 'Normal', 'High')],
  ['/severities', named(31, 'Minor', 'Normal', 'Critical')],
  ['/issue-types', named(41, 'Bug', 'Question', 'Enhancement')],
  ['/points', [{ id: 217, name: '?', value: null }, { id: 220, name: '1', value: 1 }, { id: 222, name: '3', value: 3 }, { id: 312, name: '50', value: 50 }]],
  ['/roles', [{ id: 133, name: 'Story Points', computable: true }, { id: 134, name: 'Product Owner', computable: false }, { id: 135, name: 'UX Designer', computable: false }]],
];

const project = (id: number, slug: string, name: string): JsonBody => ({
  id,
  name,
  slug,
  description: 'Test Project',
  total_memberships: 3,
  is_private: false,
  owner: tester,
  is_epics_activated: true,
  is_backlog_activated: true,
  is_kanban_activated: true,
  is_wiki_activated: true,
  is_issues_activated: true,
});

const projects = [project(1, 'project-1', 'Project 1'), project(98, 'cached-project', 'Cached Project'), project(97, 'cached-project-b', 'Cached Project B'), project(99, 'throttle-recover', 'Throttle Recover')];

const issues = [
  fixture(101, 1, 'Issue 1', {
    owner: 1,
    ...inProgress,
    priority_extra_info: { name: 'High' },
    severity_extra_info: { name: 'Critical' },
    type_extra_info: { name: 'Bug' },
    assigned_to_extra_info: tester,
    milestone_extra_info: { name: 'Sprint 1' },
    description: 'Test issue description',
    tags: ['bug'],
  }),
  fixture(102, 2, 'Long Description Issue', { description: 'A'.repeat(2500) }),
  fixture(103, 3, 'Other Owner Issue', { owner: 2 }),
  fixture(104, 4, 'Other Owner Assigned Issue', { owner: 2, assigned_to: 1, assigned_to_extra_info: tester }),
  fixture(105, 5, 'Ownerless Issue'),
  fixture(106, 6, 'Multi Assignee Issue', { owner: 99, assigned_users: [1] }),
];

const bulkIssues = Array.from({ length: 60 }, (_, index) => fixture(200 + index, 200 + index, `Bulk issue ${index + 1}`));
const hugeIssues = Array.from({ length: 1100 }, (_, index) => fixture(2000 + index, 2000 + index, `Huge issue ${index + 1}`));

const stories = [
  fixture(201, 2, 'Story 1', {
    owner: 1,
    ...inProgress,
    ...sprint1,
    assigned_users: [1, 2],
    assigned_to: 2,
    assigned_to_extra_info: users[1],
    description: 'Test story description',
    tags: ['feature'],
    points: { '133': 217 },
    total_points: null,
    tasks: [],
  }),
  fixture(202, 20, 'Story 2', { owner: 1, ...inProgress, assigned_users: [1], assigned_to: 1, assigned_to_extra_info: tester }),
  fixture(203, 21, 'Foreign Owner Story', { owner: 2, assigned_users: [2], assigned_to: 2, assigned_to_extra_info: users[1] }),
  fixture(204, 22, 'Other Project Story', { owner: 1, project: 2 }),
];

const tasks = [
  fixture(301, 3, 'Task 1', {
    owner: 1,
    ...inProgress,
    user_story: 201,
    user_story_extra_info: { ref: 2, subject: 'Story 1' },
    assigned_to_extra_info: tester,
  }),
];

const epics = [fixture(401, 4, 'Epic 1', { owner: 1, ...inProgress, color: '#FF5733', user_stories: [], user_stories_counts: { total: 0, progress: 0 } })];

const wikiPage = (id: number, slug: string, owner: number, content: string): Fixture => ({
  id, slug, project: 1, version: 1, content, ...dates, watchers: [], owner, last_modifier: 2,
});

const sprint = {
  id: 10,
  name: 'Sprint 1',
  slug: 'sprint-1',
  project: 1,
  estimated_start: '2026-08-01',
  estimated_finish: '2026-08-15',
  closed: false,
  total_points: { '133': 90 },
  closed_points: [40],
};

const historyEntry = (id: string, user: JsonValue, comment: string, extra: JsonBody = {}): JsonBody => ({
  id, user, created_at: '2026-08-01T12:00:00Z', comment, edit_comment_date: null, delete_comment_date: null, ...extra,
});

const attachment = (id: number, name: string, url: string, extra: JsonBody = {}): JsonBody => ({
  id, name, size: 24, url, created_date: '2026-08-01T00:00:00Z', ...extra,
});

const notFound = (): Reply => [404, { _error_message: 'Not found' }];

function workRoutes(name: string, rows: Fixture[], list: () => Reply = () => [200, rows]): Route[] {
  const find = (id: string): Fixture | undefined => rows.find((row) => row.id === Number(id));

  return [
    ['GET', `/${name}/by_ref`, ({ query }) => { const row = rows.find((r) => r.ref === Number(query['ref']));

 return row ? [200, row] : notFound(); }],
    ['GET', `/${name}/:id`, ({ params }) => { const row = find(params['id'] ?? '');

 return row ? [200, row] : notFound(); }],
    ['GET', `/${name}`, list],
    ['POST', `/${name}`, ({ body }) => [201, { ...rows[0], subject: body['subject'] ?? rows[0]?.subject, project: Number(body['project']) || 1 }]],
    ['PATCH', `/${name}/:id`, ({ params, body }) => { const row = find(params['id'] ?? '');

 return row ? [200, { ...row, subject: body['subject'] ?? row.subject, version: (Number(body['version']) || 1) + 1 }] : notFound(); }],
    ['DELETE', `/${name}/:id`, () => [204]],
  ];
}

export function taigaRoutes(): Route[] {
  const logged: JsonBody[] = [];
  let recoverHits = 0;

  const wiki = [wikiPage(601, 'home', 1, 'Wiki content markdown'), wikiPage(602, 'other-owner-page', 2, 'Wiki page owned by another user')];

  const attachmentRoutes = ['issues', 'userstories', 'tasks', 'epics', 'wiki'].flatMap((entity): Route[] => [
    ['GET', `/${entity}/attachments`, ({ origin }) => [200, [{ ...attachment(701, 'test-attachment.txt', `${origin}/media/test-attachment.txt`), description: 'Test attachment description' }]]],
    ['POST', `/${entity}/attachments`, ({ origin }) => [201, attachment(701, 'uploaded-file.txt', `${origin}/media/uploaded-file.txt`)]],
    ['DELETE', `/${entity}/attachments/:id`, () => [204]],
    ['GET', `/${entity}/attachments/:id`, ({ params, origin }) => {
      const media = (file: string): string => `${origin}/media/${file}`;

      switch (params['id']) {
        case '702': return [200, attachment(702, 'foreign-attachment.txt', 'http://foreign.example.com/media/foreign-attachment.txt')];
        case '703': return [200, attachment(703, 'passwd', 'file:///etc/passwd', { size: 100 })];
        case '704': return [200, attachment(704, 'data-attachment.txt', 'data:text/plain;base64,SGVsbG8=', { size: 100 })];
        case '705': return [200, attachment(705, 'redirect-attachment.txt', media('redirect-source.txt'))];
        case '706': return [200, attachment(706, 'oversized-attachment.bin', media('oversized-attachment.bin'), { size: MAX_ATTACHMENT_BYTES + 1 })];
        case '707': return [200, attachment(707, 'other-owner-attachment.txt', media('other-owner-attachment.txt'), { owner: 2 })];
        default: return [200, attachment(701, 'test-attachment.txt', media('test-attachment.txt'), { owner: 1 })];
      }
    }],
  ]);

  return [
    ['GET', '/media/redirect-source.txt', ({ origin }) => [302, undefined, { Location: `${origin}/media/redirect-target.txt` }]],
    ['GET', '/media/redirect-target.txt', () => [200, Buffer.from('redirected-target-content'), { 'Content-Type': 'text/plain' }]],
    ['GET', '/media/oversized-attachment.bin', () => [200, Buffer.alloc(MAX_ATTACHMENT_BYTES + 1), { 'Content-Length': String(MAX_ATTACHMENT_BYTES + 1) }]],
    ['GET', '/media/:file', () => [200, Buffer.from('attachment-file-content'), { 'Content-Type': 'text/plain' }]],

    ['POST', '/auth', () => [200, { auth_token: 'contract-test-token', refresh: 'contract-test-refresh', ...tester }]],
    ['GET', '/users/me', () => [200, tester]],
    ['GET', '/users', () => [200, users]],

    ['GET', '/projects/by_slug', ({ query }) => {
      const slug = query['slug'];

      if (slug === 'throttle-giveup') return [429, { _error_message: 'Too Many Requests' }, { 'Retry-After': '120' }];
      recoverHits += slug === 'throttle-recover' ? 1 : 0;

      if (slug === 'throttle-recover' && recoverHits === 1) return [429, { _error_message: 'Too Many Requests' }, { 'Retry-After': '0' }];
      const found = projects.find((p) => p['slug'] === slug);

      return found ? [200, found] : notFound();
    }],
    ['GET', '/projects', () => [200, [projects[0] ?? {}]]],

    ...taxonomy.map(([path, items]): Route => ['GET', path, () => [200, items]]),

    ['GET', '/milestones/:id/stats', () => [200, {
      name: 'Sprint 1',
      estimated_start: '2026-08-01',
      estimated_finish: '2026-08-15',
      total_points: { '133': 90 },
      completed_points: [40],
      total_userstories: 7,
      completed_userstories: 4,
      total_tasks: 57,
      completed_tasks: 28,
      total_hours: 20,
      completed_hours: 10,
    }]],
    ['GET', '/milestones/:id', () => [200, { ...sprint, user_stories: [] }]],
    ['GET', '/milestones', () => [200, [sprint]]],
    ['POST', '/milestones', ({ body }) => (body['name'] === 'server-error-500'
      ? [500, { _error_message: 'Internal Server Error' }]
      : [201, { ...sprint, id: 10, name: body['name'], slug: 'sprint-2', estimated_start: body['estimated_start'] ?? '2026-09-01', estimated_finish: body['estimated_finish'] ?? '2026-09-15', total_points: 0, closed_points: 0 }])],
    ['POST', '/task-points', ({ body }) => [200, { task: body['task'] ?? 301, value: body['value'] ?? null }]],
    ['POST', '/task-priority', ({ body }) => [200, { task: body['task'] ?? 301, priority: body['priority'] ?? 21 }]],
    ['GET', '/sprint-review', () => [200, {
      milestone: { id: 10, name: 'Sprint 1', closed: false },
      totals: { stories_total: 7, stories_closed: 4, tasks_total: 57, tasks_closed: 28, points_closed: 40, unestimated_count: 1 },
      members: [{
        id: 1,
        username: 'tester',
        full_name: 'Tester User',
        is_member: true,
        points_closed: 25,
        unestimated_count: 0,
        closed_stories: [{ id: 201, ref: 2, subject: 'Story 1', points: 5 }],
        closed_tasks: [{ id: 301, ref: 3, subject: 'Task 1', points: 20 }],
      }],
    }]],
    ['GET', '/sprint-close', () => [200, {
      milestone: { id: 10, name: 'Sprint 1', closed: false },
      split: [{ id: 201, ref: 2, subject: 'Story 1', new_subject: 'Story 1 (Sprint 2)', tasks_carried: 2, tasks_left: 3 }],
      moved: [],
      left_open: [],
      tasks_without_story: 0,
      issues: 0,
      will_close: true,
      suggested_sprint: { name: 'Sprint 2', estimated_start: '2026-08-16', estimated_finish: '2026-08-30' },
    }]],

    ...attachmentRoutes,

    ['POST', '/issues', ({ body }) => (body['subject'] === 'FORCE_FAIL_BATCH' ? [400, { _error_message: 'Invalid issue creation' }] : [201, { ...issues[0], subject: body['subject'], project: Number(body['project']) || 1 }])],
    ['GET', '/issues', ({ query }) => [200, query['q'] === 'empty' ? [] : query['q'] === 'huge' ? hugeIssues : query['q'] === 'bulk' || query['q'] === 'nopage' ? bulkIssues : issues.slice(0, 3)]],
    ...workRoutes('issues', issues),

    ['POST', '/userstories', ({ body }) => [201, { ...stories[0], subject: body['subject'], project: Number(body['project']) || 1 }]],
    ...workRoutes('userstories', stories, () => [200, stories.slice(0, 1)]),
    ...workRoutes('tasks', tasks),

    ['POST', '/epics/:id/related_userstories', ({ body }) => [201, { id: 501, epic: 401, user_story: body['user_story'] }]],
    ['DELETE', '/epics/:id/related_userstories/:storyId', () => [204]],
    ...workRoutes('epics', epics),

    ['GET', '/wiki/by_slug', ({ query }) => {
      const slug = query['slug'] ?? 'home';
      const page = wiki.find((p) => p['slug'] === slug) ?? { ...wiki[0], slug };

      return [200, page];
    }],
    ['GET', '/wiki', () => [200, wiki.slice(0, 1)]],
    ['POST', '/wiki', ({ body }) => [201, { ...wiki[0], slug: body['slug'], content: body['content'] ?? '', project: Number(body['project']) || 1 }]],
    ['POST', '/wiki/:id/watch', () => [200, {}]],
    ['POST', '/wiki/:id/unwatch', () => [200, {}]],
    ['GET', '/wiki/:id', ({ params }) => [200, wiki.find((p) => p.id === Number(params['id'])) ?? wiki[0] ?? {}]],
    ['PATCH', '/wiki/:id', ({ params, body }) => [200, { ...wiki.find((p) => p.id === Number(params['id'])), version: (Number(body['version']) || 1) + 1, content: body['content'] }]],
    ['DELETE', '/wiki/:id', () => [204]],

    ['POST', '/history/:kind/:id/edit_comment', () => [200, {}]],
    ['POST', '/history/:kind/:id/delete_comment', () => [200, {}]],
    ['GET', '/history/:kind/:id', () => [200, [
      historyEntry('11111111-1111-1111-1111-111111111111', { id: 1, pk: 1, name: 'Tester User', username: 'tester' }, 'Sample comment text'),
      historyEntry('22222222-2222-2222-2222-222222222222', { id: 2, pk: 2, name: 'Alex Developer', username: 'alex' }, 'Comment by another user'),
      historyEntry('33333333-3333-3333-3333-333333333333', { id: 1, pk: 1, name: 'Tester User', username: 'tester' }, 'Removed comment text', { delete_comment_date: '2026-08-03T00:00:00Z' }),
    ]]],


    ['GET', '/activity/today', () => [200, {
      today: '2026-11-24',
      can_log: true,
      mine: logged,
      tasks: [
        { id: 301, ref: 3, subject: 'Task 1', mine: true, closed: false },
        { id: 302, ref: 4, subject: 'Colleague task', mine: false, closed: false },
        { id: 303, ref: 5, subject: 'Finished task', mine: true, closed: true },
      ],
      issues: [{ id: 101, ref: 1, subject: 'Issue 1', mine: true, closed: false }],
    }]],
    ['GET', '/activity/summary', ({ query }) => [200, {
      view: query['view'] ?? 'week',
      period: { label: 'Week 48', start: '2026-11-23', end: '2026-11-29', sprint_id: null },
      prev: '2026-11-16',
      next: null,
      rows: [
        { user: { id: 2, name: 'Alex Developer' }, member: true, total: 150, overtime: 30, by_kind: { learning: 0, research: 0, administrative: 30, meetings: 0, tasks: 120 } },
        { user: { id: 3, name: 'Idle Member' }, member: true, total: 0, overtime: 0, by_kind: { learning: 0, research: 0, administrative: 0, meetings: 0, tasks: 0 } },
        { user: { id: 4, name: 'Former Member' }, member: false, total: 0, overtime: 0, by_kind: { learning: 0, research: 0, administrative: 0, meetings: 0, tasks: 0 } },
      ],
    }]],
    ['GET', '/activity/item-time', ({ query }) => (query['task'] === '301'
      ? [200, { logged: 0, mine_today: 0, can_log: true }]
      : [500, { _error_message: 'item-time unavailable' }])],
    ['POST', '/activity/entries', ({ body }) => {
      const entry: JsonBody = {
        id: 900 + logged.length + 1,
        date: '2026-11-24',
        minutes: Number(body['minutes']),
        place: body['place'] === 'remote' ? 'remote' : 'onsite',
        overtime: body['overtime'] === true,
        kind: body['task'] || body['issue'] ? 'tasks' : 'administrative',
        title: String(body['title'] ?? ''),
        task: body['task'] ? { id: Number(body['task']), ref: 3, subject: 'Task 1' } : null,
        issue: null,
      };

      logged.push(entry);

      return [201, entry];
    }],
    ['DELETE', '/activity/entries/:id', () => [204]],
  ];
}
