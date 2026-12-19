import { mkdir, readdir, rm, lstat } from "node:fs/promises";
import { join } from "node:path";
import {
  ProtocolError,
  MissingRequiredClientCapabilityError,
  type ServerExtension,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { newSessionToken } from "../core/mcp-mailbox.ts";
import { checkStateDirectory, hash, isId, readJson, stateDirectory, withLock, writeJson } from "../core/store.ts";

const taskExtensionId = "io.modelcontextprotocol/tasks";
const ttlMs = 3600_000;
const capability = z.object({
  "io.modelcontextprotocol/clientCapabilities": z.object({ extensions: z.object({ [taskExtensionId]: z.object({}) }) }),
});
export const supportsTasks = (meta: unknown) => capability.safeParse(meta).success;
export const missingTasks = () =>
  new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [taskExtensionId]: {} } } });
const record = z.object({
  pid: z.number().int().positive(),
  createdAt: z.iso.datetime(),
  lastUpdatedAt: z.iso.datetime(),
  status: z.enum(["working", "completed", "failed", "cancelled"]),
  result: z.record(z.string(), z.unknown()).optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
});
const failure = {
  status: "failed" as const,
  error: { code: -32603, message: "Scan worker stopped or could not store its result." },
};
const invalid = () => new ProtocolError(-32602, "Missing or expired task.");

// Only the digest names the file. Possession of the random task ID authorizes retrieval.
async function load(path: string) {
  const value = await readJson(path, true);
  if (value === undefined) throw invalid();
  const task = record.parse(value);
  if (Date.now() >= Date.parse(task.createdAt) + ttlMs) throw invalid();
  if (task.status === "working") {
    try {
      process.kill(task.pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return { ...task, ...failure };
    }
  }
  return task;
}

async function prepare(directory: string, cleanup: boolean) {
  await checkStateDirectory(directory, true);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await checkStateDirectory(directory);
  if (!cleanup) return;
  for (const file of await readdir(directory)) {
    if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
    const path = join(directory, file);
    const stat = await lstat(path).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (stat?.isFile() && Date.now() - stat.mtimeMs > ttlMs) await rm(path, { force: true });
  }
}

export function scanTasks(diagnostic: (error: unknown) => void, available: () => boolean) {
  const jobs = new Set<Promise<void>>();
  const controllers = new Map<string, AbortController>();
  let lastCleanup = -Infinity;
  const extension: ServerExtension = {
    id: taskExtensionId,
    setup(ctx) {
      for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
        ctx.setRequestHandler(method, { params: z.looseObject({}) }, async (params, context) => {
          if (!supportsTasks(context.mcpReq.envelope)) throw missingTasks();
          const { taskId } = params;
          if (!isId(taskId)) throw invalid();
          const directory = join(stateDirectory(), "tasks");
          await checkStateDirectory(directory, true);
          const path = join(directory, `${hash(taskId)}.json`);
          if (method === "tasks/cancel") {
            await load(path);
            await withLock(
              path + ".lock",
              async () => {
                const task = await load(path);
                if (task.status === "working") {
                  await writeJson(path, { ...task, status: "cancelled", lastUpdatedAt: new Date().toISOString() });
                  controllers.get(path)?.abort();
                }
              },
              { waitMs: 5000, recoverDeadOwner: true, signal: context.mcpReq.signal },
            );
            return { resultType: "complete" };
          }
          const { pid: _pid, ...task } = await load(path);
          if (method === "tasks/update") {
            if (
              !z.record(z.string(), z.object({})).safeParse(params.inputResponses ?? context.mcpReq.inputResponses)
                .success
            )
              throw new ProtocolError(-32602, "Expected inputResponses.");
            return { resultType: "complete" };
          }
          return { resultType: "complete", taskId, ttlMs, pollIntervalMs: 500, ...task };
        });
      }
      ctx.use("tools/call", async (request, context, next) => {
        if (request.params?.name !== "scan_repository" || !supportsTasks(context.mcpReq.envelope))
          return next(request, context);
        if (!available()) return next(request, context);
        if (controllers.size >= 8) throw new ProtocolError(-32603, "Too many active scan tasks.");
        const taskId = newSessionToken();
        const directory = join(stateDirectory(), "tasks");
        const path = join(directory, `${hash(taskId)}.json`);
        const controller = new AbortController();
        controllers.set(path, controller);
        const createdAt = new Date().toISOString();
        const seed = { status: "working", createdAt, lastUpdatedAt: createdAt };
        try {
          const cleanup = performance.now() - lastCleanup > 60_000;
          if (cleanup) lastCleanup = performance.now();
          await prepare(directory, cleanup);
          await writeJson(path, { ...seed, pid: process.pid }, () => context.mcpReq.signal.throwIfAborted());
        } catch (error) {
          controllers.delete(path);
          throw error;
        }
        const run = async () => {
          const timer = setInterval(() => {
            void load(path)
              .then((task) => {
                if (task.status === "cancelled") controller.abort();
              })
              .catch(() => controller.abort());
          }, 500);
          let terminal: object;
          try {
            const result = await next(request, {
              ...context,
              mcpReq: { ...context.mcpReq, signal: controller.signal, notify: async () => {} },
            });
            terminal = { status: "completed", result: { ...result, resultType: "complete" } };
          } catch (error) {
            terminal = controller.signal.aborted
              ? { status: "cancelled" }
              : error instanceof ProtocolError
                ? { status: "failed", error: { code: error.code, message: error.message } }
                : failure;
          } finally {
            clearInterval(timer);
          }
          await withLock(
            path + ".lock",
            async () => {
              const task = await load(path);
              if (task.status !== "working") return;
              const updated = { ...task, lastUpdatedAt: new Date().toISOString() };
              await writeJson(path, { ...updated, ...terminal }).catch(async (error) => {
                await writeJson(path, { ...updated, ...failure });
                diagnostic(error);
              });
            },
            { waitMs: 5000, recoverDeadOwner: true },
          );
        };
        const job = run()
          .catch(diagnostic)
          .finally(() => {
            controllers.delete(path);
            jobs.delete(job);
          });
        jobs.add(job);
        return { resultType: "task", taskId, ...seed, ttlMs, pollIntervalMs: 500 };
      });
    },
  };
  return { extension, drain: () => Promise.allSettled([...jobs]) };
}
