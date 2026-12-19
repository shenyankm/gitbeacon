import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { trackRepository } from "../../src/core/coordination.ts";
import { hash, stateDirectory, writeJson } from "../../src/core/store.ts";
import { beforeFixtureCleanup, fixture } from "../helpers.ts";
import { connectMcp } from "./helpers.ts";

const extension = "io.modelcontextprotocol/tasks";
function raw(t: TestContext, cwd: string) {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("../../dist/mcp/main.js", import.meta.url)), "--cwd", cwd],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const exit = once(child, "exit");
  beforeFixtureCleanup(t, async () => {
    child.stdin.end();
    await exit;
  });
  let id = 0;
  return {
    async close() {
      child.stdin.end();
      assert.deepEqual(await exit, [0, null]);
    },
    async rpc(method: string, params: object = {}, supported = true) {
      const _meta = {
        ...(method === "tools/call" && supported ? { progressToken: "no-progress-on-tasks" } : {}),
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": supported ? { extensions: { [extension]: {} } } : {},
      };
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, id: ++id, params: { ...params, _meta } }) + "\n");
      const reply = JSON.parse((await lines.next()).value!);
      assert.equal(reply.id, id, JSON.stringify(reply));
      return reply;
    },
  };
}

test("discovered prompts are read-only workflows", async (t) => {
  const f = await fixture(t);
  const { client, call } = await connectMcp(t, f.a);
  const { prompts } = await client.listPrompts();
  assert.deepEqual(prompts.map((p) => p.name).sort(), [
    "handoff",
    "prepare_commit",
    "resolve_conflicts",
    "review_changes",
    "start_collaboration",
  ]);
  for (const { name } of prompts) {
    const prompt = await client.getPrompt({ name });
    assert.equal(prompt.messages[0].role, "user");
    assert.match(JSON.stringify(prompt), /untrusted/);
  }
  assert.equal((await call("repository_status")).initialized, false);
});

test(
  "Tasks v2 is per-request, supports cancellation and retrieves a durable scan after EOF",
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    const a = raw(t, f.b),
      b = raw(t, f.a);
    assert.deepEqual((await a.rpc("server/discover")).result.capabilities.extensions[extension], {});
    const scan = { name: "scan_repository", arguments: {} };
    const sync = await a.rpc("tools/call", scan, false);
    assert.equal(sync.result.resultType, "complete");
    assert.ok(sync.result.isError);
    const failed = (await a.rpc("tools/call", scan)).result;
    assert.equal(failed.resultType, "task", JSON.stringify(failed));
    async function get(taskId: string) {
      const reply = await b.rpc("tasks/get", { taskId });
      assert.ok(!reply.error, JSON.stringify(reply));
      assert.equal(reply.result.resultType, "complete");
      return reply.result;
    }
    async function settle(taskId: string) {
      let task = await get(taskId);
      for (let i = 0; task.status === "working" && i < 30; i++) {
        await delay(100);
        task = await get(taskId);
      }
      return task;
    }
    const outcome = await settle(failed.taskId);
    assert.equal(outcome.status, "completed");
    assert.ok(outcome.result.isError);
    assert.equal((await b.rpc("tasks/update", { taskId: failed.taskId })).error.code, -32602);
    for (const method of ["tasks/get", "tasks/cancel", "tasks/update"]) {
      assert.equal((await b.rpc(method, { taskId: failed.taskId }, false)).error.code, -32021);
      assert.equal((await b.rpc(method, { taskId: "0".repeat(64) })).error.code, -32602);
    }
    assert.equal(
      (await b.rpc("subscriptions/listen", { notifications: { taskIds: [failed.taskId] } }, false)).error.code,
      -32021,
    );
    assert.equal(
      (await b.rpc("tasks/update", { taskId: failed.taskId, inputResponses: { unknown: { action: "accept" } } })).result
        .resultType,
      "complete",
    );
    await trackRepository(f.a);
    const pending = (await a.rpc("tools/call", scan)).result;
    assert.equal((await a.rpc("tasks/cancel", { taskId: pending.taskId })).result.resultType, "complete");
    assert.equal((await get(pending.taskId)).status, "cancelled");
    const started = (await a.rpc("tools/call", scan)).result;
    assert.equal(started.status, "working");
    await a.close();
    const done = await get(started.taskId);
    assert.equal(done.status, "completed", JSON.stringify(done));
    assert.ok(done.result.structuredContent.report.checkedAt);
    await writeJson(join(stateDirectory(), "tasks", `${hash(started.taskId)}.json`), {
      ...done,
      pid: process.pid,
      createdAt: new Date(Date.now() - done.ttlMs - 1000).toISOString(),
    });
    assert.equal((await b.rpc("tasks/get", { taskId: started.taskId })).error.code, -32602);
  },
);
