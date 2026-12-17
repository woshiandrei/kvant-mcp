import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { runWithSession } from "../src/client.js";
import type { Session } from "../src/session.js";
import {
  REPORT_SHORT_FIELDS,
  buildTasksListReportParams,
  presentTasksListReport,
  queryTasksListReport,
  taskDisplayName,
  type ReportPageSummary,
} from "../src/tools/reports.js";

/**
 * Synthetic fixtures. Do not put real user ids, task ids, names, or organizations here.
 */

const session: Session = {
  v: 1,
  orgs: [
    {
      id: "org-1",
      name: "Example",
      subdomain: "example",
      api_key: "test-key",
    },
  ],
  default_org_id: "org-1",
};

const previousFetch = globalThis.fetch;
const now = new Date("2026-06-15T12:00:00.000Z");

afterEach(() => {
  globalThis.fetch = previousFetch;
});

describe("taskDisplayName", () => {
  it("prefers a non-empty title, then the type slug, then any title slug", () => {
    assert.equal(
      taskDisplayName({
        title: "  Visible  ",
        type_id: 1,
        inputs_values: [{ value: "Hidden", input: { translate_slug: "communication_name" } }],
      }),
      "Visible"
    );
    assert.equal(
      taskDisplayName({
        title: null,
        type_id: 2,
        inputs_values: [
          { value: "Task name", input: { translate_slug: "communication_name" } },
          { value: "Appeal title", translate_slug: "question_title" },
        ],
      }),
      "Appeal title"
    );
    assert.equal(
      taskDisplayName({
        title: "",
        type_id: 6,
        inputs_values: [{ value: { value: "Decision" }, input: { translate_slug: "decision_title" } }],
      }),
      "Decision"
    );
    assert.equal(
      taskDisplayName({
        type_id: 13,
        inputs_values: [{ value: "Standup", input: { translate_slug: "meeting_name" } }],
      }),
      "Standup"
    );
    assert.equal(taskDisplayName({ title: null, type_id: 1, inputs_values: [] }), null);
  });
});

describe("presentTasksListReport", () => {
  it("leaves a full page unchanged when format and summary are omitted", () => {
    const payload = {
      count: 1,
      data: [{ id: 1, key: "one", title: "Keep", inputs_values: [{ value: "long" }] }],
    };
    assert.equal(presentTasksListReport(payload), payload);
    assert.equal(presentTasksListReport(payload, { format: "full", summary: false }), payload);
  });

  it("returns the default short fields and reads name from inputs_values", () => {
    const presented = presentTasksListReport(
      {
        count: 8,
        data: [
          {
            id: 4,
            key: "one",
            title: null,
            type_id: 1,
            state_id: 3,
            creator_id: 20,
            to_user_id: 11,
            created_at: "2026-01-01 10:00:00+03",
            due_at: "2026-06-01 18:00:00+03",
            last_done_at: null,
            is_canceled: 0,
            ui_url: "https://example.kvant.app/tasks/show/one",
            inputs_values: [
              { value: "Check acts", input: { translate_slug: "communication_name" } },
              { value: "x".repeat(400), input: { translate_slug: "description" } },
            ],
            task_actions: [{ title: "slot" }],
          },
        ],
      },
      { format: "short", now }
    ) as { count: number; format: string; data: Array<Record<string, unknown>> };

    assert.equal(presented.count, 8);
    assert.equal(presented.format, "short");
    assert.deepEqual(Object.keys(presented.data[0]), [...REPORT_SHORT_FIELDS]);
    assert.equal(presented.data[0].name, "Check acts");
    assert.equal(presented.data[0].took_to_work_at, null);
    assert.equal(presented.data[0].ui_url, "https://example.kvant.app/tasks/show/one");
    assert.equal("inputs_values" in presented.data[0], false);
    assert.equal("task_actions" in presented.data[0], false);
  });

  it("wraps a bare array as a short page", () => {
    const presented = presentTasksListReport([{ id: 1, title: "Only", key: "k" }], {
      format: "short",
      fields: ["id", "name"],
    }) as { format: string; data: Array<Record<string, unknown>> };
    assert.deepEqual(presented, {
      format: "short",
      data: [{ id: 1, name: "Only" }],
    });
  });

  it("keeps a requested field subset in that order", () => {
    const presented = presentTasksListReport(
      { data: [{ id: 4, title: "Named", ui_url: "https://example.kvant.app/tasks/show/one" }] },
      { format: "short", fields: ["ui_url", "id", "name"] }
    ) as { data: Array<Record<string, unknown>> };
    assert.deepEqual(Object.keys(presented.data[0]), ["ui_url", "id", "name"]);
    assert.deepEqual(presented.data[0], {
      ui_url: "https://example.kvant.app/tasks/show/one",
      id: 4,
      name: "Named",
    });
  });

  it("serializes 100 short rows under 64KB and keeps every id and ui_url", () => {
    const data = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1,
      key: `k${index}`,
      title: null,
      type_id: 1,
      state_id: (index % 4) + 1,
      creator_id: 10,
      to_user_id: 11 + (index % 3),
      created_at: "2026-01-01 10:00:00+03",
      due_at: "2026-06-01 18:00:00+03",
      took_to_work_at: "2026-01-02 09:00:00+03",
      last_done_at: null,
      is_canceled: 0,
      ui_url: `https://example.kvant.app/tasks/show/k${index}`,
      inputs_values: [
        { value: `Task ${index}`, input: { translate_slug: "communication_name" } },
        { value: "description ".repeat(40), input: { translate_slug: "description" } },
      ],
      task_actions: [{ title: "slot", notes: "n".repeat(500) }],
      attentions: [{ text: "a".repeat(500) }],
      organization: { name: "Example", blob: "o".repeat(500) },
    }));
    const presented = presentTasksListReport({ count: 250, data }, { format: "short", now });
    const json = JSON.stringify(presented);
    const parsed = JSON.parse(json) as {
      count: number;
      data: Array<{ id: number; ui_url: string; name: string }>;
    };
    assert.equal(parsed.count, 250);
    assert.equal(parsed.data.length, 100);
    assert.equal(parsed.data[0].id, 1);
    assert.equal(parsed.data[99].id, 100);
    assert.equal(parsed.data[0].name, "Task 0");
    assert.equal(parsed.data[99].ui_url, "https://example.kvant.app/tasks/show/k99");
    assert.equal(
      parsed.data.every((row) => row.ui_url.startsWith("https://example.kvant.app/tasks/show/")),
      true
    );
    assert.ok(json.length < 64_000, `compact json length ${json.length}`);
    assert.ok(JSON.stringify({ count: 250, data }).length > json.length);
  });

  it("summarizes one page by state, overdue, and performer", () => {
    const data = [
      { id: 1, state_id: 1, to_user_id: 11, due_at: "2026-06-01 18:00:00+03", is_canceled: 0 },
      { id: 2, state_id: 2, to_user_id: 11, due_at: "2026-12-01", is_canceled: 0 },
      { id: 3, state_id: 3, to_user_id: 12, due_at: null, is_canceled: 0 },
      { id: 4, state_id: 5, to_user_id: 12, due_at: "2026-01-01 00:00:00+03", is_canceled: 0 },
      { id: 5, state_id: 4, to_user_id: 11, due_at: "2020-01-01 00:00:00+03", is_canceled: 1 },
      { id: 6, state_id: 9, due_at: "not-a-date" },
      { id: 7, state_id: 2, to_user_id: "11", due_at: "2026-06-15 15:00:00", is_canceled: true },
      { id: 8, state_id: 3, to_user_id: 12, due_at: "2026-06-15 15:00:00", is_canceled: 0 },
    ];
    const presented = presentTasksListReport(
      { count: 40, data, inputs_values: [{ value: "keep on the page object" }] },
      { format: "full", summary: true, now }
    ) as { count: number; data: unknown[]; summary: ReportPageSummary; inputs_values: unknown };

    assert.equal(presented.count, 40);
    assert.equal(presented.data.length, 8);
    assert.deepEqual(presented.inputs_values, [{ value: "keep on the page object" }]);
    assert.equal(presented.summary.scope, "page");
    assert.equal(presented.summary.rows, 8);
    assert.deepEqual(presented.summary.by_state, {
      "1": 1,
      "2": 2,
      "3": 2,
      "4": 1,
      "5": 1,
      unknown: 1,
    });
    assert.deepEqual(presented.summary.overdue, {
      overdue: 1,
      not_overdue: 2,
      no_due_date: 2,
      closed: 3,
    });
    assert.deepEqual(presented.summary.by_employee, [
      { to_user_id: 11, rows: 4, overdue: 1 },
      { to_user_id: 12, rows: 3, overdue: 0 },
      { to_user_id: null, rows: 1, overdue: 0 },
    ]);
  });
});

describe("queryTasksListReport short format", () => {
  it("rejects fields without format short before fetch", async () => {
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      throw new Error("fetch should not run");
    }) as typeof fetch;

    await assert.rejects(
      () =>
        runWithSession(session, () =>
          queryTasksListReport({ task_filter_type_id: 1, fields: ["id"] })
        ),
      /format "short"/
    );
    assert.equal(called, false);
  });

  it("post-filters program_id before the short page and its summary", async () => {
    let seenUrl = "";
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seenUrl = String(input);
      return new Response(
        JSON.stringify({
          count: 9,
          data: [
            {
              id: 1,
              program_id: 10,
              key: "keep",
              title: null,
              type_id: 1,
              state_id: 1,
              creator_id: 20,
              to_user_id: 11,
              created_at: "2026-01-01 10:00:00+03",
              due_at: "2026-01-02 00:00:00+03",
              took_to_work_at: "2026-01-01 12:00:00+03",
              last_done_at: null,
              is_canceled: 0,
              inputs_values: [
                { value: "Keep me", input: { translate_slug: "communication_name" } },
                { value: "bulk ".repeat(80), input: { translate_slug: "description" } },
              ],
            },
            { id: 2, program_id: 11, key: "drop", title: "Drop" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;

    const body = (await runWithSession(session, () =>
      queryTasksListReport(
        {
          task_filter_type_id: 1,
          program_id: 10,
          offset: 40,
          limit: 2,
          format: "short",
          summary: true,
        },
        { now }
      )
    )) as {
      count: number;
      format: string;
      data: Array<Record<string, unknown>>;
      summary: ReportPageSummary;
    };

    const url = new URL(seenUrl);
    assert.equal(url.searchParams.get("program_id"), "10");
    assert.equal(url.searchParams.get("offset"), "40");
    assert.equal(url.searchParams.get("limit"), "2");
    assert.equal(url.searchParams.get("format"), null);
    assert.equal(url.searchParams.get("fields"), null);
    assert.equal(url.searchParams.get("summary"), null);
    assert.equal(body.count, 9);
    assert.equal(body.format, "short");
    assert.equal(body.data.length, 1);
    assert.equal(body.data[0].id, 1);
    assert.equal(body.data[0].name, "Keep me");
    assert.equal(body.data[0].took_to_work_at, "2026-01-01 12:00:00+03");
    assert.equal(body.data[0].ui_url, "https://example.kvant.app/tasks/show/keep");
    assert.equal("inputs_values" in body.data[0], false);
    assert.equal(body.summary.scope, "page");
    assert.equal(body.summary.rows, 1);
    assert.equal(body.summary.overdue.overdue, 1);
    assert.deepEqual(body.summary.by_employee, [{ to_user_id: 11, rows: 1, overdue: 1 }]);
  });

  it("does not add format, fields, or summary to the Open API query", () => {
    assert.deepEqual(
      buildTasksListReportParams({
        task_filter_type_id: 1,
        format: "short",
        fields: ["id", "name"],
        summary: true,
      }),
      { task_filter_type_id: 1 }
    );
  });
});
