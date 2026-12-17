import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { createServer } from "../src/index.js";

const READ_ONLY = [
  "kvant_organizations_list",
  "kvant_users_list",
  "kvant_users_get_functions",
  "kvant_tasks_list",
  "kvant_tasks_get",
  "kvant_tasks_get_logs",
  "kvant_tasks_get_checklists",
  "kvant_tasks_get_todo",
  "kvant_projects_list",
  "kvant_project_templates_list",
  "kvant_project_templates_get",
  "kvant_business_processes_list",
  "kvant_reports_tasks_list",
] as const;

const DESTRUCTIVE = [
  "kvant_tasks_delete",
  "kvant_projects_delete",
  "kvant_project_templates_delete_task",
] as const;

const UNANNOTATED = [
  "kvant_tasks_create",
  "kvant_tasks_update",
  "kvant_tasks_cancel",
  "kvant_tasks_accept",
  "kvant_tasks_to_work",
  "kvant_tasks_done",
  "kvant_tasks_take_back",
  "kvant_tasks_cancel_to_work",
  "kvant_tasks_copy_and_create",
  "kvant_tasks_input_value",
  "kvant_tasks_move_action",
  "kvant_tasks_add_log",
  "kvant_projects_create",
  "kvant_projects_add_task",
  "kvant_projects_update",
  "kvant_projects_init_by_template",
  "kvant_project_templates_add_task",
  "kvant_business_processes_run",
] as const;

const server = createServer();
const client = new Client({ name: "annotation-test", version: "1.0.0" });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

let tools: Array<{ name: string; annotations?: ToolAnnotations }> = [];

describe("tool annotations", () => {
  it("lists every tool with the approved hints", async () => {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const listed = await client.listTools();
    tools = listed.tools;

    const names = tools.map((tool) => tool.name).sort();
    const expected = [...READ_ONLY, ...DESTRUCTIVE, ...UNANNOTATED].sort();
    assert.deepEqual(names, expected);

    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    for (const name of READ_ONLY) {
      const annotations = byName.get(name)?.annotations;
      assert.equal(annotations?.readOnlyHint, true, name);
      assert.notEqual(annotations?.destructiveHint, true, name);
      assert.equal(annotations?.idempotentHint, undefined, name);
      assert.equal(annotations?.openWorldHint, undefined, name);
    }

    for (const name of DESTRUCTIVE) {
      const annotations = byName.get(name)?.annotations;
      assert.equal(annotations?.destructiveHint, true, name);
      assert.notEqual(annotations?.readOnlyHint, true, name);
      assert.equal(annotations?.idempotentHint, undefined, name);
      assert.equal(annotations?.openWorldHint, undefined, name);
    }

    for (const name of UNANNOTATED) {
      const annotations = byName.get(name)?.annotations;
      assert.notEqual(annotations?.readOnlyHint, true, name);
      assert.notEqual(annotations?.destructiveHint, true, name);
      assert.equal(annotations?.idempotentHint, undefined, name);
      assert.equal(annotations?.openWorldHint, undefined, name);
    }
  });
});

after(async () => {
  await client.close();
  await server.close();
});
