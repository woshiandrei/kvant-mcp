import { z } from "zod";
import {
  enrichTasksWithUiUrl,
  forOrganizations,
  jsonResult,
  kvantRequest,
  type KvantQueryValue,
} from "../client.js";
import { parseKvantDateTime } from "../last-done-at.js";
import { organizationReadShape } from "../session.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { readOnlyAnnotations } from "./annotations.js";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function taskProgramId(item: unknown): number | undefined {
  const rec = asRecord(item);
  if (!rec) return undefined;
  const raw = rec.program_id ?? rec.programId;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && /^\d+$/.test(raw)) return Number(raw);
  return undefined;
}

/** Keep only rows matching program_id when the API ignores the query filter. */
export function filterReportByProgramId(payload: unknown, programId: number): unknown {
  if (Array.isArray(payload)) {
    return payload.filter((item) => taskProgramId(item) === programId);
  }
  const root = asRecord(payload);
  if (!root) return payload;

  const out: Record<string, unknown> = { ...root };
  for (const key of ["data", "tasks", "items", "rows"] as const) {
    if (Array.isArray(root[key])) {
      out[key] = (root[key] as unknown[]).filter((item) => taskProgramId(item) === programId);
    }
  }
  return out;
}

/** Open communication stages. 5 (Completed) is not accepted on state_id. */
export const OPEN_REPORT_STATE_IDS = [1, 2, 3, 4] as const;

const REPORT_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}):(\d{2}))?$/;
const REPORT_DATE_MESSAGE =
  "must be YYYY-MM-DD or YYYY-MM-DD HH:mm:ss with no timezone";

/**
 * Sortable key for a report date, or null when the value is not a real calendar date.
 * Date-only values sort as 00:00:00 on that day.
 */
export function reportDateSortKey(value: string): string | null {
  const match = REPORT_DATE_RE.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[4] === undefined ? 0 : Number(match[4]);
  const minute = match[5] === undefined ? 0 : Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (hour > 23 || minute > 59 || second > 59) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${match[1]}${pad(month)}${pad(day)}${pad(hour)}${pad(minute)}${pad(second)}`;
}

const reportDateSchema = z.string().refine((value) => reportDateSortKey(value) !== null, {
  message: REPORT_DATE_MESSAGE,
});

const openStateIdSchema = z.number().int().min(1).max(4);

/** Compact row, in the order returned when `fields` is omitted. */
export const REPORT_SHORT_FIELDS = [
  "id",
  "name",
  "type_id",
  "state_id",
  "creator_id",
  "to_user_id",
  "created_at",
  "due_at",
  "took_to_work_at",
  "last_done_at",
  "is_canceled",
  "ui_url",
] as const;

export type ReportShortField = (typeof REPORT_SHORT_FIELDS)[number];

const REPORT_ROW_KEYS = ["data", "tasks", "items", "rows"] as const;

const TITLE_SLUGS = [
  "communication_name",
  "question_title",
  "decision_title",
  "meeting_name",
] as const;

const TITLE_SLUG_BY_TYPE: Record<number, (typeof TITLE_SLUGS)[number]> = {
  1: "communication_name",
  2: "question_title",
  6: "decision_title",
  13: "meeting_name",
};

export const TASKS_LIST_REPORT_DESCRIPTION =
  "Get the tasks list report (GET /report/tasks_list_report). " +
  "Example: task_filter_type_id=1, program_id=<project id>, organization=<name>. " +
  "task_filter_type_id is required by the Kvant API (422 without it). " +
  "When program_id is set, the MCP also post-filters the response by program_id so the project filter is reliable even if the API ignores the query param. " +
  "offset and limit are applied by the API before that post-filter, so a page can contain fewer rows than limit. count stays the upstream total. " +
  "Pagination and filters are optional and are sent only when set: offset, limit, state_id (open states 1 Incoming, 2 Accepted, 3 In Progress, 4 Approve), to_user_id (performer), creator_id (sender), start_date_from, start_date_to, end_date_from, end_date_to. " +
  "Omit offset and limit to keep the previous request: those query params are not added, and the Open API returns its default first page. " +
  "Dates are YYYY-MM-DD or YYYY-MM-DD HH:mm:ss with no T and no timezone. " +
  "last_done_at in this report is the upstream value. The API can shift it by the completer's timezone versus +03. This tool does not load the work log, so it does not correct that field; kvant_tasks_get does, using the completion log. " +
  "Each row with a string key gets ui_url https://{subdomain}.kvant.app/tasks/show/{key}. With organization \"all\", the URL uses that organization's subdomain. A row with no string key, or a session with no subdomain, omits ui_url. " +
  "format is omitted or full for this card. format short replaces each row with id, name, type_id, state_id, creator_id, to_user_id, created_at, due_at, took_to_work_at, last_done_at, is_canceled, ui_url. name is a non-empty title, otherwise the inputs_values title slug for type_id (communication_name, question_title, decision_title, meeting_name). Acceptance time is not a column; it is only in the work log (kvant_tasks_get_logs). fields selects a subset of those names and is valid only with format short. " +
  "summary true adds counts by state, overdue, and performer (to_user_id) for this page only: the rows in this response after the program_id post-filter. The summary covers one page only. It is not the upstream count and not the whole report. Omit summary or pass false for no summary. Pair summary with format short so the page is not truncated. A due_at with no offset is read as the Kvant +03 clock. Completed (state_id 5) and canceled rows are closed, not overdue. format, fields, and summary are not sent to the API.";

export const tasksListReportInputShape = {
  task_filter_type_id: z
    .number()
    .describe(
      "Required report filter type id. API returns 422 without it. Exact enum is not published by Kvant — use the same integer the web client sends for the desired report tab (bots commonly pass a positive integer such as 1)."
    ),
  program_id: z
    .number()
    .optional()
    .describe(
      "Project id (program_id). Sent as a query param and used to post-filter the report so only that project's tasks remain."
    ),
  program_ids: z
    .array(z.number())
    .optional()
    .describe(
      "Optional list of project ids sent as repeated program_ids query params (if the API supports multi-value filters)."
    ),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "Rows to skip, forwarded as offset. Integer >= 0. Omit to leave the Open API default: the parameter is not sent, so existing calls stay on the default first page."
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      "Page size, forwarded as limit. Integer >= 1. Omit to leave the Open API default page size: the parameter is not sent. Pass offset and limit together to read later pages."
    ),
  state_id: z
    .union([openStateIdSchema, z.array(openStateIdSchema).min(1)])
    .optional()
    .describe(
      "Open state filter forwarded as state_id. 1=Incoming, 2=Accepted, 3=In Progress, 4=Approve. Completed (5) is rejected. A list is sent as repeated state_id query params. Omit for no extra state filter."
    ),
  to_user_id: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Performer user id, forwarded as to_user_id. Omit for no performer filter."
    ),
  creator_id: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Sender user id, forwarded as creator_id. Omit for no sender filter."),
  start_date_from: reportDateSchema
    .optional()
    .describe(
      "Inclusive lower bound forwarded as start_date_from. YYYY-MM-DD or YYYY-MM-DD HH:mm:ss with no T and no timezone. Omit for no lower bound."
    ),
  start_date_to: reportDateSchema
    .optional()
    .describe(
      "Inclusive upper bound forwarded as start_date_to. YYYY-MM-DD or YYYY-MM-DD HH:mm:ss with no T and no timezone. Must be on or after start_date_from when both are set."
    ),
  end_date_from: reportDateSchema
    .optional()
    .describe(
      "Inclusive lower bound forwarded as end_date_from. YYYY-MM-DD or YYYY-MM-DD HH:mm:ss with no T and no timezone. Omit for no lower bound."
    ),
  end_date_to: reportDateSchema
    .optional()
    .describe(
      "Inclusive upper bound forwarded as end_date_to. YYYY-MM-DD or YYYY-MM-DD HH:mm:ss with no T and no timezone. Must be on or after end_date_from when both are set."
    ),
  format: z
    .enum(["full", "short"])
    .optional()
    .describe(
      'Response shape. Omit or "full" for the current card plus ui_url. "short" returns compact rows. fields is valid only with format "short". Not sent to the API.'
    ),
  fields: z
    .array(z.enum(REPORT_SHORT_FIELDS))
    .optional()
    .describe(
      'Subset of short fields, in this order. Valid only with format "short". Omit for id, name, type_id, state_id, creator_id, to_user_id, created_at, due_at, took_to_work_at, last_done_at, is_canceled, ui_url. Not sent to the API.'
    ),
  summary: z
    .boolean()
    .optional()
    .describe(
      "When true, add counts by state, overdue, and performer for this page only (the rows in this response after the program_id post-filter). The summary covers one page only. It is not the upstream count and not the whole report. Omit or false to leave the payload without a summary. Pair with format short so the page is not truncated. Not sent to the API."
    ),
  ...organizationReadShape,
};

export const tasksListReportInputSchema = z.object(tasksListReportInputShape);

export type TasksListReportArgs = z.infer<typeof tasksListReportInputSchema>;

function requireInt(value: number, name: string, min: number): void {
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} must be an integer >= ${min}`);
  }
}

function requirePositiveInt(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
}

function normalizeStateId(stateId: number | number[]): number | number[] {
  const ids = Array.isArray(stateId) ? stateId : [stateId];
  if (ids.length === 0) {
    throw new Error("state_id must include at least one open state (1, 2, 3, or 4)");
  }
  for (const id of ids) {
    if (!Number.isInteger(id) || id < 1 || id > 4) {
      throw new Error("state_id must be an open state: 1, 2, 3, or 4");
    }
  }
  return stateId;
}

function assertDateBound(value: string, name: string): void {
  if (reportDateSortKey(value) === null) {
    throw new Error(`${name} ${REPORT_DATE_MESSAGE}`);
  }
}

function assertDateOrder(
  from: string | undefined,
  to: string | undefined,
  stem: "start_date" | "end_date"
): void {
  if (from !== undefined) assertDateBound(from, `${stem}_from`);
  if (to !== undefined) assertDateBound(to, `${stem}_to`);
  if (from === undefined || to === undefined) return;
  const fromKey = reportDateSortKey(from);
  const toKey = reportDateSortKey(to);
  if (fromKey === null || toKey === null) return;
  if (fromKey > toKey) {
    throw new Error(`${stem}_from must be on or before ${stem}_to`);
  }
}

/**
 * Query for GET /report/tasks_list_report.
 * Pagination and filters are omitted when unset, so a call that only passes
 * task_filter_type_id / program_id / program_ids matches the previous request.
 */
export function buildTasksListReportParams(
  input: TasksListReportArgs
): Record<string, KvantQueryValue> {
  assertDateOrder(input.start_date_from, input.start_date_to, "start_date");
  assertDateOrder(input.end_date_from, input.end_date_to, "end_date");

  const params: Record<string, KvantQueryValue> = {
    task_filter_type_id: input.task_filter_type_id,
  };
  if (input.program_id !== undefined) {
    params.program_id = input.program_id;
  }
  if (input.program_ids !== undefined && input.program_ids.length > 0) {
    params.program_ids = input.program_ids;
  }
  if (input.offset !== undefined) {
    requireInt(input.offset, "offset", 0);
    params.offset = input.offset;
  }
  if (input.limit !== undefined) {
    requireInt(input.limit, "limit", 1);
    params.limit = input.limit;
  }
  if (input.state_id !== undefined) {
    params.state_id = normalizeStateId(input.state_id);
  }
  if (input.to_user_id !== undefined) {
    requirePositiveInt(input.to_user_id, "to_user_id");
    params.to_user_id = input.to_user_id;
  }
  if (input.creator_id !== undefined) {
    requirePositiveInt(input.creator_id, "creator_id");
    params.creator_id = input.creator_id;
  }
  if (input.start_date_from !== undefined) params.start_date_from = input.start_date_from;
  if (input.start_date_to !== undefined) params.start_date_to = input.start_date_to;
  if (input.end_date_from !== undefined) params.end_date_from = input.end_date_from;
  if (input.end_date_to !== undefined) params.end_date_to = input.end_date_to;
  return params;
}

/** `fields` applies only to the short projection. Reject it before any request. */
export function assertReportViewArgs(input: {
  format?: "full" | "short";
  fields?: readonly string[];
}): void {
  if (input.fields !== undefined && input.format !== "short") {
    throw new Error('fields is only valid with format "short"');
  }
}

function asId(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isInteger(parsed) ? parsed : undefined;
  }
  return undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function inputSlug(item: unknown): string | undefined {
  const rec = asRecord(item);
  if (!rec) return undefined;
  const direct = nonEmptyString(rec.translate_slug);
  if (direct) return direct;
  const input = asRecord(rec.input);
  return input ? nonEmptyString(input.translate_slug) : undefined;
}

function inputText(item: unknown): string | undefined {
  const rec = asRecord(item);
  if (!rec) return undefined;
  const direct = nonEmptyString(rec.value);
  if (direct) return direct;
  const nested = asRecord(rec.value);
  return nested ? nonEmptyString(nested.value) : undefined;
}

/** Non-empty title, otherwise the type's title slug in inputs_values. */
export function taskDisplayName(row: unknown): string | null {
  const rec = asRecord(row);
  if (!rec) return null;
  const title = nonEmptyString(rec.title);
  if (title) return title;
  const inputs = Array.isArray(rec.inputs_values) ? rec.inputs_values : [];
  const bySlug = new Map<string, string>();
  for (const item of inputs) {
    const slug = inputSlug(item);
    const text = inputText(item);
    if (slug && text && !bySlug.has(slug)) bySlug.set(slug, text);
  }
  const typeId = asId(rec.type_id);
  if (typeId !== undefined) {
    const preferred = TITLE_SLUG_BY_TYPE[typeId];
    const preferredText = preferred ? bySlug.get(preferred) : undefined;
    if (preferredText) return preferredText;
  }
  for (const slug of TITLE_SLUGS) {
    const text = bySlug.get(slug);
    if (text) return text;
  }
  return null;
}

function projectShortRow(
  row: unknown,
  fields: readonly ReportShortField[]
): Record<string, unknown> {
  const rec = asRecord(row) ?? {};
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (field === "name") {
      out.name = taskDisplayName(row);
      continue;
    }
    if (field === "ui_url") {
      out.ui_url = typeof rec.ui_url === "string" ? rec.ui_url : null;
      continue;
    }
    out[field] = field in rec && rec[field] !== undefined ? rec[field] : null;
  }
  return out;
}

/** First task list on a report payload. A bare array is that list. */
export function primaryReportRows(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  const root = asRecord(payload);
  if (!root) return [];
  for (const key of REPORT_ROW_KEYS) {
    if (Array.isArray(root[key])) return root[key] as unknown[];
  }
  return [];
}

function kvantInstantMillis(
  value: NonNullable<ReturnType<typeof parseKvantDateTime>>
): number {
  return (
    Date.UTC(value.year, value.month - 1, value.day, value.hour, value.minute, value.second) -
    value.offsetMinutes * 60_000
  );
}

/** Instant of a report due_at. Offset-less wall time and date-only values are +03. */
export function reportDueMillis(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const direct = parseKvantDateTime(trimmed);
  if (direct) return kvantInstantMillis(direct);
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const parsed = parseKvantDateTime(`${trimmed} 00:00:00+03`);
    return parsed ? kvantInstantMillis(parsed) : null;
  }
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)) {
    const parsed = parseKvantDateTime(`${trimmed}+03`);
    return parsed ? kvantInstantMillis(parsed) : null;
  }
  return null;
}

function isClosedReportRow(row: unknown): boolean {
  const rec = asRecord(row);
  if (!rec) return false;
  if (asId(rec.state_id) === 5) return true;
  return rec.is_canceled === 1 || rec.is_canceled === true;
}

export type ReportPageSummary = {
  scope: "page";
  rows: number;
  by_state: Record<"1" | "2" | "3" | "4" | "5" | "unknown", number>;
  overdue: {
    overdue: number;
    not_overdue: number;
    no_due_date: number;
    closed: number;
  };
  by_employee: Array<{ to_user_id: number | null; rows: number; overdue: number }>;
};

/** Counts for the rows of one page. `now` decides whether a due_at is overdue. */
export function summarizeReportPage(rows: unknown[], now: Date): ReportPageSummary {
  const byState: ReportPageSummary["by_state"] = {
    "1": 0,
    "2": 0,
    "3": 0,
    "4": 0,
    "5": 0,
    unknown: 0,
  };
  const overdue: ReportPageSummary["overdue"] = {
    overdue: 0,
    not_overdue: 0,
    no_due_date: 0,
    closed: 0,
  };
  const employees = new Map<number | null, { rows: number; overdue: number }>();

  for (const row of rows) {
    const rec = asRecord(row);
    const stateId = rec ? asId(rec.state_id) : undefined;
    if (stateId !== undefined && stateId >= 1 && stateId <= 5) {
      byState[String(stateId) as "1"] += 1;
    } else {
      byState.unknown += 1;
    }

    const closed = isClosedReportRow(row);
    let rowIsOverdue = false;
    if (closed) {
      overdue.closed += 1;
    } else {
      const due = rec ? reportDueMillis(rec.due_at) : null;
      if (due === null) overdue.no_due_date += 1;
      else if (due < now.getTime()) {
        overdue.overdue += 1;
        rowIsOverdue = true;
      } else overdue.not_overdue += 1;
    }

    const performer = rec ? (asId(rec.to_user_id) ?? null) : null;
    const bucket = employees.get(performer) ?? { rows: 0, overdue: 0 };
    bucket.rows += 1;
    if (rowIsOverdue) bucket.overdue += 1;
    employees.set(performer, bucket);
  }

  const byEmployee = [...employees.entries()]
    .map(([to_user_id, counts]) => ({ to_user_id, rows: counts.rows, overdue: counts.overdue }))
    .sort((a, b) => {
      if (b.rows !== a.rows) return b.rows - a.rows;
      if (a.to_user_id === null) return 1;
      if (b.to_user_id === null) return -1;
      return a.to_user_id - b.to_user_id;
    });

  return {
    scope: "page",
    rows: rows.length,
    by_state: byState,
    overdue,
    by_employee: byEmployee,
  };
}

export type ReportViewOptions = {
  format?: "full" | "short";
  fields?: readonly ReportShortField[];
  summary?: boolean;
  now?: Date;
};

/**
 * Project a fetched report page.
 * Full mode without summary returns the payload unchanged apart from ui_url already applied.
 * Summary counts the primary list (`data`, then `tasks`, `items`, `rows`) so a second copy is not counted twice.
 */
export function presentTasksListReport(payload: unknown, options: ReportViewOptions = {}): unknown {
  const format = options.format ?? "full";
  const wantSummary = options.summary === true;
  if (!wantSummary && format === "full") return payload;

  const now = options.now ?? new Date();
  const summary = wantSummary ? summarizeReportPage(primaryReportRows(payload), now) : undefined;
  if (format === "full") {
    if (Array.isArray(payload)) return { data: payload, summary };
    const root = asRecord(payload);
    if (!root) return { summary };
    return { ...root, summary };
  }

  const fields = options.fields ?? REPORT_SHORT_FIELDS;
  const project = (item: unknown) => projectShortRow(item, fields);
  if (Array.isArray(payload)) {
    const out: Record<string, unknown> = { format: "short", data: payload.map(project) };
    if (summary) out.summary = summary;
    return out;
  }

  const root = asRecord(payload);
  if (!root) {
    const out: Record<string, unknown> = { format: "short", data: [] };
    if (summary) out.summary = summary;
    return out;
  }

  const out: Record<string, unknown> = { ...root, format: "short" };
  for (const key of REPORT_ROW_KEYS) {
    if (Array.isArray(root[key])) {
      out[key] = (root[key] as unknown[]).map(project);
    }
  }
  if (summary) out.summary = summary;
  return out;
}

/** GET /report/tasks_list_report for the active organization, then apply the program_id post-filter. */
export async function queryTasksListReport(
  input: TasksListReportArgs,
  options?: { now?: Date }
): Promise<unknown> {
  assertReportViewArgs(input);
  const params = buildTasksListReportParams(input);
  const data = await kvantRequest({
    method: "GET",
    path: "/report/tasks_list_report",
    params,
  });
  const filtered =
    input.program_id !== undefined ? filterReportByProgramId(data, input.program_id) : data;
  const enriched = enrichTasksWithUiUrl(filtered);
  return presentTasksListReport(enriched, {
    format: input.format,
    fields: input.fields,
    summary: input.summary === true,
    now: options?.now,
  });
}

export function registerReportsTools(server: McpServer) {
  server.tool(
    "kvant_reports_tasks_list",
    TASKS_LIST_REPORT_DESCRIPTION,
    tasksListReportInputShape,
    readOnlyAnnotations,
    async (args) => {
      const result = await forOrganizations(args.organization, { allowAll: true }, () =>
        queryTasksListReport(args)
      );
      return jsonResult(result);
    }
  );
}
