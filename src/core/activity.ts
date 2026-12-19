import type { Conflict, Revision } from "./conflicts.ts";
import type { Session, SharedEvent } from "./mailbox.ts";
import { hash } from "./store.ts";

export interface ScanReport {
  source: string;
  revisions: Revision[];
  sessions: { key: string; issues: Conflict[]; errors: string[] }[];
  errors: string[];
  changes?: Activity[];
}

export interface Activity {
  type:
    | "branch.updated"
    | "worktree.changed"
    | "pr.updated"
    | "conflict.detected"
    | "conflict.resolved"
    | "session.joined"
    | "session.left"
    | "message.received"
    | "message.acknowledged"
    | "upstream.changed"
    | "intent.overlap";
  id: string;
  at: string;
  sessionKey?: string;
}

/** A failed observation cannot establish a removal or a resolution. */
export function scanChanges(previous: ScanReport | undefined, current: ScanReport, at: string) {
  const changes: Activity[] = [];
  if (previous?.source !== current.source) previous = undefined;
  const old = new Map(previous?.revisions.map((rev) => [rev.id, rev]));
  const record = (rev: Revision) =>
    changes.push({
      id: rev.id,
      at,
      type: rev.kind === "pr" ? "pr.updated" : rev.root ? "worktree.changed" : "branch.updated",
    });
  for (const rev of current.revisions) {
    const before = old.get(rev.id);
    if (previous && (!before || hash(before) !== hash(rev))) record(rev);
    old.delete(rev.id);
  }
  if (!current.errors.length) for (const rev of old.values()) record(rev);
  const conflicts = (report: ScanReport) =>
    new Map(
      report.sessions.map((s) => [
        s.key,
        new Set(s.issues.filter((i) => i.level === "conflict").map((i) => i.incoming.id)),
      ]),
    );
  const prior = previous ? conflicts(previous) : new Map<string, Set<string>>(),
    now = conflicts(current);
  // A partial scan can lose sight of a conflict before a later scan confirms its resolution.
  for (const event of previous?.changes ?? []) {
    if (!event.sessionKey) continue;
    const tracked = prior.get(event.sessionKey);
    if (event.type === "conflict.detected") tracked?.add(event.id);
    if (event.type === "conflict.resolved") tracked?.delete(event.id);
  }
  for (const session of current.sessions) {
    const sessionKey = session.key;
    for (const id of now.get(sessionKey)!)
      if (!prior.get(sessionKey)?.has(id)) changes.push({ type: "conflict.detected", id, at, sessionKey });
    if (!session.errors.length && !session.issues.some((i) => i.level === "unknown"))
      for (const id of prior.get(sessionKey) ?? [])
        if (!now.get(sessionKey)?.has(id)) changes.push({ type: "conflict.resolved", id, at, sessionKey });
  }
  return changes.slice(-100);
}

export function sessionActivity(s: Session): Activity {
  return { id: s.key, type: s.closedAt ? "session.left" : "session.joined", at: s.closedAt ?? s.createdAt };
}

export function messageActivity(
  event: Pick<SharedEvent, "id" | "kind" | "createdAt" | "sender">,
  acknowledged?: string,
): Activity {
  const type = acknowledged
    ? "message.acknowledged"
    : event.kind === "upstream"
      ? "upstream.changed"
      : event.sender.adapter === "gitbeacon" && event.sender.session === "intent"
        ? "intent.overlap"
        : "message.received";
  return { id: event.id, type, at: acknowledged ?? event.createdAt };
}
