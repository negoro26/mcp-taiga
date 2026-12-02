const edit = (file, find, replace, count = 1) => ({ file, find, replace, count });

const FIX_STALE_401 = [
  edit('src/api.ts', 'let tokenExpiresAt = 0;', 'let tokenExpiresAt = 0;\nlet generation = 0;'),
  edit('src/api.ts', '    token = data.auth_token;\n', '    token = data.auth_token;\n    generation += 1;\n'),
  edit('src/api.ts', "  headers.set('Authorization', `Bearer ${await getToken()}`);", "  const sentGeneration = (await getToken(), generation);\n  headers.set('Authorization', `Bearer ${token}`);"),
  edit('src/api.ts', '  if (!response.ok) throw responseError(response, await parseResponse<TaigaErrorBody>(response));\n\n  return parseResponse<T>(response);', '  if (!response.ok) throw Object.assign(responseError(response, await parseResponse<TaigaErrorBody>(response)), { sentGeneration });\n\n  return parseResponse<T>(response);'),
  edit('src/api.ts', '      if (status === 401 && token) {\n        token = null;', '      if (status === 401) {\n        if (generation === (err as { sentGeneration?: number }).sentGeneration) token = null;'),
];

export const MUTANTS = [
  {
    name: 'search-params-unencoded',
    kind: 'break',
    edits: [edit('src/api.ts', 'url.searchParams.append(key, String(value));', 'url.search += `${url.search ? \'&\' : \'?\'}${key}=${String(value)}`;')],
    catches: ['PATH-1'],
  },
  {
    name: 'comment-id-unencoded',
    kind: 'break',
    edits: [edit('src/tools/comments.ts', 'edit_comment?id=${encodeURIComponent(commentId)}', 'edit_comment?id=${commentId}')],
    catches: ['PATH-3'],
  },
  {
    name: 'readonly-guard-removed',
    kind: 'break',
    edits: [edit('src/api.ts', "if (method !== 'GET' && isReadOnly()) {", 'if (false) {')],
    catches: ['RO-1', 'RO-2'],
  },
  {
    name: 'readonly-guard-skips-patch',
    kind: 'break',
    edits: [edit('src/api.ts', "if (method !== 'GET' && isReadOnly()) {", "if (method !== 'GET' && method !== 'PATCH' && isReadOnly()) {")],
    catches: ['RO-1', 'RO-2'],
  },
  {
    name: 'readonly-flag-case-sensitive',
    kind: 'break',
    edits: [edit('src/api.ts', "(process.env.TAIGA_READONLY ?? '').trim().toLowerCase()", "(process.env.TAIGA_READONLY ?? '').trim()")],
    catches: ['RO-4'],
  },
  {
    name: 'readonly-flag-more-spellings',
    kind: 'fix',
    edits: [edit('src/api.ts', "return flag === '1' || flag === 'true' || flag === 'yes';", "return ['1', 'true', 'yes', 'on', 'y', 't', 'enable', 'enabled'].includes(flag);")],
    catches: ['RO-3'],
  },
  {
    name: 'tools-filter-case-sensitive',
    kind: 'break',
    edits: [edit('src/api.ts', 'name.trim().toLowerCase()', 'name.trim()')],
    catches: ['TOOLS-1'],
  },
  {
    name: 'unknown-tool-accepted',
    kind: 'break',
    edits: [edit('src/tools/index.ts', 'if (!valid.has(name)) {', 'if (false) {')],
    catches: ['TOOLS-2'],
  },
  {
    name: 'nudge-ignores-tool-filter',
    kind: 'break',
    edits: [edit('src/tools/work.ts', "if (requestedToolNames()?.includes('activity') === false) return '';", 'void requestedToolNames;')],
    catches: ['TOOLS-3'],
  },
  {
    name: 'token-lives-24h',
    kind: 'break',
    edits: [edit('src/api.ts', 'Date.now() + 12 * 60 * 60 * 1000', 'Date.now() + 24 * 60 * 60 * 1000')],
    catches: ['AUTH-1'],
  },
  {
    name: 'missing-credentials-unchecked',
    kind: 'break',
    edits: [edit('src/api.ts', 'if (!isConfigured()) {', 'if (false) {')],
    catches: ['AUTH-2'],
  },
  {
    name: 'throttle-never-decremented',
    kind: 'break',
    edits: [edit('src/api.ts', '        throttleRetries -= 1;\n', '')],
    catches: ['RETRY-1', 'RETRY-3'],
  },
  {
    name: 'throttle-wait-cap-raised',
    kind: 'break',
    edits: [edit('src/api.ts', 'const MAX_THROTTLE_WAIT_MS = 5000;', 'const MAX_THROTTLE_WAIT_MS = 500000;')],
    catches: ['RETRY-1', 'RETRY-3'],
  },
  {
    name: 'throttle-retries-five',
    kind: 'break',
    edits: [edit('src/api.ts', 'let throttleRetries = 2;', 'let throttleRetries = 5;')],
    catches: ['RETRY-1', 'RETRY-3'],
  },
  {
    name: 'no-retry-on-401',
    kind: 'break',
    edits: [edit('src/api.ts', 'if (status === 401 && token) {', 'if (status === 401 && token && Date.now() < 0) {')],
    catches: ['RETRY-1', 'RETRY-2'],
  },
  {
    name: 'retry-reuses-rejected-token',
    kind: 'break',
    edits: [edit('src/api.ts', 'if (status === 401 && token) {\n        token = null;\n', 'if (status === 401 && token) {\n')],
    catches: ['RETRY-2'],
  },
  {
    name: 'concurrent-401-generation-guard',
    kind: 'fix',
    edits: FIX_STALE_401,
    catches: ['RETRY-4', 'RETRY-5'],
  },
  {
    name: 'metadata-ttl-doubled',
    kind: 'break',
    edits: [edit('src/api.ts', 'const METADATA_TTL_MS = 60_000;', 'const METADATA_TTL_MS = 120_000;')],
    catches: ['META-1'],
  },
  {
    name: 'metadata-expiry-inclusive',
    kind: 'break',
    edits: [edit('src/api.ts', 'hit.expires > Date.now()', 'hit.expires >= Date.now()')],
    catches: ['META-1'],
  },
  {
    name: 'metadata-key-ignores-params',
    kind: 'break',
    edits: [edit('src/api.ts', 'const key = `${path} ${JSON.stringify(params ?? {})}`;', 'const key = path;')],
    catches: ['META-1'],
  },
  {
    name: 'login-keeps-metadata',
    kind: 'break',
    edits: [edit('src/api.ts', '  clearMetadata();\n\n    return data;', '\n    return data;')],
    catches: ['META-2'],
  },
  {
    name: 'users-consumed-from-cache',
    kind: 'break',
    edits: [edit('src/taiga.ts', 'return new Map(users.map((u) =>', 'users.pop();\n\n  return new Map(users.map((u) =>')],
    catches: ['LIST-2'],
  },
  {
    name: 'delete-allowed-for-assignee',
    kind: 'break',
    edits: [edit('src/taiga.ts', "if (access === 'update' && (record.assigned_to === me", 'if ((record.assigned_to === me')],
    catches: ['OWN-1'],
  },
  {
    name: 'unreported-owner-accepted',
    kind: 'break',
    edits: [edit('src/taiga.ts', 'if (owner === undefined || owner === null) {', 'if (false) {')],
    catches: ['OWN-1'],
  },
  {
    name: 'empty-string-is-numeric',
    kind: 'break',
    edits: [edit('src/taiga.ts', '  if (text.length === 0) return false;\n', '')],
    catches: ['ID-1'],
  },
  {
    name: 'resolve-item-untrimmed',
    kind: 'break',
    edits: [edit('src/taiga.ts', 'const raw = String(identifier).trim();\n\n  if (raw.startsWith', 'const raw = String(identifier);\n\n  if (raw.startsWith')],
    catches: ['ID-2'],
  },
  {
    name: 'slug-trimmed',
    kind: 'break',
    edits: [edit('src/taiga.ts', 'getMetadata<TaigaProject>(`${API_ENDPOINTS.PROJECTS}/by_slug`, { slug: projectIdentifier })', 'getMetadata<TaigaProject>(`${API_ENDPOINTS.PROJECTS}/by_slug`, { slug: String(projectIdentifier).trim() })')],
    catches: ['ID-3'],
  },
  {
    name: 'project-path-uses-trimmed-number',
    kind: 'fix',
    edits: [edit('src/taiga.ts', '`${API_ENDPOINTS.PROJECTS}/${projectIdentifier}`', '`${API_ENDPOINTS.PROJECTS}/${Number(projectIdentifier)}`')],
    catches: ['PATH-4'],
  },
  {
    name: 'attachment-id-must-be-digits',
    kind: 'fix',
    edits: [
      edit('src/tools/attachments.ts', "import { assertWritable, resolveItem, itemType, resolveWikiPage } from '../taiga.js';", "import { assertWritable, isNumericId, resolveItem, itemType, resolveWikiPage } from '../taiga.js';"),
      edit('src/tools/attachments.ts', 'const id = Number(attachmentId);', 'const id = isNumericId(attachmentId) ? Number(attachmentId) : Number.NaN;', 2),
    ],
    catches: ['PATH-5'],
  },
  {
    name: 'api-path-must-stay-under-base',
    kind: 'fix',
    edits: [edit('src/api.ts', '  for (const [key, value] of Object.entries(params ?? {})) {', "  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) throw new Error('path leaves the API base');\n\n  for (const [key, value] of Object.entries(params ?? {})) {")],
    catches: ['PATH-2', 'PATH-2b'],
  },
  {
    name: 'closed-sprints-included',
    kind: 'break',
    edits: [edit('src/taiga.ts', 'sprints.filter((s) => s.closed !== true)', 'sprints.filter(() => true)')],
    catches: ['SPR-1'],
  },
  {
    name: 'earliest-sprint-first',
    kind: 'break',
    edits: [edit('src/taiga.ts', 'start(b).localeCompare(start(a))', 'start(a).localeCompare(start(b))')],
    catches: ['SPR-1'],
  },
  {
    name: 'sprint-clear-word-dropped',
    kind: 'break',
    edits: [edit('src/taiga.ts', "new Set(['null', 'none', 'remove'])", "new Set(['null', 'remove'])")],
    catches: ['SPR-2'],
  },
  {
    name: 'sprint-clear-rejected-on-reads',
    kind: 'fix',
    edits: [
      edit('src/tools/sprints.ts', 'sprintId = await resolveSprintId(project, sprint);', "sprintId = await resolveSprintId(project, sprint);\n\n            if (sprintId === null) throw new Error('Sprint identifier does not name a sprint.');", 4),
      edit('src/tools/work.ts', 'params.milestone = await resolveSprintId(projectId, filters.sprint);', "params.milestone = (await resolveSprintId(projectId, filters.sprint)) ?? 'null';"),
    ],
    catches: ['SPR-3'],
  },
  {
    name: 'ambiguous-member-refused',
    kind: 'fix',
    edits: [edit('src/taiga.ts', "  const match = users.find((u) => [u.username, u.full_name, u.full_name_display, u.email]\n    .some((value) => value?.toLowerCase() === needle));\n", "  const found = users.filter((u) => [u.username, u.full_name, u.full_name_display, u.email].some((value) => value?.toLowerCase() === needle));\n\n  if (found.length > 1) throw new Error('ambiguous member');\n  const match = found[0];\n")],
    catches: ['ID-4'],
  },
  {
    name: 'one-line-drops-carriage-return',
    kind: 'break',
    edits: [edit('src/format.ts', "['\\n', '\\r', '\\t', '\\f', '\\v']", "['\\n', '\\t', '\\f', '\\v']")],
    catches: ['FMT-1'],
  },
  {
    name: 'sprint-name-unflattened',
    kind: 'break',
    edits: [edit('src/format.ts', '`${sprint.id} ${oneLine(sprint.name)}`', '`${sprint.id} ${sprint.name}`')],
    catches: ['FMT-1', 'FMT-3'],
  },
  {
    name: 'one-line-covers-unicode-breaks',
    kind: 'fix',
    edits: [edit('src/format.ts', "['\\n', '\\r', '\\t', '\\f', '\\v']", "['\\n', '\\r', '\\t', '\\f', '\\v', '\\u0085', '\\u2028', '\\u2029', '\\u001c', '\\u001d', '\\u001e']")],
    catches: ['FMT-2'],
  },
  {
    name: 'member-names-flattened',
    kind: 'fix',
    edits: [
      edit('src/format.ts', 'function oneLine(', 'export function oneLine('),
      edit('src/tools/sprints.ts', "import { sprintLine, workLine, details, listing, day, pointsSum } from '../format.js';", "import { sprintLine, workLine, details, listing, day, pointsSum, oneLine } from '../format.js';"),
      edit('src/tools/sprints.ts', '`${m.full_name} (${m.username}) |', '`${oneLine(m.full_name)} (${oneLine(m.username)}) |'),
      edit('src/tools/activity.ts', "import { activityItemLine, activityLine, activityMemberLine, details, listing } from '../format.js';", "import { activityItemLine, activityLine, activityMemberLine, details, listing, oneLine } from '../format.js';"),
      edit('src/tools/activity.ts', 'idle.push(row.user.name);', 'idle.push(oneLine(row.user.name));'),
    ],
    catches: ['FMT-4'],
  },
  {
    name: 'list-off-by-one',
    kind: 'break',
    edits: [edit('src/tools/work.ts', 'all.slice(0, limit ?? MAX_LIST_ROWS)', 'all.slice(0, (limit ?? MAX_LIST_ROWS) - 1)')],
    catches: ['LIST-1'],
  },
  {
    name: 'list-total-is-shown-count',
    kind: 'break',
    edits: [edit('src/tools/work.ts', 'rows.map((r) => workLine(r, namesById)), all.length)', 'rows.map((r) => workLine(r, namesById)), rows.length)')],
    catches: ['LIST-1'],
  },
  {
    name: 'pagination-header-dropped',
    kind: 'break',
    edits: [edit('src/api.ts', "  headers.set('x-disable-pagination', 'true');\n", '')],
    catches: ['LIST-2'],
  },
  {
    name: 'attachment-id-not-validated',
    kind: 'break',
    edits: [
      edit('src/tools/attachments.ts', 'if (!id || Number.isNaN(id)) {', 'if (false) {', 2),
      edit('src/tools/attachments.ts', 'await get<TaigaAttachment>(`${meta.attachments}/${id}`);\n\n        if (!attachment?.url)', 'await get<TaigaAttachment>(`${meta.attachments}/${attachmentId}`);\n\n        if (!attachment?.url)'),
    ],
    catches: ['PATH-3'],
  },
  {
    name: 'task-accepts-severity',
    kind: 'break',
    edits: [edit('src/tools/work.ts', "'parent', 'points', 'priority', 'blocked'", "'parent', 'points', 'priority', 'severity', 'blocked'")],
    catches: ['PAY-1'],
  },
  {
    name: 'issue-gets-default-sprint',
    kind: 'break',
    edits: [edit('src/tools/work.ts', "if (sprint === undefined && (type === 'story' || type === 'task')) {", 'if (sprint === undefined) {')],
    catches: ['PAY-1'],
  },
  {
    name: 'batch-aborts-on-first-failure',
    kind: 'break',
    edits: [edit('src/tools/work.ts', 'failedList.push({ item: it, error: err instanceof Error ? err.message : String(err) });', 'throw err;')],
    catches: ['PAY-2'],
  },
  {
    name: 'work-color-argument-added',
    kind: 'fix',
    edits: [
      edit('src/tools/work.ts', "  dueDate: z.string().optional().describe('Due date YYYY-MM-DD (\"none\" to clear)'),", "  dueDate: z.string().optional().describe('Due date YYYY-MM-DD (\"none\" to clear)'),\n  color: z.string().optional().describe('Epic color'),"),
      edit('src/tools/work.ts', '  blockedNote,\n  dueDate,\n}: Args)', '  blockedNote,\n  dueDate,\n  color,\n}: Args)'),
      edit('src/tools/work.ts', '      blockedNote,\n      dueDate,\n    });', '      blockedNote,\n      dueDate,\n      color,\n    });', 2),
    ],
    catches: ['PAY-4'],
  },
  {
    name: 'activity-issue-sets-task',
    kind: 'break',
    edits: [edit('src/tools/activity.ts', "task: link?.type === 'task' ? link.id : null,", 'task: link ? link.id : null,')],
    catches: ['ACT-1'],
  },
  {
    name: 'activity-title-allowed-with-task',
    kind: 'break',
    edits: [edit('src/tools/activity.ts', '    if (title) {\n      throw new Error(\'kind "tasks" takes a task or issue, not a title.\');\n    }\n', '')],
    catches: ['ACT-1'],
  },
  {
    name: 'download-host-unchecked',
    kind: 'break',
    edits: [edit('src/tools/attachments.ts', 'if (downloadUrl.hostname !== taigaUrl.hostname) {', 'if (false) {')],
    catches: ['ATT-1'],
  },
  {
    name: 'download-origin-checked',
    kind: 'fix',
    edits: [edit('src/tools/attachments.ts', 'if (downloadUrl.hostname !== taigaUrl.hostname) {', 'if (downloadUrl.origin !== taigaUrl.origin) {')],
    catches: ['ATT-2'],
  },
  {
    name: 'task-add-on-failure-reported-as-created',
    kind: 'fix',
    edits: [
      edit('src/tools/work.ts', `    const created = await post<TaigaWorkItem>(meta.path, payload);

    if (type === 'task') {
      if (points !== undefined) {
        await post(API_ENDPOINTS.TASK_POINTS, { task: created.id, value: points });
      }

      if (prioId !== undefined) {
        await post(API_ENDPOINTS.TASK_PRIORITY, { task: created.id, priority: prioId });
      }
    }

    return createSuccessResponse(\`Created \${meta.label.toLowerCase()}:\\n\${workLine(created)}\`);`, `    const created = await post<TaigaWorkItem>(meta.path, payload);
    let warning = '';

    if (type === 'task') {
      try {
        if (points !== undefined) await post(API_ENDPOINTS.TASK_POINTS, { task: created.id, value: points });

        if (prioId !== undefined) await post(API_ENDPOINTS.TASK_PRIORITY, { task: created.id, priority: prioId });
      } catch (error) {
        warning = \`\\nWarning: created, but points or priority failed: \${error instanceof Error ? error.message : String(error)}\`;
      }
    }

    return createSuccessResponse(\`Created \${meta.label.toLowerCase()}:\\n\${workLine(created)}\${warning}\`);`),
      edit('src/tools/work.ts', `            if (it.points !== undefined) {
              await post(API_ENDPOINTS.TASK_POINTS, { task: created.id, value: it.points });
            }

            if (prioId !== undefined) {
              await post(API_ENDPOINTS.TASK_PRIORITY, { task: created.id, priority: prioId });
            }
`, `            try {
              if (it.points !== undefined) await post(API_ENDPOINTS.TASK_POINTS, { task: created.id, value: it.points });

              if (prioId !== undefined) await post(API_ENDPOINTS.TASK_PRIORITY, { task: created.id, priority: prioId });
            } catch (error) {
              void error;
            }
`),
    ],
    catches: ['PAY-3'],
  },
];
