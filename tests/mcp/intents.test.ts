import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fixture, git } from "../helpers.ts";
import { connectMcp, inbox } from "./helpers.ts";
import { fileIntent } from "../../src/core/intents.ts";

test("edit plans warn only affected participants, deduplicate renewals and release selected paths", async (t) => {
  const f = await fixture(t);
  const a = await connectMcp(t, f.a),
    b = await connectMcp(t, f.b);
  const first = await a.call("join_session"),
    second = await b.call("join_session"),
    third = await b.call("join_session");
  const plan = { sessionToken: first.sessionToken, files: ["src/./one.ts", "two.ts"], intent: "change parser" };
  const edit = { sessionToken: second.sessionToken, files: ["src/one.ts"] };
  await assert.rejects(b.call("declare_intent", plan), /open session/);
  for (const file of ["/tmp/file", "../x", "x/../y", ".", "src/", "a\0b", ".git/config", "./C:/file"])
    await assert.rejects(a.call("declare_intent", { ...plan, files: [file] }));
  assert.deepEqual((await a.call("declare_intent", plan)).overlaps, []);
  const check = await b.call("check_overlap", edit);
  assert.equal(check.overlaps[0].intent, plan.intent);
  assert.deepEqual(check.overlaps[0].files, edit.files);
  assert.deepEqual(check.files, []);
  await b.call("declare_intent", edit);
  await b.call("declare_intent", edit);
  for (const joined of [first, second, third]) {
    const result = await a.client.readResource(inbox(joined));
    assert.ok("text" in result.contents[0]);
    const events = JSON.parse(result.contents[0].text).events;
    assert.equal(events.length, joined === third ? 0 : 1);
    if (events.length) assert.equal(JSON.parse(events[0].text).type, "intent.overlap");
  }
  assert.deepEqual((await a.call("release_intent", { ...edit, sessionToken: first.sessionToken })).files, ["two.ts"]);
  assert.deepEqual((await b.call("check_overlap", edit)).overlaps, []);
  const scope = { cwd: f.a, sessionToken: first.sessionToken, ref: "refs/heads/main" };
  await fileIntent({ ...scope, action: "declare", files: edit.files, ttlSeconds: 1 });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 2000 });
  assert.deepEqual((await fileIntent({ ...scope, action: "check" })).files, []);
  t.mock.timers.reset();
  await a.call("leave_session", { sessionToken: first.sessionToken });
  await assert.rejects(a.call("check_overlap", { sessionToken: first.sessionToken }), /open session/);
  await a.call("join_session", { sessionToken: first.sessionToken });
  assert.deepEqual((await a.call("check_overlap", { sessionToken: first.sessionToken })).files, []);
});

test("simultaneous declarations produce a single shared notice, isolated from other clones", async (t) => {
  const f = await fixture(t);
  const clone = join(f.root, "clone");
  git(f.root, "clone", f.main, clone);
  const a = await connectMcp(t, f.a);
  const b = await connectMcp(t, f.b);
  const first = await a.call("join_session");
  const second = await b.call("join_session");
  const files = ["shared.txt"];
  const plans = await Promise.all([
    a.call("declare_intent", { sessionToken: first.sessionToken, files }),
    b.call("declare_intent", { sessionToken: second.sessionToken, files }),
  ]);
  assert.deepEqual(plans.map((plan) => plan.overlaps.length).sort(), [0, 1]);
  const other = await a.call("join_session", { cwd: clone });
  assert.deepEqual(
    (await a.call("check_overlap", { cwd: clone, sessionToken: other.sessionToken, files })).overlaps,
    [],
  );
  const one = await a.call("receive_messages", { sessionToken: first.sessionToken });
  const two = await b.call("receive_messages", { sessionToken: second.sessionToken });
  assert.equal(one.notifications.length, 1);
  assert.equal(two.notifications.length, 1);
  assert.equal(one.notifications[0].event.id, two.notifications[0].event.id);
  await a.call("acknowledge_messages", { sessionToken: first.sessionToken, deliveryId: one.deliveryId });
  assert.equal((await b.call("receive_messages", { sessionToken: second.sessionToken })).deliveryId, two.deliveryId);
});
