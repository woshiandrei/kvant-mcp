import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { enrichTasksWithUiUrl, forOrganizations, runWithSession } from "../src/client.js";
import type { Session } from "../src/session.js";
import { filterMyTaskList } from "../src/tools/my-task-filter.js";
import { queryTasksListReport } from "../src/tools/reports.js";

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

const emptySubdomainSession: Session = {
  v: 1,
  orgs: [
    {
      id: "org-1",
      name: "Example",
      subdomain: "",
      api_key: "test-key",
    },
  ],
  default_org_id: "org-1",
};

const twoOrgSession: Session = {
  v: 1,
  orgs: [
    { id: "org-a", name: "Alpha", subdomain: "alpha", api_key: "key-a" },
    { id: "org-b", name: "Beta", subdomain: "beta", api_key: "key-b" },
  ],
  default_org_id: "org-a",
};

const previousFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = previousFetch;
});

function showUrl(subdomain: string, key: string): string {
  return `https://${subdomain}.kvant.app/tasks/show/${key}`;
}

describe("enrichTasksWithUiUrl", () => {
  it("adds ui_url on data, tasks, items, and rows", () => {
    const enriched = runWithSession(session, () =>
      enrichTasksWithUiUrl({
        count: 4,
        data: [{ id: 1, key: "d" }],
        tasks: [{ id: 2, key: "t" }],
        items: [{ id: 3, key: "i" }],
        rows: [{ id: 4, key: "r" }],
      })
    ) as {
      count: number;
      data: Array<{ ui_url?: string }>;
      tasks: Array<{ ui_url?: string }>;
      items: Array<{ ui_url?: string }>;
      rows: Array<{ ui_url?: string }>;
    };

    assert.equal(enriched.count, 4);
    assert.equal(enriched.data[0].ui_url, showUrl("example", "d"));
    assert.equal(enriched.tasks[0].ui_url, showUrl("example", "t"));
    assert.equal(enriched.items[0].ui_url, showUrl("example", "i"));
    assert.equal(enriched.rows[0].ui_url, showUrl("example", "r"));
  });

  it("leaves a payload unchanged when the session has no subdomain", () => {
    const payload = { data: [{ id: 1, key: "abc" }] };
    const enriched = runWithSession(emptySubdomainSession, () => enrichTasksWithUiUrl(payload));
    assert.deepEqual(enriched, payload);
  });

  it("leaves a row unchanged when key is not a string", () => {
    const enriched = runWithSession(session, () =>
      enrichTasksWithUiUrl({
        data: [{ id: 1, title: "No key" }, { id: 2, key: 12 }],
      })
    );
    assert.deepEqual(enriched, {
      data: [{ id: 1, title: "No key" }, { id: 2, key: 12 }],
    });
  });

  it("annotates a task object with key and does not walk its nested data", () => {
    const enriched = runWithSession(session, () =>
      enrichTasksWithUiUrl({
        key: "root",
        id: 9,
        data: [{ key: "child" }],
      })
    );
    assert.deepEqual(enriched, {
      key: "root",
      id: 9,
      data: [{ key: "child" }],
      ui_url: showUrl("example", "root"),
    });
  });
});

describe("filterMyTaskList ui_url", () => {
  it("keeps ui_url on a performer row", () => {
    const filtered = runWithSession(session, () => {
      const enriched = enrichTasksWithUiUrl({
        data: [{ id: 1, key: "k", to_user_id: 5, type_id: 1 }],
      });
      return filterMyTaskList(enriched, { toUserIds: [5] });
    }) as { data: Array<{ ui_url?: string; mcp_role?: string }> };

    assert.equal(filtered.data[0].ui_url, showUrl("example", "k"));
    assert.equal(filtered.data[0].mcp_role, "performer");
  });
});

describe("kvant_reports_tasks_list ui_url", () => {
  it("adds ui_url on the full report and does not send it as a query param", async () => {
    let seenUrl = "";
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seenUrl = String(input);
      return new Response(
        JSON.stringify({
          count: 2,
          data: [
            { id: 1, key: "one", program_id: 10 },
            { id: 2, program_id: 10 },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;

    const body = await runWithSession(session, () =>
      queryTasksListReport({ task_filter_type_id: 1, program_id: 10 })
    );

    const url = new URL(seenUrl);
    assert.equal(url.searchParams.get("ui_url"), null);
    assert.equal(url.searchParams.get("program_id"), "10");
    assert.deepEqual(body, {
      count: 2,
      data: [
        { id: 1, key: "one", program_id: 10, ui_url: showUrl("example", "one") },
        { id: 2, program_id: 10 },
      ],
    });
  });

  it("uses each organization's subdomain when organization is all", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(
        JSON.stringify({
          count: 1,
          data: [{ id: 7, key: "abc", title: "Name" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;

    const body = await runWithSession(twoOrgSession, () =>
      forOrganizations("all", { allowAll: true }, () =>
        queryTasksListReport({ task_filter_type_id: 1 })
      )
    );

    assert.equal(urls.length, 2);
    for (const raw of urls) {
      const url = new URL(raw);
      assert.equal(url.searchParams.get("ui_url"), null);
      assert.equal(url.searchParams.get("task_filter_type_id"), "1");
    }
    assert.deepEqual(body, [
      {
        organization: "Alpha",
        subdomain: "alpha",
        data: {
          count: 1,
          data: [{ id: 7, key: "abc", title: "Name", ui_url: showUrl("alpha", "abc") }],
        },
      },
      {
        organization: "Beta",
        subdomain: "beta",
        data: {
          count: 1,
          data: [{ id: 7, key: "abc", title: "Name", ui_url: showUrl("beta", "abc") }],
        },
      },
    ]);
  });
});
