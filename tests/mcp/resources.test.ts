import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { beforeFixtureCleanup, fixture } from "../helpers.ts";
import { readReceipt, sendMessage } from "../../src/core/mailbox.ts";
import { repository } from "../../src/core/repository.ts";
import { connectMcp, inbox } from "./helpers.ts";

const entry = fileURLToPath(new URL("../../dist/mcp/main.js", import.meta.url));

test("2026 inbox discovery is stable, reads are authorized per request and rejoin revokes old URIs", async (t) => {
  const f = await fixture(t);
  const a = await connectMcp(t, f.a);
  const b = await connectMcp(t, f.b);
  const before = await a.client.listResources();
  assert.deepEqual(
    before.resources.map((resource) => resource.uri),
    ["gitbeacon://health"],
  );
  const first = await a.call("join_session");
  const second = await a.call("join_session");
  assert.deepEqual((await a.client.listResources({}, { cacheMode: "bypass" })).resources, before.resources);
  assert.deepEqual((await b.client.listResources()).resources, before.resources);
  assert.equal((await b.client.listResourceTemplates()).resourceTemplates.length, 7);
  const missing = { code: -32602 };
  await assert.rejects(a.client.readResource({ uri: first.inboxUri }), missing);
  await assert.rejects(a.client.readResource({ ...inbox(second), uri: first.inboxUri }), missing);
  await assert.rejects(
    b.client.readResource({ ...inbox(first), uri: `gitbeacon://inbox/${first.session.key}` }),
    missing,
  );
  const crossProcess = await b.client.readResource(inbox(first));
  assert.deepEqual(crossProcess.contents, (await a.client.readResource(inbox(first))).contents);
  await assert.rejects(b.client.readResource({ uri: first.inboxUri }), missing);
  const resumed = await b.call("join_session", { cwd: f.a, sessionToken: first.sessionToken });
  assert.notEqual(first.inboxUri, resumed.inboxUri);
  await assert.rejects(a.client.readResource(inbox(first)), missing);
  await a.client.readResource(inbox(resumed));
  await b.call("leave_session", { cwd: f.a, sessionToken: first.sessionToken });
  await assert.rejects(a.client.readResource(inbox(resumed)), missing);
  assert.deepEqual(
    (await a.client.listen({ resourceSubscriptions: [first.inboxUri, resumed.inboxUri] })).honoredFilter,
    {},
  );
});

test(
  "scoped views share no tokens, publish per-session changes, and report scan progress",
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    const owner = await connectMcp(t, f.a);
    const { client, call } = await connectMcp(t, f.b);
    const first = await owner.call("join_session");
    const second = await call("join_session");
    const uris = first.resourceUris;
    assert.equal(Object.keys(uris).length, 6);
    async function read(uri: string) {
      const result = await client.readResource({ ...inbox(first), uri });
      const content = result.contents[0];
      assert.ok("text" in content);
      assert.ok(!content.text.includes(first.sessionToken) && !content.text.includes("activationToken"));
      return JSON.parse(content.text);
    }
    for (const uri of Object.values<string>(uris)) {
      await assert.rejects(client.readResource({ ...inbox(second), uri }), { code: -32602 });
    }
    assert.equal((await read(uris.repository)).root, f.a);
    assert.equal((await read(uris.worktrees)).worktrees.length, 4);
    assert.ok((await read(uris.branches)).branches.length >= 4);
    assert.equal((await read(uris.sessions)).sessions.length, 2);
    assert.equal((await read(uris.conflicts)).tracked, false);
    assert.equal((await read(uris.changes)).pending, 0);
    assert.ok((await read("gitbeacon://health")).tools.completed >= 1);
    const updates: string[] = [];
    client.setNotificationHandler("notifications/resources/updated", ({ params }) => {
      updates.push(params.uri);
    });
    const stream = await client.listen({
      resourceSubscriptions: [uris.changes, uris.sessions, uris.repository.replace("repository", "branches")],
    });
    assert.deepEqual(stream.honoredFilter.resourceSubscriptions, [uris.changes, uris.sessions]);
    const waitFor = async (uri: string) => {
      for (let n = 0; n < 60 && !updates.includes(uri); n++) await delay(100);
      assert.ok(updates.includes(uri));
    };
    await waitFor(uris.sessions);
    updates.length = 0;
    await call("send_message", { sessionToken: second.sessionToken, text: "private user message" });
    await waitFor(uris.changes);
    const recent = await read(uris.changes);
    assert.equal(recent.pending, 1);
    assert.ok(!JSON.stringify(recent).includes("private user message"));
    await stream.close();
    const batch = await owner.call("receive_messages", { sessionToken: first.sessionToken });
    await owner.call("acknowledge_messages", { sessionToken: first.sessionToken, deliveryId: batch.deliveryId });
    assert.equal((await read(uris.changes)).pending, 0);
    await call("track_repository");
    const steps: number[] = [];
    const scan = await client.callTool(
      { name: "scan_repository", arguments: {} },
      { onprogress: ({ progress }) => steps.push(progress) },
    );
    assert.ok(!scan.isError, JSON.stringify(scan.content));
    assert.deepEqual(steps, [0, 1, 2, 3, 4]);
    assert.ok((await read(uris.conflicts)).metrics.durationMs >= 0);
    await owner.call("join_session", { sessionToken: first.sessionToken });
    await assert.rejects(read(uris.sessions), { code: -32602 });
  },
);

test(
  "2026 listen filters unauthorized URIs, routes concurrent streams and cancels by ID",
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t);
    const owner = await connectMcp(t, f.a);
    const { client } = await connectMcp(t, f.b);
    const a = await owner.call("join_session");
    const b = await owner.call("join_session");
    const updates: { id: unknown; uri: string }[] = [];
    client.setNotificationHandler("notifications/resources/updated", ({ params }) => {
      updates.push({ id: params._meta?.["io.modelcontextprotocol/subscriptionId"], uri: params.uri });
    });
    const invalid = a.inboxUri.slice(0, -64) + "0".repeat(64);
    await assert.rejects(client.readResource({ ...inbox(a), uri: invalid }), { code: -32602 });
    const first = await client.listen({ resourceSubscriptions: [invalid, a.inboxUri], resourcesListChanged: true });
    const second = await client.listen({ resourceSubscriptions: [b.inboxUri] });
    assert.deepEqual(first.honoredFilter, { resourceSubscriptions: [a.inboxUri] });
    assert.deepEqual(second.honoredFilter, { resourceSubscriptions: [b.inboxUri] });
    const publish = async (text: string) => sendMessage({ cwd: f.b, adapter: "gitbeacon", session: "fixture", text });
    await publish("initial");
    for (let i = 0; i < 50 && updates.length < 2; i++) await delay(100);
    assert.deepEqual(updates.map((item) => item.uri).sort(), [a.inboxUri, b.inboxUri].sort());
    assert.equal(new Set(updates.map((item) => item.id)).size, 2);
    assert.ok(updates.every((item) => item.id !== undefined));
    await first.close();
    await publish("after cancellation");
    for (let i = 0; i < 50 && updates.length < 3; i++) await delay(100);
    assert.deepEqual(updates.slice(2), [updates.find((item) => item.uri === b.inboxUri)]);
    await second.close();
  },
);

test(
  "2025 MCP resource subscriptions are explicit, connection-bound and never acknowledge messages",
  { timeout: 20000 },
  async (t) => {
    const f = await fixture(t);
    const client = new Client({ name: "resource-subscription-test", version: "1.0.0" });
    beforeFixtureCleanup(t, () => client.close());
    const updates: string[] = [];
    const logs: unknown[] = [];
    let listChanges = 0;
    client.setNotificationHandler("notifications/resources/list_changed", () => {
      listChanges++;
    });
    client.setNotificationHandler("notifications/resources/updated", (notification) => {
      updates.push(notification.params.uri);
    });
    client.setNotificationHandler("notifications/message", (notification) => {
      logs.push(notification);
    });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [entry, "--cwd", f.b],
        env: process.env as Record<string, string>,
        stderr: "pipe",
      }),
    );
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      assert.notEqual(result.isError, true, JSON.stringify(result.content));
      return result.structuredContent as Record<string, any>;
    };
    const scanWhenIdle = async () => {
      for (let attempt = 0; attempt < 30; attempt++) {
        const result = await client.callTool({ name: "scan_repository", arguments: {} });
        if (!result.isError) return;
        // The shared monitor can own a scan; busy means this explicit scan never started.
        assert.match(JSON.stringify(result.content), /gitbeacon is busy:.*coordination\.lock/);
        await delay(100);
      }
      assert.fail("Monitor never yielded the coordination scan lock");
    };
    const joined = await call("join_session");
    const uri = joined.inboxUri;
    assert.deepEqual(
      (await client.listResources()).resources.map((resource) => resource.uri),
      [uri],
    );
    await assert.rejects(client.subscribeResource({ uri: `gitbeacon://inbox/${"0".repeat(64)}` }), /not bound/);
    await call("track_repository");
    await writeFile(join(f.b, "shared.txt"), "unfinished receiver change\n");
    await f.commit(f.a, "shared.txt", "peer conflict\n");
    await scanWhenIdle();
    await delay(1200);
    assert.deepEqual(updates, [], "Unsubscribed connections must not receive resource updates");
    await client.subscribeResource({ uri });
    for (let i = 0; i < 30 && !updates.length; i++) await delay(100);
    assert.ok(updates.length > 0);
    assert.ok(updates.every((updated) => updated === uri));
    assert.match(JSON.stringify(await client.readResource({ uri })), /conflict/);
    const batch = await call("receive_messages", { sessionToken: joined.sessionToken });
    assert.ok(batch.notifications.length > 0);
    const repo = await repository(f.b);
    for (const notification of batch.notifications)
      assert.equal(await readReceipt(repo, joined.session.key, notification.event.id), undefined);
    await call("acknowledge_messages", { sessionToken: joined.sessionToken, deliveryId: batch.deliveryId });
    await client.unsubscribeResource({ uri });
    await delay(1100);
    const count = updates.length;
    await f.commit(f.a, "shared.txt", "a different peer conflict\n");
    await scanWhenIdle();
    await delay(1200);
    assert.equal(updates.length, count, "Unsubscribed connections must stop receiving updates");
    assert.deepEqual(logs, [], "Business notices must not use the logging surface");
    await call("leave_session", { sessionToken: joined.sessionToken });
    assert.deepEqual((await client.listResources()).resources, []);
    assert.ok(listChanges >= 2, "Joining and leaving must announce resource-list changes");
    await assert.rejects(client.subscribeResource({ uri }), /not bound/);
  },
);
