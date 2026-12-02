const edit = (file, find, replace, count = 1) => ({ file, find, replace, count });

export const MUTANTS = [
  {
    name: 'search-params-unencoded',
    edits: [edit('src/api.ts', 'url.searchParams.append(key, String(value));', 'url.search += `${url.search ? \'&\' : \'?\'}${key}=${String(value)}`;')],
    catches: ['PATH-1'],
  },
  {
    name: 'comment-id-unencoded',
    edits: [edit('src/tools/comments.ts', 'edit_comment?id=${encodeURIComponent(commentId)}', 'edit_comment?id=${commentId}')],
    catches: ['PATH-3'],
  },
  {
    name: 'readonly-guard-removed',
    edits: [edit('src/api.ts', "if (method !== 'GET' && isReadOnly()) {", 'if (false) {')],
    catches: ['RO-1', 'RO-2'],
  },
  {
    name: 'readonly-guard-skips-patch',
    edits: [edit('src/api.ts', "if (method !== 'GET' && isReadOnly()) {", "if (method !== 'GET' && method !== 'PATCH' && isReadOnly()) {")],
    catches: ['RO-1', 'RO-2'],
  },
  {
    name: 'readonly-flag-case-sensitive',
    edits: [edit('src/api.ts', "(process.env.TAIGA_READONLY ?? '').trim().toLowerCase()", "(process.env.TAIGA_READONLY ?? '').trim()")],
    catches: ['RO-3', 'RO-4'],
  },
  {
    name: 'readonly-flag-allowlist',
    edits: [edit('src/api.ts', "return !READONLY_OFF.includes((process.env.TAIGA_READONLY ?? '').trim().toLowerCase());", "void READONLY_OFF;\n  const flag = (process.env.TAIGA_READONLY ?? '').trim().toLowerCase();\n\n  return flag === '1' || flag === 'true' || flag === 'yes';")],
    catches: ['RO-3'],
  },
  {
    name: 'tools-filter-case-sensitive',
    edits: [edit('src/api.ts', 'name.trim().toLowerCase()', 'name.trim()')],
    catches: ['TOOLS-1'],
  },
  {
    name: 'unknown-tool-accepted',
    edits: [edit('src/tools/index.ts', 'if (!valid.has(name)) {', 'if (false) {')],
    catches: ['TOOLS-2'],
  },
  {
    name: 'nudge-ignores-tool-filter',
    edits: [edit('src/tools/work.ts', "if (requestedToolNames()?.includes('activity') === false) return '';", 'void requestedToolNames;')],
    catches: ['TOOLS-3'],
  },
  {
    name: 'token-lives-24h',
    edits: [edit('src/api.ts', 'Date.now() + 12 * 60 * 60 * 1000', 'Date.now() + 24 * 60 * 60 * 1000')],
    catches: ['AUTH-1'],
  },
  {
    name: 'missing-credentials-unchecked',
    edits: [edit('src/api.ts', 'if (!isConfigured()) {', 'if (false) {')],
    catches: ['AUTH-2'],
  },
  {
    name: 'throttle-never-decremented',
    edits: [edit('src/api.ts', '        throttleRetries -= 1;\n', '')],
    catches: ['RETRY-1', 'RETRY-3'],
  },
  {
    name: 'throttle-wait-cap-raised',
    edits: [edit('src/api.ts', 'const MAX_THROTTLE_WAIT_MS = 5000;', 'const MAX_THROTTLE_WAIT_MS = 500000;')],
    catches: ['RETRY-1', 'RETRY-3'],
  },
  {
    name: 'throttle-retries-five',
    edits: [edit('src/api.ts', 'let throttleRetries = 2;', 'let throttleRetries = 5;')],
    catches: ['RETRY-1', 'RETRY-3'],
  },
  {
    name: 'no-retry-on-401',
    edits: [edit('src/api.ts', 'if (fetchError?.status === 401) {', 'if (fetchError?.status === 401 && Date.now() < 0) {')],
    catches: ['RETRY-1', 'RETRY-2'],
  },
  {
    name: 'retry-reuses-rejected-token',
    edits: [edit('src/api.ts', 'if (fetchError?.status === 401) {\n        if (token === fetchError.bearer) token = null;\n', 'if (fetchError?.status === 401) {\n')],
    catches: ['RETRY-2'],
  },
  {
    name: 'second-401-needs-live-token',
    edits: [edit('src/api.ts', 'if (fetchError?.status === 401) {', 'if (fetchError?.status === 401 && token) {')],
    catches: ['RETRY-4'],
  },
  {
    name: 'late-401-clears-fresh-token',
    edits: [edit('src/api.ts', 'if (token === fetchError.bearer) token = null;', 'token = null;')],
    catches: ['RETRY-5'],
  },
  {
    name: 'metadata-ttl-doubled',
    edits: [edit('src/api.ts', 'const METADATA_TTL_MS = 60_000;', 'const METADATA_TTL_MS = 120_000;')],
    catches: ['META-1'],
  },
  {
    name: 'metadata-expiry-inclusive',
    edits: [edit('src/api.ts', 'hit.expires > Date.now()', 'hit.expires >= Date.now()')],
    catches: ['META-1'],
  },
  {
    name: 'metadata-key-ignores-params',
    edits: [edit('src/api.ts', 'const key = `${path} ${JSON.stringify(params ?? {})}`;', 'const key = path;')],
    catches: ['META-1'],
  },
  {
    name: 'login-keeps-metadata',
    edits: [edit('src/api.ts', '  clearMetadata();\n\n    return data;', '\n    return data;')],
    catches: ['META-2'],
  },
  {
    name: 'users-consumed-from-cache',
    edits: [edit('src/taiga.ts', 'return new Map(users.map((u) =>', 'users.pop();\n\n  return new Map(users.map((u) =>')],
    catches: ['LIST-2'],
  },
  {
    name: 'delete-allowed-for-assignee',
    edits: [edit('src/taiga.ts', "if (access === 'update' && (record.assigned_to === me", 'if ((record.assigned_to === me')],
    catches: ['OWN-1'],
  },
  {
    name: 'unreported-owner-accepted',
    edits: [edit('src/taiga.ts', 'if (owner === undefined || owner === null) {', 'if (false) {')],
    catches: ['OWN-1'],
  },
  {
    name: 'empty-string-is-numeric',
    edits: [edit('src/taiga.ts', '  if (text.length === 0) return false;\n', '')],
    catches: ['ID-1'],
  },
  {
    name: 'resolve-item-untrimmed',
    edits: [edit('src/taiga.ts', 'const raw = String(identifier).trim();\n\n  if (raw.startsWith', 'const raw = String(identifier);\n\n  if (raw.startsWith')],
    catches: ['ID-2'],
  },
  {
    name: 'slug-trimmed',
    edits: [edit('src/taiga.ts', 'getMetadata<TaigaProject>(`${API_ENDPOINTS.PROJECTS}/by_slug`, { slug: projectIdentifier })', 'getMetadata<TaigaProject>(`${API_ENDPOINTS.PROJECTS}/by_slug`, { slug: String(projectIdentifier).trim() })')],
    catches: ['ID-3'],
  },
  {
    name: 'project-path-untrimmed',
    edits: [edit('src/taiga.ts', '`${API_ENDPOINTS.PROJECTS}/${String(projectIdentifier).trim()}`', '`${API_ENDPOINTS.PROJECTS}/${projectIdentifier}`')],
    catches: ['PATH-4'],
  },
  {
    name: 'attachment-id-parsed-with-number',
    edits: [edit('src/tools/attachments.ts', 'if (!isNumericId(id) || Number(id) === 0) {', 'if ((!isNumericId(id) && Number.isNaN(Number(id))) || Number(id) === 0) {')],
    catches: ['PATH-5'],
  },
  {
    name: 'path-origin-check-removed',
    edits: [edit('src/api.ts', 'url.origin !== base.origin || ', '')],
    catches: ['PATH-2'],
  },
  {
    name: 'path-prefix-check-removed',
    edits: [edit('src/api.ts', ' || !url.pathname.startsWith(base.pathname)', '')],
    catches: ['PATH-2b'],
  },
  {
    name: 'path-backslash-check-removed',
    edits: [edit('src/api.ts', "path.includes('\\\\') || hasDotSegment(path)", 'hasDotSegment(path)')],
    catches: ['PATH-2'],
  },
  {
    name: 'path-dot-segment-check-removed',
    edits: [edit('src/api.ts', "path.includes('\\\\') || hasDotSegment(path)", "path.includes('\\\\') || (hasDotSegment(path) && false)")],
    catches: ['PATH-2b'],
  },
  {
    name: 'closed-sprints-included',
    edits: [edit('src/taiga.ts', 'sprints.filter((s) => s.closed !== true)', 'sprints.filter(() => true)')],
    catches: ['SPR-1'],
  },
  {
    name: 'earliest-sprint-first',
    edits: [edit('src/taiga.ts', 'start(b).localeCompare(start(a))', 'start(a).localeCompare(start(b))')],
    catches: ['SPR-1'],
  },
  {
    name: 'sprint-clear-word-dropped',
    edits: [edit('src/taiga.ts', "SPRINT_CLEAR_WORDS = ['null', 'none', 'remove'];", "SPRINT_CLEAR_WORDS = ['null', 'remove'];")],
    catches: ['SPR-2'],
  },
  {
    name: 'sprint-clear-leaks-into-work-list',
    edits: [edit('src/tools/work.ts', "params.milestone = (await resolveSprintId(projectId, filters.sprint)) ?? 'null';", 'params.milestone = await resolveSprintId(projectId, filters.sprint);')],
    catches: ['SPR-3'],
  },
  {
    name: 'sprint-reads-accept-clear-word',
    edits: [edit('src/tools/sprints.ts', "return findSprintId(project ?? '', sprint);", "const id = isSprintClearWord(sprint) ? null : await findSprintId(project ?? '', sprint);\n\n  return id as number;")],
    catches: ['SPR-3'],
  },
  {
    name: 'ambiguous-member-first-wins',
    edits: [edit('src/taiga.ts', '\n  if (matches.length > 1) {\n    throw new Error(`"${oneLine(assignee)}"', '\n  if (false) {\n    throw new Error(`"${oneLine(assignee)}"')],
    catches: ['ID-4'],
  },
  {
    name: 'ambiguous-sprint-first-wins',
    edits: [edit('src/taiga.ts', '  if (matches.length > 1) {\n    throw new Error(`Sprint name', '  if (false) {\n    throw new Error(`Sprint name')],
    catches: ['ID-4'],
  },
  {
    name: 'member-username-has-no-precedence',
    edits: [edit('src/taiga.ts', 'const matches = sameUsername.length === 1', 'const matches = false')],
    catches: ['ID-4'],
  },
  {
    name: 'one-line-drops-carriage-return',
    edits: [edit('src/format.ts', "['\\n', '\\r', '\\t'", "['\\n', '\\t'")],
    catches: ['FMT-1'],
  },
  {
    name: 'row-cells-unflattened',
    edits: [edit('src/format.ts', ': oneLine(cell);', ": String(cell ?? '');")],
    catches: ['FMT-1', 'FMT-5'],
  },
  {
    name: 'format-flattening-removed',
    edits: [
      edit('src/format.ts', ': oneLine(cell);', ": String(cell ?? '');"),
      edit('src/format.ts', "rows.map(flatten).join('\\n')", "rows.join('\\n')"),
    ],
    catches: ['FMT-1', 'FMT-3', 'FMT-4', 'FMT-5'],
  },
  {
    name: 'one-line-ignores-unicode-breaks',
    edits: [edit('src/format.ts', "'\\v', '\\u0085', '\\u2028', '\\u2029', '\\u001c', '\\u001d', '\\u001e']", "'\\v']")],
    catches: ['FMT-2'],
  },
  {
    name: 'listing-rows-unflattened',
    edits: [edit('src/format.ts', "rows.map(flatten).join('\\n')", "rows.join('\\n')")],
    catches: ['FMT-4'],
  },
  {
    name: 'list-off-by-one',
    edits: [edit('src/tools/work.ts', 'getPage<TaigaWorkItem>(meta.path, params, limit ?? MAX_LIST_ROWS)', 'getPage<TaigaWorkItem>(meta.path, params, (limit ?? MAX_LIST_ROWS) - 1)')],
    catches: ['LIST-1'],
  },
  {
    name: 'list-total-is-shown-count',
    edits: [edit('src/api.ts', "return { items: body.slice(0, size), total };", 'return { items: body.slice(0, size), total: Math.min(size, total) };')],
    catches: ['LIST-1'],
  },
  {
    name: 'pagination-header-dropped',
    edits: [edit('src/api.ts', "  if (!options.paginate) headers.set('x-disable-pagination', 'true');\n", '')],
    catches: ['LIST-2'],
  },
  {
    name: 'attachment-id-not-validated',
    edits: [
      edit('src/tools/attachments.ts', 'if (!isNumericId(id) || Number(id) === 0) {', 'if (isNumericId(id) && Number(id) === 0) {'),
    ],
    catches: ['PATH-3'],
  },
  {
    name: 'task-accepts-severity',
    edits: [edit('src/tools/work.ts', "'parent', 'points', 'priority', 'blocked'", "'parent', 'points', 'priority', 'severity', 'blocked'")],
    catches: ['PAY-1'],
  },
  {
    name: 'issue-gets-default-sprint',
    edits: [edit('src/tools/work.ts', "if (sprint === undefined && (type === 'story' || type === 'task')) {", 'if (sprint === undefined) {')],
    catches: ['PAY-1'],
  },
  {
    name: 'batch-aborts-on-first-failure',
    edits: [edit('src/tools/work.ts', 'failedList.push({ item: it, error: err instanceof Error ? err.message : String(err) });', 'throw err;')],
    catches: ['PAY-2'],
  },
  {
    name: 'color-silently-dropped',
    edits: [edit('src/tools/work.ts', '    payload.color = fields.color;\n', '')],
    catches: ['PAY-4'],
  },
  {
    name: 'color-not-validated',
    edits: [edit('src/tools/work.ts', 'if (!HEX_COLOR.test(String(fields.color))) throw new Error(`Color "${fields.color}" must be #rgb or #rrggbb.`);', 'void HEX_COLOR;')],
    catches: ['PAY-4'],
  },
  {
    name: 'color-accepted-on-tasks',
    edits: [edit('src/tools/work.ts', "'parent', 'points', 'priority', 'blocked'", "'parent', 'points', 'priority', 'color', 'blocked'")],
    catches: ['PAY-1', 'PAY-4'],
  },
  {
    name: 'activity-issue-sets-task',
    edits: [edit('src/tools/activity.ts', "task: link?.type === 'task' ? link.id : null,", 'task: link ? link.id : null,')],
    catches: ['ACT-1'],
  },
  {
    name: 'activity-title-allowed-with-task',
    edits: [edit('src/tools/activity.ts', '    if (title) {\n      throw new Error(\'kind "tasks" takes a task or issue, not a title.\');\n    }\n', '')],
    catches: ['ACT-1'],
  },
  {
    name: 'download-host-unchecked',
    edits: [edit('src/tools/attachments.ts', 'if (downloadUrl.origin !== taigaUrl.origin) {', 'if (false) {')],
    catches: ['ATT-1'],
  },
  {
    name: 'download-host-only-compared',
    edits: [edit('src/tools/attachments.ts', 'downloadUrl.origin !== taigaUrl.origin', 'downloadUrl.hostname !== taigaUrl.hostname')],
    catches: ['ATT-2'],
  },
  {
    name: 'task-add-on-failure-fails-create',
    edits: [edit('src/tools/work.ts', "failed.push(`${name} (${error instanceof Error ? error.message : String(error)})`);", 'void name;\n      throw error;')],
    catches: ['PAY-3'],
  },
];
