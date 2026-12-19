#!/usr/bin/env node
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { isSpecType, SUBSCRIPTION_ID_META_KEY, type RequestId } from "@modelcontextprotocol/server";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { createGitbeaconServer } from "./server.ts";
import { missingTasks, supportsTasks } from "./tasks.ts";
import { diagnosticMessage } from "../core/diagnostics.ts";

let blocked = false;
process.stderr.on("error", () => {
  blocked = true;
});
function diagnostic(error: unknown) {
  if (blocked) return;
  const message = diagnosticMessage(error);
  try {
    if (!process.stderr.write(`gitbeacon: ${message}\n`)) {
      blocked = true;
      process.stderr.once("drain", () => {
        blocked = false;
      });
    }
  } catch {
    blocked = true;
  }
}

try {
  const { values } = parseArgs({
    options: {
      cwd: { type: "string" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  if (values.help) {
    process.stdout.write(
      "gitbeacon MCP server\n\nUsage: node /path/to/gitbeacon/dist/mcp/main.js [--cwd PATH]\n\nServes MCP over stdin/stdout. Configure this command in your MCP host.\n--cwd PATH sets the default worktree; tools can explicitly select another path.\nGITBEACON_STATE_DIR selects the shared local state directory.\n",
    );
  } else if (values.version) {
    const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
    process.stdout.write(`${pkg.version}\n`);
  } else {
    if (values.cwd === "") throw new TypeError("--cwd must not be empty.");
    const abort = new AbortController();
    let runtime: ReturnType<typeof createGitbeaconServer> | undefined;
    let shutdown: Promise<void> | undefined;
    const wire = new StdioServerTransport();
    const transport = serveStdio(
      ({ era }) => {
        runtime = createGitbeaconServer({
          cwd: values.cwd,
          signal: abort.signal,
          onDiagnostic: diagnostic,
          modern: era === "modern",
        });
        return runtime.server;
      },
      {
        transport: wire,
        onerror: diagnostic,
      },
    );
    // serveStdio owns listen routing. Narrow its capability-level ACK and enforce that exact subset on every update.
    const pending = new Set<RequestId>();
    const receive = wire.onmessage!;
    wire.onmessage = (message) => {
      if ("method" in message && message.method === "subscriptions/listen" && "id" in message) {
        const filter = message.params?.notifications;
        if (filter && typeof filter === "object" && "taskIds" in filter && !supportsTasks(message.params?._meta)) {
          const { code, message: description, data } = missingTasks();
          void wire
            .send({ jsonrpc: "2.0", id: message.id, error: { code, message: description, data } })
            .catch(diagnostic);
          return;
        }
        pending.add(message.id);
      }
      if (
        "method" in message &&
        message.method === "notifications/cancelled" &&
        isSpecType.CancelledNotification(message) &&
        message.params.requestId !== undefined
      ) {
        pending.delete(message.params.requestId);
        runtime?.delivery.cancel(message.params.requestId);
      }
      receive(message);
    };
    const send = wire.send.bind(wire);
    wire.send = async (message) => {
      if ("id" in message && message.id != null) pending.delete(message.id);
      if (!("method" in message)) return send(message);
      if (isSpecType.SubscriptionsAcknowledgedNotification(message)) {
        const id = message.params._meta?.[SUBSCRIPTION_ID_META_KEY];
        if (!runtime || (typeof id !== "number" && typeof id !== "string") || !pending.delete(id)) return;
        const filter = message.params.notifications;
        if (filter.resourceSubscriptions) {
          const accepted = await runtime.delivery.listen(id, filter.resourceSubscriptions);
          if (!accepted) return;
          if (accepted.length) filter.resourceSubscriptions = accepted;
          else delete filter.resourceSubscriptions;
        }
      }
      if (isSpecType.ResourceUpdatedNotification(message)) {
        const id = message.params._meta?.[SUBSCRIPTION_ID_META_KEY];
        if ((typeof id === "number" || typeof id === "string") && !runtime?.delivery.accepts(id, message.params.uri))
          return;
      }
      await send(message);
    };
    const stop = (code?: number) => {
      if (code !== undefined) {
        process.exitCode = code;
        abort.abort();
      }
      shutdown ??= (async () => {
        if (code === undefined) await runtime?.drainTasks();
        abort.abort();
        await runtime?.close();
        await transport.close();
        process.stdin.destroy();
        process.stdout.destroy();
      })().catch((error) => {
        diagnostic(error);
        process.exitCode = 1;
      });
    };
    const onclose = wire.onclose;
    wire.onclose = () => {
      onclose?.();
      stop();
    };
    process.stdin.once("error", () => stop(1));
    process.stdin.once("end", () => stop());
    process.stdin.once("close", () => stop());
    process.stdout.once("error", () => stop(1));
    process.once("SIGINT", () => stop(130));
    process.once("SIGTERM", () => stop(143));
  }
} catch (error) {
  diagnostic(error);
  process.exitCode = 1;
}
