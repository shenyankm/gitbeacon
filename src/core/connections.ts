import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { ResourceNotFoundError, ResourceTemplate, type McpServer, type RequestId } from "@modelcontextprotocol/server";
import { eventsIn, readReceipt, readSession, type Session } from "./mailbox.ts";
import type { Repository } from "./repository.ts";
import { checkManagedRoot, checkStateDirectory, hash, isId, readJson, stateDirectory, writeJson } from "./store.ts";

import { MCP_INLINE_BYTES } from "./mcp-mailbox.ts";
import { daemonStatus } from "./daemon-state.ts";
import { views, viewData, type View, type Routing } from "./views.ts";

interface Presence {
  connection: string;
  pid: number;
  expiresAt: number;
  keys: string[];
}

export async function onlineSessions(repo: Repository): Promise<string[]> {
  const directory = join(repo.directory, "connections");
  await checkStateDirectory(directory, true);
  const files = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const keys = new Set<string>();
  for (let offset = 0; offset < files.length; offset += 16) {
    const batch = await Promise.allSettled(
      files.slice(offset, offset + 16).map(async (file) => {
        if (!/^[a-f0-9]{64}\.json$/.test(file)) return [];
        const record = (await readJson(join(directory, file), true)) as Presence | undefined;
        if (!record) return [];
        if (
          record.connection !== file.slice(0, -5) ||
          !Number.isInteger(record.pid) ||
          record.pid <= 0 ||
          !Number.isFinite(record.expiresAt) ||
          !Array.isArray(record.keys) ||
          !record.keys.every(isId)
        )
          throw new Error("Corrupt connection presence; cannot establish online state.");
        if (record.expiresAt <= Date.now() || record.expiresAt > Date.now() + 15_000) return [];
        try {
          process.kill(record.pid, 0);
        } catch {
          return [];
        }
        const present: string[] = [];
        for (const key of record.keys) {
          if (keys.has(key)) continue;
          const session = await readSession(repo, key);
          if (session && !session.closedAt) present.push(key);
        }
        return present;
      }),
    );
    for (const result of batch) {
      if (result.status === "rejected") throw result.reason;
      for (const key of result.value) keys.add(key);
    }
  }
  return [...keys];
}

// This grant only permits change notifications. A rejoin rotates the activation nonce.
export function inboxUri(repositoryId: string, session: Session, kind: View | "inbox" = "inbox") {
  if (!session.activationToken) throw new Error("Missing inbox activation.");
  const grant = hash([kind, repositoryId, session.key, session.activationToken]);
  return `gitbeacon://${kind}/${repositoryId}/${session.key}/${grant}`;
}

async function resolveResource(uri: string) {
  const match = /^gitbeacon:\/\/([a-z]+)\/([a-f0-9]{64})\/([a-f0-9]{64})\/[a-f0-9]{64}$/.exec(uri);
  if (!match) return;
  const [, name, id, key] = match;
  const kind = name as View | "inbox";
  if (kind !== "inbox" && !views.includes(kind)) return;
  const directory = join(stateDirectory(), "repos", id);
  await checkManagedRoot();
  await checkStateDirectory(directory, true);
  await checkStateDirectory(join(directory, "sessions"), true);
  const session = await readSession({ directory }, key);
  if (!session?.activationToken || session.closedAt || session.adapter !== "mcp" || inboxUri(id, session, kind) !== uri)
    return;
  for (const child of ["events", "receipts", "trash"]) await checkStateDirectory(join(directory, child));
  return { repo: { directory }, key, session, kind };
}

async function notices<T extends Routing>(
  repo: Pick<Repository, "directory">,
  key: string,
  signal: AbortSignal,
  snapshot: T[],
) {
  const events = [];
  for (const event of snapshot) {
    signal.throwIfAborted();
    if (
      event.kind === "message" &&
      event.sender.adapter === "gitbeacon" &&
      event.recipients.includes(key) &&
      !(await readReceipt(repo, key, event.id))
    )
      events.push(event);
    if (events.length === 8) break;
  }
  return events;
}

/** Push is transport delivery, never implicit acknowledgement or proof of a model turn. */
export function connectionDelivery(
  server: McpServer,
  signal: AbortSignal,
  diagnostic: (error: unknown) => void,
  modern: boolean,
  metrics?: () => object,
) {
  const connection = randomBytes(32).toString("hex");
  const bindings = new Map<string, { repo: Repository; key: string }>();
  const locations = new Map<string, Repository>();
  const lastUpdate = new Map<string, string>();
  const subscriptions = new Set<string>();
  const streams = new Map<RequestId, Set<string>>();
  async function lookup(uri: string) {
    if (modern) return resolveResource(uri);
    const binding = bindings.get(uri.slice("gitbeacon://inbox/".length));
    if (!binding) return;
    const session = await readSession(binding.repo, binding.key);
    if (session && !session.closedAt) return { ...binding, session, kind: "inbox" as const };
  }
  const healthUri = "gitbeacon://health";
  let lastNoticeDelayMs: number | null = null;
  async function health() {
    const { running } = await daemonStatus();
    return { monitorRunning: running, subscriptions: streams.size, lastNoticeDelayMs, tools: metrics?.() };
  }
  const resource = (uri: string, data: object) => ({
    contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data) }],
  });
  if (modern) {
    server.registerResource(
      "health",
      healthUri,
      { mimeType: "application/json", description: "Local monitor and aggregate performance counters." },
      async () => resource(healthUri, await health()),
    );
    for (const kind of views) {
      server.registerResource(
        kind,
        new ResourceTemplate(`gitbeacon://${kind}/{repository}/{key}/{grant}`, { list: undefined }),
        {
          mimeType: "application/json",
          description: `Private ${kind} snapshot. Use join_session resourceUris and the same sessionToken metadata as the inbox.`,
        },
        async (uri, _vars, context) => {
          const binding = await resolveResource(uri.href);
          const token = context.mcpReq._meta?.["io.github.shenyankm.gitbeacon/sessionToken"];
          if (!binding || binding.kind !== kind || !isId(token) || hash(token) !== binding.session.session)
            throw new ResourceNotFoundError(uri.href);
          const readSignal = AbortSignal.any([signal, context.mcpReq.signal]);
          const data = await viewData(kind, binding.repo, binding.session, readSignal, () =>
            eventsIn(binding.repo, undefined, readSignal),
          );
          return resource(uri.href, data);
        },
      );
    }
  }
  const template = modern ? "gitbeacon://inbox/{repository}/{key}/{grant}" : "gitbeacon://inbox/{key}";
  server.registerResource(
    "inbox",
    new ResourceTemplate(template, {
      list: modern
        ? undefined
        : async () => ({
            resources: [...bindings.keys()].map((key) => ({
              uri: `gitbeacon://inbox/${key}`,
              name: `inbox-${key}`,
              mimeType: "application/json",
            })),
          }),
    }),
    {
      mimeType: "application/json",
      description: modern
        ? "Use the latest join_session inboxUri and pass its private sessionToken in _meta['io.github.shenyankm.gitbeacon/sessionToken'] on each read. Reads never ACK."
        : "Automatic coordination notices bound to this legacy connection. Reads never ACK.",
    },
    async (uri, _variables, context) => {
      const binding = await lookup(uri.href);
      const token = context.mcpReq._meta?.["io.github.shenyankm.gitbeacon/sessionToken"];
      if (!binding || (modern && (!isId(token) || hash(token) !== binding.session.session)))
        throw new ResourceNotFoundError(uri.href);
      const readSignal = AbortSignal.any([signal, context.mcpReq.signal]);
      const snapshot = await eventsIn(binding.repo, undefined, readSignal);
      const events = await notices(binding.repo, binding.key, readSignal, snapshot);
      const previewOnly = Buffer.byteLength(JSON.stringify(events)) > MCP_INLINE_BYTES - 256;
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify({
              sessionKey: binding.key,
              events: previewOnly ? events.map(({ id, kind }) => ({ id, kind })) : events,
              previewOnly,
              acceptanceRequired: true,
            }),
          },
        ],
      };
    },
  );
  const requireBinding = (uri: string) => {
    if (![...bindings.keys()].some((key) => uri === `gitbeacon://inbox/${key}`))
      throw new Error("Inbox is not bound to this connection.");
  };
  if (!modern)
    server.server.setRequestHandler("resources/subscribe", async (request) => {
      requireBinding(request.params.uri);
      subscriptions.add(request.params.uri);
      lastUpdate.delete(request.params.uri);
      return {};
    });
  if (!modern)
    server.server.setRequestHandler("resources/unsubscribe", async (request) => {
      requireBinding(request.params.uri);
      subscriptions.delete(request.params.uri);
      return {};
    });
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  async function pump() {
    for (const repo of locations.values()) {
      signal.throwIfAborted();
      const keys = [...bindings.values()]
        .filter((binding) => binding.repo.id === repo.id)
        .map((binding) => binding.key);
      const directory = join(repo.directory, "connections");
      await checkStateDirectory(directory, true);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeJson(
        join(directory, `${connection}.json`),
        { connection, pid: process.pid, expiresAt: Date.now() + 10_000, keys } satisfies Presence,
        () => signal.throwIfAborted(),
      );
    }
    const watched = modern ? new Set([...streams.values()].flatMap((set) => [...set])) : subscriptions;
    for (const uri of lastUpdate.keys()) if (!watched.has(uri)) lastUpdate.delete(uri);
    // Share only routing data for one pass. Grants and receipts are per inbox.
    const scans = new Map<string, Promise<Routing[]>>();
    const snapshots = new Map<string, Promise<object>>();
    async function fingerprint(uri: string) {
      if (uri === healthUri) return hash(await health());
      const binding = await lookup(uri);
      if (!binding) return;
      const { repo, key, kind, session } = binding;
      const routing = () => {
        let scan = scans.get(repo.directory);
        if (!scan) {
          scan = eventsIn(repo, undefined, signal).then((events) =>
            events.map(({ id, recipients, sender, createdAt, kind }) => ({ id, recipients, sender, createdAt, kind })),
          );
          scans.set(repo.directory, scan);
        }
        return scan;
      };
      if (kind !== "inbox") {
        const shared = kind === "branches" || kind === "worktrees" || kind === "sessions";
        const index = shared ? `${repo.directory}:${kind}` : uri;
        let snapshot = snapshots.get(index);
        if (!snapshot) {
          snapshot = viewData(kind, repo, session, signal, routing);
          snapshots.set(index, snapshot);
        }
        const data = await snapshot;
        // An unchanged finding does not need a notification on every monitor pass.
        if ("checkedAt" in data && "metrics" in data) {
          const { checkedAt: _at, metrics: _metrics, ...findings } = data;
          return hash(findings);
        }
        return hash(data);
      }
      const unread = await notices(repo, key, signal, await routing());
      const digest = unread.map((event) => event.id).join(",");
      if (unread.length && digest !== lastUpdate.get(uri))
        lastNoticeDelayMs = Math.max(0, Date.now() - Date.parse(unread.at(-1)!.createdAt));
      return digest;
    }
    for (const uri of watched) {
      try {
        const digest = await fingerprint(uri);
        if (digest === undefined) continue;
        if ((lastUpdate.get(uri) ?? "") === digest) continue;
        signal.throwIfAborted();
        if (!modern && !subscriptions.has(uri)) continue;
        await server.server.sendResourceUpdated({ uri });
        lastUpdate.set(uri, digest);
      } catch (error) {
        signal.throwIfAborted();
        diagnostic(error);
      }
    }
  }
  function schedule() {
    if (timer || running || signal.aborted || (!locations.size && !streams.size)) return;
    timer = setTimeout(() => {
      timer = undefined;
      running = pump()
        .catch((error) => {
          if (!signal.aborted) diagnostic(error);
        })
        .finally(() => {
          running = undefined;
          schedule();
        });
    }, 1000);
    timer.unref();
  }
  return {
    async listen(id: RequestId, requested: string[]) {
      const stream = new Set<string>();
      streams.set(id, stream);
      const accepted = [];
      for (const uri of new Set(requested.slice(0, 64))) {
        if (signal.aborted || streams.get(id) !== stream) return;
        try {
          if (uri === healthUri || (await resolveResource(uri))) accepted.push(uri);
        } catch (error) {
          diagnostic(error);
        }
      }
      if (signal.aborted || streams.get(id) !== stream) return;
      for (const uri of accepted) stream.add(uri);
      if (stream.size) schedule();
      else streams.delete(id);
      return accepted;
    },
    accepts(id: RequestId, uri: string) {
      return streams.get(id)?.has(uri);
    },
    cancel(id: RequestId) {
      streams.delete(id);
    },
    async bind(repo: Repository, key: string) {
      const existed = bindings.has(key);
      bindings.set(key, { repo, key });
      locations.set(repo.id, repo);
      schedule();
      if (!modern && !existed) await server.server.sendResourceListChanged();
    },
    async unbind(key: string) {
      const existed = bindings.delete(key);
      subscriptions.delete(`gitbeacon://inbox/${key}`);
      if (!modern && existed) await server.server.sendResourceListChanged();
    },
    async close() {
      clearTimeout(timer);
      await running;
      for (const repo of locations.values()) {
        const path = join(repo.directory, "connections", `${connection}.json`);
        const record = (await readJson(path, true)) as Presence | undefined;
        if (record?.connection === connection) await rm(path);
      }
    },
  };
}
