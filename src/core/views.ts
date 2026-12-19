import { basename, join } from "node:path";
import { messageActivity, sessionActivity, type ScanReport } from "./activity.ts";
import { branchStatus } from "./branch-status.ts";
import { trackingIn } from "./coordination.ts";
import { diagnosticMessage } from "./diagnostics.ts";
import { git, gitRefLines, listWorktrees } from "./git.ts";
import { readReceipt, sessionsIn, type Session, type SharedEvent } from "./mailbox.ts";
import { inspectRepository } from "./repository.ts";
import { readJson } from "./store.ts";

export const views = ["repository", "worktrees", "branches", "conflicts", "sessions", "changes"] as const;
export type View = (typeof views)[number];
export type Routing = Pick<SharedEvent, "id" | "kind" | "createdAt" | "sender" | "recipients">;

export async function viewData(
  kind: View,
  repo: { directory: string },
  session: Session,
  signal: AbortSignal,
  routing: () => Promise<Routing[]>,
) {
  if (kind === "sessions") {
    return {
      sessions: (await sessionsIn(repo)).map(({ key, root, ref, createdAt, closedAt }) => ({
        key,
        root,
        ref,
        createdAt,
        closedAt,
      })),
    };
  }
  if (kind === "changes" || kind === "conflicts") {
    const tracking = await trackingIn(repo);
    const saved = (await readJson(join(repo.directory, "coordination-report.json"), true)) as
      (ScanReport & { checkedAt: string; metrics?: object }) | undefined;
    const report = tracking?.enabled && saved?.source === tracking.source ? saved : undefined;
    if (kind === "conflicts") {
      const current = report?.sessions.find((s) => s.key === session.key);
      const failure = (await readJson(join(repo.directory, "coordination-error.json"), true)) as
        { message?: string } | undefined;
      return {
        tracked: !!tracking?.enabled,
        checkedAt: report?.checkedAt ?? null,
        metrics: report?.metrics,
        issues: current?.issues ?? null,
        errors: current?.errors ?? report?.errors ?? [],
        lastScanError: failure?.message ?? null,
      };
    }
    const changes = (report?.changes ?? []).filter((event) => !event.sessionKey || event.sessionKey === session.key);
    changes.push(...(await sessionsIn(repo)).map(sessionActivity));
    const events = (await routing()).filter((event) => event.recipients.includes(session.key));
    let pending = 0;
    for (let i = 0; i < events.length; i += 16) {
      signal.throwIfAborted();
      const batch = events.slice(i, i + 16);
      const receipts = await Promise.all(batch.map((event) => readReceipt(repo, session.key, event.id)));
      for (const [n, event] of batch.entries()) {
        const receipt = receipts[n];
        if (!receipt) pending++;
        if (receipt?.status !== "irrelevant") changes.push(messageActivity(event, receipt?.at));
      }
    }
    return { pending, changes: changes.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 100) };
  }
  const current = await inspectRepository(session.root, signal);
  if (current.repository?.directory !== repo.directory)
    throw new Error("Repository identity changed. Verify the current worktree.");
  if (kind === "worktrees") return { worktrees: await listWorktrees(session.root) };
  if (kind === "branches") {
    const lines = gitRefLines(
      await git(
        session.root,
        ["for-each-ref", "--format=%(refname)%00%(objectname)", "refs/heads/", "refs/remotes/"],
        signal,
        "paths",
      ),
    );
    return {
      branches: lines.filter(Boolean).map((line) => {
        const [ref, commit] = line.split("\0");
        return { ref, commit };
      }),
    };
  }
  return {
    id: current.id,
    name: basename(current.root),
    root: current.root,
    status: await branchStatus({ cwd: current.root, signal }).catch((error) => {
      signal.throwIfAborted();
      return { error: diagnosticMessage(error) };
    }),
  };
}
