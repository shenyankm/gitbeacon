# GitBeacon collaboration examples

## Edit plans

For an enrolled participant, pass the saved absolute `cwd`, full `ref`, and private `sessionToken` as `scope`:

```js
const files = ["src/parser.ts", "tests/parser.test.ts"];
await call("check_overlap", { ...scope, files });
// After reviewing the result and confirming permission to share:
await call("declare_intent", { ...scope, files, intent: "Handle empty input" });
// After finishing the parser, retain only the test plan:
await call("release_intent", { ...scope, files: ["src/parser.ts"] });
```

Use Git paths relative to the root. A declaration replaces the full plan, expires in 15 minutes by default, and is invalidated on leave or rejoin. Renew only while still working. Omit `files` from `release_intent` to release everything. Participants in linked worktrees can see matching paths and descriptions, so omit sensitive material. Independent clones have separate plans.

## Resource reads on MCP 2026-07-28

Use the latest `join_session` result. Replace all URIs after a rejoin. For an authorized participant, select only the views needed: `repository`, `branches`, `worktrees`, `sessions`, `changes`, or `conflicts`.

```js
const uri = joined.resourceUris.changes;
const stream = await client.listen({ resourceSubscriptions: [uri] });
if (stream.honoredFilter.resourceSubscriptions?.includes(uri)) {
  await client.readResource({
    uri,
    _meta: { "io.github.shenyankm.gitbeacon/sessionToken": joined.sessionToken },
  });
}
// Repeat the read on notifications; close the stream when no longer needed.
await stream.close();
```

The recent activity view is bounded and may omit older events. Use `receive_messages` and the complete-batch ACK workflow for reliable delivery. Check `gitbeacon://health` for local monitor status without sending a token.

## Scanning

Use `coordination_status` for the latest report. For an authorized immediate `scan_repository`, ordinary clients receive a synchronous response. If the host negotiated Tasks and returned `resultType: "task"`, keep the task ID private and poll `tasks/get` at `pollIntervalMs`. Check `result.isError` on completion. Report failed, cancelled or expired work as incomplete. Avoid starting a duplicate scan while waiting. Use `tasks/cancel` if the user stops the scan.

The optional prompts `start_collaboration`, `review_changes`, `resolve_conflicts`, `prepare_commit`, and `handoff` provide checklists. Invoking a prompt does not authorize any action.
