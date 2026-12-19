import { posix, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { pathMatcher } from "./changes.ts";
import { eventFilename, readSession, sessionKey, sessionsIn, validateEvent, type AgentMessage } from "./mailbox.ts";
import { mcpIdentity, newSessionToken, type McpMailboxOptions } from "./mcp-mailbox.ts";
import { inspectRepository } from "./repository.ts";
import { hash, readJson, withLock, writeJson } from "./store.ts";

const file = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (path) =>
      !/^(?:[\\/]|[A-Za-z]:)/.test(posix.normalize(path)) &&
      !path.includes("\0") &&
      !path.split(/[\\/]/).some((part) => part === ".." || part.toLowerCase() === ".git") &&
      !path.endsWith("/") &&
      !(process.platform === "win32" && path.includes("\\")) &&
      posix.normalize(path) !== ".",
    "Use repository-relative Git file paths with slash separators and no parent traversal.",
  );
export const intentFiles = z
  .array(file)
  .min(1)
  .max(128)
  .refine((files) => Buffer.byteLength(JSON.stringify(files)) <= 16384);
export const intentText = z.string().trim().min(1).max(512);
export const intentTtl = z.number().int().min(1).max(3600);
const id = z.string().regex(/^[a-f0-9]{64}$/);
const claim = z.strictObject({
  key: id,
  activation: id,
  files: intentFiles,
  intent: intentText.optional(),
  expiresAt: z.number().int(),
});
const state = z.strictObject({ claims: z.array(claim), pending: z.array(z.looseObject({ id })) });
type Action =
  | { action: "declare"; files: string[]; intent?: string; ttlSeconds?: number }
  | { action: "release" | "check"; files?: string[] };

export async function fileIntent(options: McpMailboxOptions & Action) {
  const { cwd, ref, sessionToken, signal, action } = options;
  const files =
    options.files && [...new Set(intentFiles.parse(options.files).map((path) => posix.normalize(path)))].sort();
  const { repository: repo } = await inspectRepository(cwd, signal);
  if (!repo) throw new Error("Join this repository first.");
  const key = sessionKey(repo, mcpIdentity(sessionToken), ref);
  const directory = repo.directory;
  const path = join(directory, "intents.json");
  const run = async () => {
    const session = await readSession(repo, key);
    if (!session?.activationToken || session.closedAt) throw new Error("A matching open session is required.");
    const saved = await readJson(path, true);
    const entries = saved === undefined ? { claims: [], pending: [] } : state.parse(saved);
    async function publish(messages: { id: string }[]) {
      for (const value of messages) {
        const event = validateEvent(value, value.id, false);
        if (event.kind !== "message" || event.sender.adapter !== "gitbeacon" || event.sender.session !== "intent")
          throw new Error("Invalid intent notice; preserve state.");
        const location = join(directory, "events", eventFilename(event));
        const existing = await readJson(location, true);
        if (existing === undefined) await writeJson(location, event, () => signal?.throwIfAborted());
        else if (!isDeepStrictEqual(existing, event)) throw new Error("Conflicting intent notice; preserve state.");
      }
    }
    if (action !== "check" && entries.pending.length) await publish(entries.pending);
    const open = new Map(
      (await sessionsIn(repo))
        .filter((s) => !s.closedAt && s.activationToken)
        .map((s) => [s.key, hash(s.activationToken)]),
    );
    const now = Date.now();
    const active = entries.claims.filter((row) => row.expiresAt > now && open.get(row.key) === row.activation);
    const previous = active.find((row) => row.key === key);
    const others = active.filter((row) => row.key !== key);
    let own = previous;
    if (action === "declare") {
      own = claim.parse({
        key,
        activation: hash(session.activationToken),
        files,
        intent: options.intent,
        expiresAt: now + 1000 * intentTtl.parse(options.ttlSeconds ?? 900),
      });
    } else if (action === "release" && previous) {
      const remaining = files ? previous.files.filter((path) => !files.includes(path)) : [];
      own = remaining.length ? { ...previous, files: remaining } : undefined;
    }
    const selected = action === "check" && files ? files : (own?.files ?? []);
    const matches = await pathMatcher(repo.root, new Set(selected), signal);
    const overlaps = others.flatMap((row) => {
      const common = row.files.filter(matches);
      return common.length
        ? [{ sessionKey: row.key, files: common, intent: row.intent, expiresAt: row.expiresAt }]
        : [];
    });
    if (action !== "check") {
      const pending: AgentMessage[] = [];
      if (action === "declare" && overlaps.length) {
        const matched = await pathMatcher(repo.root, new Set(previous?.files), signal);
        for (const peer of overlaps) {
          if (peer.files.every(matched) && previous?.intent === own?.intent) continue;
          pending.push({
            kind: "message",
            id: newSessionToken(),
            createdAt: new Date(now).toISOString(),
            sender: { adapter: "gitbeacon", session: "intent", root: repo.root },
            recipients: [key, peer.sessionKey],
            files: [],
            text: JSON.stringify({
              type: "intent.overlap",
              sessionKey: key,
              peer: peer.sessionKey,
              files: peer.files,
              intent: own?.intent,
              expiresAt: own?.expiresAt,
            }),
          });
        }
      }
      // Keep a retryable outbox if publication stops after committing the claims.
      const next = own ? [...others, own] : others;
      await writeJson(path, { claims: next, pending }, () => signal?.throwIfAborted());
      if (pending.length) {
        await publish(pending);
        await writeJson(path, { claims: next, pending: [] });
      }
    }
    return { files: own?.files ?? [], expiresAt: own?.expiresAt ?? null, overlaps };
  };
  return action === "check"
    ? run()
    : withLock(join(repo.directory, "publish.lock"), run, { signal, waitMs: 5000, recoverDeadOwner: true });
}
