# Source-centered coordination

gitbeacon tracks a source's registered local repositories, branches and worktrees,
configured remote branches, and (with GitHub authorization) accessible fork
networks and open PRs. It diagnoses conflicts and routes durable notices to the
participating subscriptions, then notifies active MCP listeners.
It never treats a notice as authorization to change Git state.

## Enable

After user authorization, invoke:

```json
{ "cwd": "/absolute/path/to/clone", "github": true }
```

with `track_repository`. On a new registration, omitting `github` leaves GitHub
API discovery off. On an existing registration, omission preserves its setting;
pass `github=false` explicitly to turn off its GitHub API discovery. The call
authorizes private fetches of configured remote branches even when `github=false`.
A host may require tool approval.

Register each independent clone that should participate. Local remote paths are
recursively discovered, including clone-of-clone relationships. Upstream/origin
identities normalize SSH/HTTPS spellings; GitHub API discovery resolves forks to
their root source. `source` explicitly overrides source selection when needed.
Existing repository identities and ordinary mailboxes remain separate. Discovery
preserves existing member preferences (including GitHub opt-in and disabled
tracking) and inherits a registered local parent's canonical source identity.

Each independent participant calls `join_session`, saves its private token and
uses an existing full ref (default `refs/heads/main`, or pass e.g.
`refs/heads/master`). Its current worktree snapshots determine conflict relevance;
this analysis is not restricted to the subscription's upstream ref. Joining alone
does not authorize source tracking. Enabling tracking starts a monitor candidate
even before a participant joins; the server connection must remain open.

The shared monitor observes all local branch/remote-tracking refs in registered
repositories, all accessible worktrees, and their staged/working snapshots. The
periodic local scan delay is five seconds plus scan time; remote/API inventories
refresh no more frequently than once per minute. Untracked non-ignored files are
included; ignored files are not imported. Configured remote branches are fetched
into a private observer. `github=true` additionally discovers accessible fork
networks and open PR head/base SHAs with paginated metadata requests. Source
groups scan independently: a stalled remote cannot stop other groups or the
monitor's heartbeat/ref loop. A group never overlaps its own in-flight scan.
The initial upstream baseline does not suppress newly diagnosed notices about
conflicts that predate enrollment.

Filesystem hints from up to 128 tracked worktree roots trigger a scan of the
affected sources, coalesced over 350 ms. Watches are recursive on macOS and
top-level elsewhere. Periodic scans cover missed events and unsupported watches.
The monitor caches up to 2,048 known comparisons for one minute, keyed by
observer, ordered commit pair and case sensitivity. It still takes fresh worktree
snapshots. Unknown results and explicit scans always retry the comparison.

## Edit plans

Use the same `cwd`, full `ref` and private `sessionToken` as the joined participant.

```ts
const files = ["src/auth.ts"];
const check = await client.callTool({ name: "check_overlap", arguments: { ...scope, files } });
// After reviewing overlaps and confirming permission to share the plan:
await client.callTool({
  name: "declare_intent",
  arguments: { ...scope, files, intent: "Update the sign-in form", ttlSeconds: 900 },
});
await client.callTool({ name: "release_intent", arguments: scope });
```

Declarations replace or renew this participant's full set of paths (1–128,
16 KiB serialized, optional description up to 512 characters). They apply to
linked worktrees of one repository, independently of source tracking. Only
share text appropriate for repository participants. Matching honors Git case
settings and file/directory collisions. Both affected inboxes receive a durable
`intent.overlap` warning on a new overlap. Repeating an unchanged plan refreshes
its expiry without another warning. `check_overlap` defaults to your active
plan. `release_intent` takes optional exact paths and otherwise clears the plan.
Plans expire after 1–3600 seconds (default 900), on leave, or on rejoin. No
operation here locks or modifies a working file.

## Results

`coordination_status` returns tracking configuration and the latest source-group
report: inventories, cloud/remote timestamps, coverage errors and per-session
findings. `scan_repository` performs an immediate scan; it does not bypass remote
caching. Manual scans wait up to five seconds for a busy source lock. Failed scans expose
`lastScanError` without discarding the last complete report. Always check errors
and timestamps: an old report is not evidence of a current clean state. Corrupt
registrations are retained and quarantined; known unrelated sources continue.
If a corrupt entry's source cannot be established, coverage is explicitly unknown.

| Level      | Meaning                                                                                                             |
| ---------- | ------------------------------------------------------------------------------------------------------------------- |
| `conflict` | Native Git reports a merge conflict, or merged paths collide on the receiver's case-insensitive filesystem.         |
| `overlap`  | Paths overlap but Git can merge these snapshots cleanly. Semantic compatibility is not established.                 |
| `unknown`  | History/objects are unavailable, observation failed, the worktree raced, or snapshot/merge support is insufficient. |
| `resolved` | A previously reported condition is no longer present in the latest complete analysis.                               |

A confirmed conflict stays visible even if another observation is incomplete;
errors and unknown findings remain in the same report. PR heads are compared to
local snapshots; a participant on a PR's own head branch also gets its head/base
merge diagnosis. Source-wide observation errors notify participating sessions
rather than silently declaring them unaffected.

Stable reports are deduplicated. Changed reports and resolutions create new
session-scoped message events. Truncated notice previews contain total counts;
the full current report is available through `coordination_status`. Messages
retain private resumable inboxes, explicit ACK, partial-write recovery and GC.

## Active connections

MCP 2026-07-28 lists only `gitbeacon://health`: local monitor status, active
listen streams, latest observed notice age in milliseconds, and process-local
tool counters. No participant credentials are needed for these aggregates.

`join_session.resourceUris` includes `repository`, `worktrees`, `branches`,
`sessions`, `conflicts` and `changes`. Use these exactly like `inboxUri` below.
`conflicts` includes scan time, comparison hits and misses, and the caller's
latest findings (`null` when unavailable). `changes` shows the pending candidate
count before file relevance checks and up to 100 recent activity records, combining
scan deltas, current session state and the caller's retained message/receipt
metadata. It is a snapshot; cleanup and newer state can replace entries.
Keep all private URIs and the token confidential. `inboxUri` grants change
notifications only. Each read also requires the corresponding private token.
For example, using the TypeScript client and the structured join result:

```ts
const { inboxUri, sessionToken } = joined;
const stream = await client.listen({ resourceSubscriptions: [inboxUri] });
if (stream.honoredFilter.resourceSubscriptions?.includes(inboxUri)) {
  const inbox = await client.readResource({
    uri: inboxUri,
    _meta: { "io.github.shenyankm.gitbeacon/sessionToken": sessionToken },
  });
}
```

Read after subscribing and on `notifications/resources/updated` for at most
eight unacknowledged automatic notices. Check the acknowledged subset: the
server considers the first 64 URIs per request and skips invalid grants.
Cancel each stream by request ID (`stream.close()`), and subscribe again
after reconnect. Any process sharing the same state root can use these
explicit credentials. Leaving disables access. Every rejoin rotates the URI;
replace the old listener. Missing, expired or unauthorized inboxes return
`-32602`. Poll `receive_messages` if the host cannot supply read metadata.

Supported 2025 clients retain connection-bound resources, `resources/subscribe`,
`resources/unsubscribe` and `notifications/resources/list_changed`.
Business data is not sent through logging notifications. Manual/file-scoped
messages keep the original poll-time relevance rules.

Neither a notification nor a resource read confirms acceptance. Call
`receive_messages`, accept the complete batch, then `acknowledge_messages` with
its exact `deliveryId`, cwd, ref and private token. Notifications do not supersede
pending batches. Reconnection with the same token preserves unread notices.

Presence is separate from durable subscriptions. A connection renews a ten-second
lease, removes its own lease on graceful close, and expires after a crash.
`list_sessions.online` means an unexpired lease owned by a live process, not that
a model is thinking. Independent MCP processes each push only to their own bound
connections. Shared monitor ownership can recover a verifiably dead owner after
SIGKILL without removing live or ambiguous locks; see [maintenance](maintenance.md).

## Safety and coverage boundaries

- Git refs, objects, temporary indexes and synthetic snapshot commits are written
  only in private observer storage. Source HEADs, refs, indexes and working files
  are not synchronized. GitHub APIs are read-only; no PR/branch is created or pushed.
- Observer operations disable global/system Git configuration and hooks; fetched
  repository content is never executed as instructions or project scripts. Only
  whitelisted non-executable source Git settings are forwarded for snapshots;
  configured external filters and private info/attributes are not approximated.
- Actual merge diagnosis needs Git with `merge-tree --write-tree` support
  (Git 2.38+). Missing/unsupported history is unknown, not clean. Dirty sparse
  worktrees, skip-worktree/assume-unchanged indexes and unmerged/unreadable indexes
  are not silently approximated. Uncommitted submodule contents are unknown in
  the parent snapshot; register the child repository separately. Dirty snapshots
  requiring external clean/process filters or private Git info/attributes are
  unknown instead of silently changing normalization semantics.
- Worktree observation is not an atomic filesystem snapshot. Detected races are
  rejected; notices are advisory and actual Git changes still require fresh checks.
- Local coverage includes registered clones and discoverable local remotes, not
  every folder on disk. Separate machines require their own local deployment or
  a reachable Git remote; this is not cross-machine process discovery.
- PR APIs currently target GitHub/GitHub-compatible endpoints, not GitLab or
  Bitbucket. Network/auth/rate-limit failures remain explicit coverage errors.
- Large fork networks cost API calls, Git transfers, comparisons and disk. Report
  state is bounded by the existing 2 MiB JSON limit; exceeding it is an error, not
  permission to drop coverage. Observer Git object compaction is not automated.
- Transport push is implemented and tested. Whether Codex/another host injects a
  notification into a model or wakes an idle turn is host behavior, not a generic
  MCP guarantee. Polling remains a supported fallback.

Disable a local registration with `track_repository({enabled:false})`; other
registered members continue independently. Leave subscriptions explicitly when
finished. Disabling tracking or disconnecting does not delete unread messages.

## Reproduce acceptance

```sh
npm run check
node scripts/acceptance-live.mjs https://github.com/koriym/Koriym.Psr4List
node --experimental-strip-types scripts/acceptance-codex.mjs
node --experimental-strip-types scripts/diagnose-real.mjs --verify-fixes
```

The live script requires authenticated `gh`, network access and an accessible
open PR with a regular changed file. It makes read-only remote calls, creates a
conflicting edit only in a disposable local checkout, and checks automatic MCP
push, resource updates, ACK and preservation of local refs/index/work. A closed
or changed fixture PR can require choosing another small source with an open PR.

The native script requires logged-in Codex and runs a real model turn. Tracking
is explicitly enabled by the operator before the model joins (avoiding host
approval-policy ambiguity); the MCP state directory is passed explicitly through
server env. This acceptance establishes model/tool consumption and explicit ACK,
not idle-model wake-up. No production workspace or remote branch is modified.
