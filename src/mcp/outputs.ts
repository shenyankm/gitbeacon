import { z } from "zod";
import { trackingSchema } from "../core/coordination.ts";
import { intentFiles, intentText } from "../core/intents.ts";
import { views } from "../core/views.ts";

const id = z.string().regex(/^[a-f0-9]{64}$/);
const count = z.number().int().nonnegative();
const session = z.strictObject({
  key: id,
  adapter: z.string(),
  session: z.string(),
  root: z.string(),
  ref: z.string(),
  createdAt: z.string(),
  lastSeen: z.string(),
  baseline: z.string().optional(),
  closedAt: z.string().optional(),
  posixPaths: z.boolean().optional(),
});
const event = z.looseObject({
  id,
  kind: z.enum(["message", "upstream"]),
  createdAt: z.string(),
  recipients: z.array(id),
  sender: z.looseObject({ adapter: z.string(), session: z.string(), root: z.string() }),
});
const coordination = z.strictObject({
  tracking: trackingSchema.nullable(),
  report: z
    .looseObject({
      source: z.string(),
      checkedAt: z.string(),
      repositories: z.array(z.object({ id, root: z.string() })),
      revisions: z.array(z.looseObject({ id: z.string() })),
      errors: z.array(z.string()),
      sessions: z.array(
        z.object({
          key: id,
          issues: z.array(z.looseObject({ level: z.enum(["overlap", "conflict", "unknown"]) })),
          errors: z.array(z.string()),
        }),
      ),
    })
    .nullable(),
  lastScanError: z.object({ at: z.string(), message: z.string() }).optional(),
});

const intent = z.strictObject({
  files: z.array(z.string()),
  expiresAt: count.nullable(),
  overlaps: z.array(
    z.strictObject({ sessionKey: id, files: intentFiles, intent: intentText.optional(), expiresAt: count }),
  ),
});
export const outputs = {
  declare_intent: intent,
  release_intent: intent,
  check_overlap: intent,
  repository_status: z.strictObject({
    initialized: z.boolean(),
    capturedAt: z.string(),
    repository: z.object({ name: z.string(), root: z.string(), common: z.string(), id: id.nullable() }),
    worktrees: z.array(z.looseObject({ path: z.string() })),
    status: z.looseObject({}),
    daemon: z.object({ running: z.boolean(), heartbeatAt: z.string().nullable() }),
    sessions: z.array(session),
    retainedEvents: count,
    eventsIncluded: z.boolean(),
    events: z.array(event),
  }),
  branch_status: z.strictObject({
    type: z.literal("worktree.branch-status"),
    worktree: z.object({ branch: z.string().nullable(), commit: z.string().nullable(), dirty: z.boolean() }),
    local: z.object({
      ref: z.string(),
      commit: z.string().nullable(),
      tracking: z.looseObject({ ref: z.string() }).nullable(),
    }),
    github: z.looseObject({}).optional(),
  }),
  list_sessions: z.strictObject({ sessions: z.array(session.extend({ online: z.boolean() })) }),
  join_session: z.strictObject({
    sessionToken: id,
    session,
    inboxUri: z.string().regex(/^gitbeacon:\/\/inbox\//),
    resourceUris: z.record(z.enum(views), z.string()).optional(),
  }),
  leave_session: z.strictObject({ left: z.boolean() }),
  send_message: z.strictObject({ eventId: id, recipients: count }),
  receive_messages: z.strictObject({
    notifications: z.array(z.looseObject({ kind: z.enum(["message", "upstream"]), event })),
    deliveryId: id.nullable(),
    detailsRequired: z.literal(true).optional(),
    details: z.object({ totalBytes: count, notificationCount: count }).optional(),
  }),
  read_message_details: z.strictObject({
    deliveryId: id,
    offset: count,
    nextOffset: count,
    totalBytes: count,
    text: z.string(),
    complete: z.boolean(),
  }),
  acknowledge_messages: z.strictObject({ acknowledged: z.array(id), alreadyAcknowledged: z.boolean() }),
  sync_branch: z.strictObject({
    state: z.enum(["updated", "up-to-date", "ahead", "blocked", "error"]),
    remote: z.string().optional(),
    reason: z.string().optional(),
  }),
  collect_garbage: z.strictObject({
    dryRun: z.boolean(),
    retentionDays: z.number(),
    eligible: z.array(id),
    removed: z.array(id),
    kept: z.array(z.object({ id, reason: z.string() })),
  }),
  recover_repository: z.strictObject({ archived: z.string() }),
  choose_fresh_repository: z.strictObject({ id, prior: z.array(id) }),
  track_repository: z.strictObject({ tracking: trackingSchema }),
  scan_repository: coordination,
  coordination_status: coordination,
  monitor_status: z.strictObject({
    running: z.boolean(),
    state: z.strictObject({ pid: count, heartbeatAt: z.string(), intervalMs: z.number() }).optional(),
  }),
};
