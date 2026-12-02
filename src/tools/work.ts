import { z } from 'zod';
import { del, get, getPage, post, requestedToolNames } from '../api.js';
import { API_ENDPOINTS, ERROR_MESSAGES, MAX_BATCH_SIZE, MAX_LIST_ROWS } from '../constants.js';
import { assignees, day, details, listing, workLine } from '../format.js';
import {
  assertSameProject,
  assertWritable,
  currentSprintId,
  findIdByName,
  ITEM_TYPES,
  listTaxonomy,
  patchItem,
  projectUserNames,
  resolveItem,
  resolveMemberId,
  resolveProjectId,
  resolvePointsPayload,
  resolveSprintId,
  resolveTaxonomyId,
} from '../taiga.js';
import type { McpServer } from "@modelcontextprotocol/server";
import type {
  CallToolResult,
  ItemTypeKey,
  JsonBody,
  JsonValue,
  QueryParams,
  RegisteredTool,
  TaigaTaxonomyItem,
  TaigaWorkItem,
  TaxonomyKind,
  ToolAnnotations,
  ActivityItemTime,
} from '../types.js';
import { createSuccessResponse, guard } from '../utils.js';

type WorkType = 'issue' | 'story' | 'task' | 'epic';

const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

async function timeLogNudge(type: 'task' | 'issue', id: number, projectId: number): Promise<string> {
  if (requestedToolNames()?.includes('activity') === false) return '';

  try {
    const time = await get<ActivityItemTime>(API_ENDPOINTS.ACTIVITY_ITEM_TIME, { [type]: id });

    return time.mine_today === 0 && time.can_log
      ? `\nNo time logged today on this ${type}: log it with activity op=log project=${projectId} ${type}=${id} minutes=<n>.`
      : '';
  } catch {
    return '';
  }
}

const TYPES = {
  issue: {
    key: 'issue', plural: 'issues', statusKind: 'issue_status',
    fields: ['subject', 'description', 'status', 'assignee', 'sprint', 'tags', 'priority', 'severity', 'issueType', 'blocked', 'blockedNote', 'dueDate'],
  },
  story: {
    key: 'user_story', plural: 'user stories', statusKind: 'user_story_status',
    fields: ['subject', 'description', 'status', 'assignee', 'sprint', 'tags', 'points', 'blocked', 'blockedNote', 'dueDate'],
  },
  task: {
    key: 'task', plural: 'tasks', statusKind: 'task_status',
    fields: ['subject', 'description', 'status', 'assignee', 'sprint', 'tags', 'parent', 'points', 'priority', 'blocked', 'blockedNote', 'dueDate'],
  },
  epic: {
    key: 'epic', plural: 'epics', statusKind: 'epic_status',
    fields: ['subject', 'description', 'status', 'assignee', 'tags', 'color', 'blocked', 'blockedNote'],
  },
} satisfies Record<WorkType, { key: ItemTypeKey; plural: string; statusKind: TaxonomyKind; fields: string[] }>;

interface FilterOptions {
  assignee?: string | string[];
  watcher?: string;
  sprint?: number | string;
  status?: string;
  tags?: string[] | string;
  closed?: boolean;
  q?: string;
  orderBy?: string;
  parent?: number | string;
}

async function buildFilters(type: WorkType, projectId: number, filters: FilterOptions): Promise<QueryParams> {
  const params: QueryParams = { project: projectId };

  if (filters.assignee !== undefined) {
    const target = Array.isArray(filters.assignee) ? filters.assignee[0] : filters.assignee;

    if (target !== undefined) {
      const memberId = await resolveMemberId(projectId, target);

      if (type === 'story') {
        params.assigned_users = memberId;
      } else {
        params.assigned_to = memberId;
      }
    }
  }

  if (filters.watcher !== undefined) {
    params.watchers = await resolveMemberId(projectId, filters.watcher);
  }

  if (filters.sprint !== undefined) {
    params.milestone = (await resolveSprintId(projectId, filters.sprint)) ?? 'null';
  }

  if (filters.status !== undefined) {
    params.status = await resolveTaxonomyId(TYPES[type].statusKind, projectId, filters.status);
  }

  if (filters.tags !== undefined) {
    params.tags = Array.isArray(filters.tags) ? filters.tags.join(',') : filters.tags;
  }

  if (filters.closed !== undefined) {
    if (type === 'story') {
      params.is_closed = filters.closed;
    } else {
      params.status__is_closed = filters.closed;
    }
  }

  if (filters.q) params.q = filters.q;

  if (filters.orderBy) params.order_by = filters.orderBy;

  if (filters.parent !== undefined) {
    if (type === 'task') {
      const story = await resolveItem('user_story', filters.parent, projectId);
      params.user_story = story.id;
    } else if (type === 'story') {
      const epic = await resolveItem('epic', filters.parent, projectId);
      params.epic = epic.id;
    }
  }

  return params;
}

async function postTaskAddons(taskId: number, points: JsonValue | undefined, priorityId: number | undefined): Promise<string[]> {
  const addons: Array<[string, string, JsonBody]> = [];

  if (points !== undefined) addons.push(['points', API_ENDPOINTS.TASK_POINTS, { task: taskId, value: points }]);

  if (priorityId !== undefined) addons.push(['priority', API_ENDPOINTS.TASK_PRIORITY, { task: taskId, priority: priorityId }]);
  const failed: string[] = [];

  for (const [name, path, body] of addons) {
    try {
      await post(path, body);
    } catch (error) {
      failed.push(`${name} (${error instanceof Error ? error.message : String(error)})`);
    }
  }

  return failed;
}

interface TaxonomyCache {
  types?: TaigaTaxonomyItem[];
  priorities?: TaigaTaxonomyItem[];
  severities?: TaigaTaxonomyItem[];
  statuses?: TaigaTaxonomyItem[];
}

interface WorkItemInputFields {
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
  color?: string;
  parent?: number | string | null;
  blocked?: boolean;
  blockedNote?: string;
  dueDate?: string;
  [key: string]: JsonValue | undefined;
}

interface BatchItemFailure {
  item: WorkItemInputFields;
  error: string;
}

interface BatchItemWarning {
  item: WorkItemInputFields;
  failed: string[];
}

const addonWarning = (failed: string[]): string => `task created, but ${failed.join(' and ')} not saved: set them with op=update`;

async function buildPayload(
  type: WorkType,
  projectId: number,
  fields: WorkItemInputFields,
  taxonomyCache: TaxonomyCache | null = null,
  storyCache: Map<string, TaigaWorkItem> | null = null,
  defaultParent: number | string | null = null,
  defaultSprint: number | null | undefined = undefined,
): Promise<JsonBody> {
  const allowed = TYPES[type].fields;

  for (const key of Object.keys(fields)) {
    if (fields[key] === undefined || allowed.includes(key)) continue;

    if (key === 'parent' && type === 'story') {
      throw new Error('A story\'s epic cannot be set with update. Use op "link" or "unlink" with parent set to the epic.');
    }

    throw new Error(`Field "${key}" is not supported for ${type}.`);
  }

  const payload: JsonBody = {};

  if (fields.subject !== undefined) payload.subject = fields.subject;

  if (fields.description !== undefined) payload.description = fields.description;

  if (fields.tags !== undefined) payload.tags = fields.tags;

  if (fields.points !== undefined && type === 'story') {
    payload.points = await resolvePointsPayload(projectId, fields.points);
  }

  if (fields.color !== undefined) {
    if (!HEX_COLOR.test(String(fields.color))) throw new Error(`Color "${fields.color}" must be #rgb or #rrggbb.`);

    payload.color = fields.color;
  }

  if (fields.status !== undefined) {
    if (taxonomyCache?.statuses) {
      const id = findIdByName(taxonomyCache.statuses, fields.status);

      if (id === undefined) {
        throw new Error(`No status named "${fields.status}" in this project. Available: ${taxonomyCache.statuses.map((s) => s.name).join(', ')}`);
      }

      payload.status = id;
    } else {
      payload.status = await resolveTaxonomyId(TYPES[type].statusKind, projectId, fields.status);
    }
  }

  if (fields.priority !== undefined && type === 'issue') {
    if (taxonomyCache?.priorities) {
      const id = findIdByName(taxonomyCache.priorities, fields.priority);

      if (id === undefined) {
        throw new Error(`No priority named "${fields.priority}" in this project. Available: ${taxonomyCache.priorities.map((p) => p.name).join(', ')}`);
      }

      payload.priority = id;
    } else {
      payload.priority = await resolveTaxonomyId('priority', projectId, fields.priority);
    }
  }

  if (fields.severity !== undefined) {
    if (taxonomyCache?.severities) {
      const id = findIdByName(taxonomyCache.severities, fields.severity);

      if (id === undefined) {
        throw new Error(`No severity named "${fields.severity}" in this project. Available: ${taxonomyCache.severities.map((s) => s.name).join(', ')}`);
      }

      payload.severity = id;
    } else {
      payload.severity = await resolveTaxonomyId('severity', projectId, fields.severity);
    }
  }

  if (fields.issueType !== undefined) {
    if (taxonomyCache?.types) {
      const id = findIdByName(taxonomyCache.types, fields.issueType);

      if (id === undefined) {
        throw new Error(`No issue type named "${fields.issueType}" in this project. Available: ${taxonomyCache.types.map((t) => t.name).join(', ')}`);
      }

      payload.type = id;
    } else {
      payload.type = await resolveTaxonomyId('issue_type', projectId, fields.issueType);
    }
  }

  if (fields.assignee !== undefined) {
    if (Array.isArray(fields.assignee)) {
      if (type !== 'story' && fields.assignee.length > 1) {
        throw new Error(`Multiple assignees are only supported on user stories (got ${fields.assignee.length} for ${type}).`);
      }

      const ids: number[] = [];

      for (const entry of fields.assignee) {
        ids.push(await resolveMemberId(projectId, entry));
      }

      payload.assigned_to = ids[0] ?? null;

      if (type === 'story') {
        payload.assigned_users = ids;
      }
    } else {
      const id = await resolveMemberId(projectId, fields.assignee);
      payload.assigned_to = id;

      if (type === 'story') {
        payload.assigned_users = [id];
      }
    }
  }

  if (fields.blocked !== undefined) payload.is_blocked = fields.blocked;

  if (fields.blockedNote !== undefined) payload.blocked_note = fields.blockedNote;

  if (fields.dueDate !== undefined) {
    const rawDue = fields.dueDate.trim().toLowerCase();
    payload.due_date = rawDue === 'none' || rawDue === 'null' || rawDue === '' ? null : fields.dueDate;
  }

  if (fields.sprint !== undefined) {
    payload.milestone = await resolveSprintId(projectId, fields.sprint);
  } else if (defaultSprint !== undefined) {
    payload.milestone = defaultSprint;
  }

  if (type === 'task') {
    const parentIdent = fields.parent ?? defaultParent;

    if (parentIdent !== undefined && parentIdent !== null) {
      const cacheKey = String(parentIdent);
      let story = storyCache?.get(cacheKey);

      if (!story) {
        story = await resolveItem('user_story', parentIdent, projectId);

        if (storyCache) storyCache.set(cacheKey, story);
      }

      assertSameProject(story, projectId, `user story #${story.ref ?? story.id}`);
      payload.user_story = story.id;
    }
  }

  return payload;
}

function renderDetail(item: TaigaWorkItem, namesById?: Map<number, string>): string {
  let desc = item.description;

  if (desc && desc.length > 2000) {
    desc = `${desc.slice(0, 2000)}…(truncated)`;
  }

  const tagStr = Array.isArray(item.tags)
    ? item.tags.map((t) => (Array.isArray(t) ? t[0] : t)).join(', ')
    : item.tags;

  return details([
    ['ref', `#${item.ref}`],
    ['id', item.id],
    ['subject', item.subject],
    ['status', item.status_extra_info?.name],
    ['sprint', item.milestone_name || item.milestone_extra_info?.name],
    ['assignees', assignees(item, namesById)],
    ['priority', item.priority_extra_info?.name],
    ['severity', item.severity_extra_info?.name],
    ['type', item.type_extra_info?.name],
    ['points', item.total_points !== undefined && item.total_points !== null ? `${item.total_points}pts` : null],
    ['parent story', item.user_story_extra_info ? `#${item.user_story_extra_info.ref} ${item.user_story_extra_info.subject}` : null],
    ['epic', item.epics?.[0] ? `#${item.epics[0].ref} ${item.epics[0].subject}` : (item.epic_extra_info ? `#${item.epic_extra_info.ref} ${item.epic_extra_info.subject}` : null)],
    ['tags', tagStr || null],
    ['blocked', item.is_blocked ? (item.blocked_note || 'yes') : null],
    ['due date', item.due_date ? day(item.due_date) : null],
    ['watchers', item.total_watchers ?? (item.watchers?.length ? item.watchers.length : null)],
    ['created', day(item.created_date)],
    ['modified', day(item.modified_date)],
    ['description', desc || null],
  ]);
}

const inputSchema = z.object({
  op: z.enum(['list', 'get', 'create', 'update', 'link', 'unlink', 'delete']).describe('Operation to perform'),
  type: z.enum(['issue', 'story', 'task', 'epic']).describe('Work item type'),
  project: z.string().optional().describe('Project ID or slug'),
  item: z.union([z.number().int(), z.string()]).optional().describe('Item numeric ID or #ref'),
  subject: z.string().optional().describe('Item subject or title'),
  description: z.string().optional().describe('Item description markdown'),
  status: z.string().optional().describe('Status name'),
  assignee: z.union([z.string(), z.array(z.string())]).optional().describe('Assignee username, email, full name, ID, "me", or array for stories'),
  sprint: z.union([z.number().int(), z.string()]).optional().describe('Sprint ID or name ("none" clears; in list, the backlog)'),
  tags: z.array(z.string()).optional().describe('Tags array'),
  priority: z.string().optional().describe('Priority name (issues and tasks)'),
  severity: z.string().optional().describe('Severity name (issues only)'),
  issueType: z.string().optional().describe('Issue type name (issues only)'),
  points: z
    .union([z.number(), z.string()])
    .optional()
    .describe('Points from the project deck: 1, 2, 3, 5, 8, 13, 21, or "?" for unestimated (stories and tasks)'),
  parent: z.union([z.number().int(), z.string()]).optional().describe('Parent story (tasks) or epic (link/unlink)'),
  blocked: z.boolean().optional().describe('Mark item as blocked or unblocked'),
  blockedNote: z.string().optional().describe('Reason the item is blocked'),
  dueDate: z.string().optional().describe('Due date YYYY-MM-DD ("none" to clear)'),
  color: z.string().optional().describe('Epic color #rgb or #rrggbb'),
  items: z
    .array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.string())])))
    .max(MAX_BATCH_SIZE)
    .optional()
    .describe(`Batch create items array (max ${MAX_BATCH_SIZE})`),
  watcher: z.string().optional().describe('Filter by watcher username, email, or "me"'),
  closed: z.boolean().optional().describe('Filter by closed state'),
  q: z.string().optional().describe('Full-text search query'),
  orderBy: z.string().optional().describe('Order by field, prefix "-" for desc'),
  limit: z.number().int().positive().optional().describe(`Rows to return, default ${MAX_LIST_ROWS}; the header always reports the full total`),
});

type Args = z.output<typeof inputSchema>;

const description = `Manage Taiga work items (issues, user stories, tasks, epics).

| op | required |
|---|---|
| list | type, project |
| get | type, item |
| create | type, project, subject or items |
| update | type, item |
| link, unlink | type: story, item: story, parent: epic |
| delete | type, item |

Stories and tasks join the current open sprint unless you pass sprint; "none" leaves them unsprinted. Create an epic or use link only when one already exists.
update needs you to be the creator or the assignee. delete needs you to be the creator, takes one item, and is permanent.`;

const annotations: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

const handler = async ({
  op,
  type,
  project,
  item,
  subject,
  description,
  status,
  assignee,
  sprint,
  tags,
  priority,
  severity,
  issueType,
  points,
  parent,
  items,
  watcher,
  closed,
  q,
  orderBy,
  limit,
  blocked,
  blockedNote,
  dueDate,
  color,
}: Args): Promise<CallToolResult> => {
  const { key: internalKey, plural } = TYPES[type];
  const meta = ITEM_TYPES[internalKey];

  if (op === 'list') {
    if (!project) throw new Error(ERROR_MESSAGES.MISSING_PROJECT_ID);
    const projectId = await resolveProjectId(project);
    const params = await buildFilters(type, projectId, { assignee, watcher, sprint, status, tags, closed, q, orderBy, parent });
    const { items: rows, total } = await getPage<TaigaWorkItem>(meta.path, params, limit ?? MAX_LIST_ROWS);
    const hasMulti = rows.some((r) => Array.isArray(r.assigned_users) && r.assigned_users.length > 1);
    const namesById = hasMulti ? await projectUserNames(projectId) : undefined;

    return createSuccessResponse(
      listing(`${plural} in ${project}`, rows.map((r) => workLine(r, namesById)), total),
    );
  }

  if (op === 'get') {
    if (!item) throw new Error('Item identifier is required for get operation.');
    const record = await resolveItem(internalKey, item, project);
    let namesById: Map<number, string> | undefined;

    if (Array.isArray(record.assigned_users) && record.assigned_users.length > 1 && record.project) {
      namesById = await projectUserNames(record.project);
    }

    return createSuccessResponse(renderDetail(record, namesById));
  }

  if (op === 'create') {
    if (items) {
      if (!items.length) throw new Error(ERROR_MESSAGES.EMPTY_BATCH);

      if (items.length > MAX_BATCH_SIZE) throw new Error(`${ERROR_MESSAGES.BATCH_TOO_LARGE} ${MAX_BATCH_SIZE}`);

      if (!project) throw new Error(ERROR_MESSAGES.MISSING_PROJECT_ID);
      const projectId = await resolveProjectId(project);

      const taxPromises: Promise<TaigaTaxonomyItem[]>[] = [];

      if (type === 'issue') {
        taxPromises.push(
          listTaxonomy('issue_type', projectId),
          listTaxonomy('priority', projectId),
          listTaxonomy('severity', projectId),
          listTaxonomy('issue_status', projectId),
        );
      } else if (type === 'story') {
        taxPromises.push(listTaxonomy('user_story_status', projectId));
      } else if (type === 'task') {
        taxPromises.push(listTaxonomy('task_status', projectId), listTaxonomy('priority', projectId));
      } else if (type === 'epic') {
        taxPromises.push(listTaxonomy('epic_status', projectId));
      }

      const taxResults = await Promise.all(taxPromises);
      const taxonomyCache: TaxonomyCache = {};

      if (type === 'issue') {
        [taxonomyCache.types, taxonomyCache.priorities, taxonomyCache.severities, taxonomyCache.statuses] = taxResults;
      } else if (type === 'task') {
        [taxonomyCache.statuses, taxonomyCache.priorities] = taxResults;
      } else {
        [taxonomyCache.statuses] = taxResults;
      }

      const storyCache = new Map<string, TaigaWorkItem>();
      const createdList: TaigaWorkItem[] = [];
      const failedList: BatchItemFailure[] = [];
      const warningList: BatchItemWarning[] = [];

      let batchSprint: number | null | undefined;

      if (type === 'story' || type === 'task') {
        batchSprint = sprint !== undefined ? await resolveSprintId(projectId, sprint) : await currentSprintId(projectId);
      }

      for (const it of items) {
        try {
          const payload = await buildPayload(type, projectId, it, taxonomyCache, storyCache, parent, batchSprint);
          payload.project = projectId;

          if (!payload.subject) throw new Error('Subject is required');

          if (type === 'task' && !payload.user_story) throw new Error('Parent user story is required');
          let prioId: number | undefined;

          if (type === 'task' && it.priority !== undefined && it.priority !== null) {
            const prioName = String(it.priority);
            prioId = taxonomyCache.priorities
              ? findIdByName(taxonomyCache.priorities, prioName)
              : await resolveTaxonomyId('priority', projectId, prioName);

            if (prioId === undefined) {
              throw new Error(`No priority named "${prioName}" in this project.`);
            }
          }

          const created = await post<TaigaWorkItem>(meta.path, payload);
          createdList.push(created);

          if (type === 'task') {
            const failed = await postTaskAddons(created.id, it.points, prioId);

            if (failed.length > 0) warningList.push({ item: it, failed });
          }
        } catch (err) {
          failedList.push({ item: it, error: err instanceof Error ? err.message : String(err) });
        }
      }

      if (createdList.length === 0) {
        const errDetails = failedList.map((f) => `- ${f.item.subject || 'item'}: ${f.error}`).join('\n');
        throw new Error(`All ${items.length} ${plural} failed to create:\n${errDetails}`);
      }

      const lines = [`Batch created ${createdList.length} ${plural} (${failedList.length} failed):`];

      for (const c of createdList) {
        lines.push(workLine(c));
      }

      if (failedList.length > 0) {
        lines.push('Failed:');

        for (const f of failedList) {
          lines.push(`- ${f.item.subject || 'item'}: ${f.error}`);
        }
      }

      if (warningList.length > 0) {
        lines.push('Warnings:');

        for (const w of warningList) {
          lines.push(`- ${w.item.subject || 'item'}: ${addonWarning(w.failed)}`);
        }
      }

      return createSuccessResponse(lines.join('\n'));
    }

    if (!project) throw new Error(ERROR_MESSAGES.MISSING_PROJECT_ID);
    const projectId = await resolveProjectId(project);

    if (!subject) throw new Error('Subject is required to create a work item.');

    if (type === 'task' && !parent) throw new Error('Parent user story is required to create a task.');

    let singleSprint: number | null | undefined;

    if (sprint === undefined && (type === 'story' || type === 'task')) {
      singleSprint = await currentSprintId(projectId);
    }

    const payload = await buildPayload(type, projectId, {
      subject,
      description,
      status,
      assignee,
      sprint,
      tags,
      priority,
      severity,
      issueType,
      points,
      parent,
      blocked,
      blockedNote,
      dueDate,
      color,
    });

    payload.project = projectId;

    if (payload.milestone === undefined && singleSprint !== undefined) payload.milestone = singleSprint;

    const prioId = type === 'task' && priority !== undefined
      ? await resolveTaxonomyId('priority', projectId, priority)
      : undefined;

    const created = await post<TaigaWorkItem>(meta.path, payload);
    const failed = type === 'task' ? await postTaskAddons(created.id, points, prioId) : [];
    const warning = failed.length > 0 ? `\nWarning: ${addonWarning(failed)}.` : '';

    return createSuccessResponse(`Created ${meta.label.toLowerCase()}:\n${workLine(created)}${warning}`);
  }

  if (op === 'update') {
    if (!item) throw new Error('Item identifier is required for update operation.');
    const existing = await resolveItem(internalKey, item, project);
    const label = `${meta.label.toLowerCase()} #${existing.ref ?? existing.id}`;
    await assertWritable(existing, label, 'update');
    const projectId = existing.project;

    if (projectId === undefined) throw new Error('Work item has no project ID.');

    const payload = await buildPayload(type, projectId, {
      subject,
      description,
      status,
      assignee,
      sprint,
      tags,
      priority,
      severity,
      issueType,
      points,
      parent,
      blocked,
      blockedNote,
      dueDate,
      color,
    });

    const hasTaskAddonWrite = type === 'task' && (points !== undefined || priority !== undefined);

    if (Object.keys(payload).length === 0 && !hasTaskAddonWrite) throw new Error('No fields provided to update.');

    const prioId = type === 'task' && priority !== undefined
      ? await resolveTaxonomyId('priority', projectId, priority)
      : undefined;

    const updated = Object.keys(payload).length > 0
      ? await patchItem<TaigaWorkItem>(internalKey, existing, payload, { ownedAs: label })
      : existing;

    if (hasTaskAddonWrite) {
      const current = await resolveItem(internalKey, existing.id);

      if (current.version === undefined || current.version !== updated.version) await assertWritable(current, label, 'update');

      if (points !== undefined) await post(API_ENDPOINTS.TASK_POINTS, { task: current.id, value: points });

      if (prioId !== undefined) await post(API_ENDPOINTS.TASK_PRIORITY, { task: current.id, priority: prioId });
    }

    const nudge = (type === 'task' || type === 'issue') && payload.status !== undefined && payload.status !== existing.status
      ? await timeLogNudge(type, existing.id, projectId)
      : '';

    return createSuccessResponse(`Updated ${meta.label.toLowerCase()}:\n${workLine(updated)}${nudge}`);
  }

  if (op === 'link') {
    if (type !== 'story') throw new Error('Link operation requires type: "story" (linking story to an epic).');

    if (!item) throw new Error('Item (user story) is required for link operation.');

    if (!parent) throw new Error('Parent (epic) is required for link operation.');
    const story = await resolveItem('user_story', item, project);
    await assertWritable(story, `user story #${story.ref ?? story.id}`, 'update');
    const epic = await resolveItem('epic', parent, project || story.project);
    assertSameProject(epic, story.project, `epic #${epic.ref ?? epic.id}`);
    await post<TaigaWorkItem>(`${API_ENDPOINTS.EPICS}/${epic.id}/related_userstories`, { epic: epic.id, user_story: story.id });

    return createSuccessResponse(`Linked user story #${story.ref} "${story.subject}" to epic #${epic.ref} "${epic.subject}"`);
  }

  if (op === 'unlink') {
    if (type !== 'story') throw new Error('Unlink operation requires type: "story" (unlinking story from an epic).');

    if (!item) throw new Error('Item (user story) is required for unlink operation.');

    if (!parent) throw new Error('Parent (epic) is required for unlink operation.');
    const story = await resolveItem('user_story', item, project);
    await assertWritable(story, `user story #${story.ref ?? story.id}`, 'update');
    const epic = await resolveItem('epic', parent, project || story.project);
    assertSameProject(epic, story.project, `epic #${epic.ref ?? epic.id}`);
    await del<void>(`${API_ENDPOINTS.EPICS}/${epic.id}/related_userstories/${story.id}`);

    return createSuccessResponse(`Unlinked user story #${story.ref} "${story.subject}" from epic #${epic.ref} "${epic.subject}"`);
  }

  if (op === 'delete') {
    if (!item) throw new Error('Item numeric ID or #ref is required for delete operation.');

    if (items) {
      throw new Error('Delete takes exactly one item. Batch is create-only, so a single mistaken call cannot clear a board.');
    }

    const doomed = await resolveItem(internalKey, item, project);
    await assertWritable(doomed, `${meta.label.toLowerCase()} #${doomed.ref ?? doomed.id}`, 'delete');
    await del<void>(`${meta.path}/${doomed.id}`);

    return createSuccessResponse(
      `Deleted ${meta.label.toLowerCase()} #${doomed.ref} "${doomed.subject}" (id=${doomed.id}). This is permanent.`,
    );
  }

  throw new Error(`Unknown operation: ${op}`);
};

export const tools: RegisteredTool[] = [
  {
    name: 'work',
    title: 'Work items',
    description,
    inputSchema,
    annotations,
    register(server: McpServer) {
      server.registerTool('work', { title: 'Work items', description, inputSchema, annotations }, guard(handler));
    },
  },
];
