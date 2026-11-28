import { object, nullable, enumeration, text, id, date } from "./schema.js";
import { Type, type Static } from "@sinclair/typebox";

const reviewCount = Type.Integer({ minimum: 0, maximum: 4096 });
const checkStates = ["on_time", "late", "missed", "superseded", "pending", "unknown"] as const;
const scheduledEvent = object({
  label: Type.String({ minLength: 1, maxLength: 60 }),
  scheduledAt: date,
  earlyPriceAt: nullable(date),
  observedAt: nullable(date),
  state: enumeration(checkStates),
  evidence: Type.String({ minLength: 1, maxLength: 200 }),
});
const scheduleReviewSchema = object({
  since: date,
  truncated: Type.Boolean(),
  counts: object({
    on_time: reviewCount,
    late: reviewCount,
    missed: reviewCount,
    superseded: reviewCount,
    pending: reviewCount,
    unknown: reviewCount,
  }),
  events: Type.Array(scheduledEvent, { maxItems: 7 }),
});
export type ScheduleReview = Static<typeof scheduleReviewSchema>;

export const serviceSnapshotSchema = object({
  observedAt: date,
  processState: enumeration(["running", "stopped", "unknown"] as const),
  activityState: enumeration(["working", "waiting", "degraded", "unknown"] as const),
  lastSuccessAt: nullable(date),
  nextExpectedAt: nullable(date),
  errorCount: Type.Integer({ minimum: 0, maximum: 2147483647 }),
  summary: Type.String({ maxLength: 500 }),
  // Optional bounded evidence from an operator-configured read-only adapter.
  details: Type.Optional(Type.String({ maxLength: 6000 })),
  scheduleReview: Type.Optional(scheduleReviewSchema),
  detailsTruncated: Type.Optional(Type.Boolean()),
});
export type ServiceSnapshot = Static<typeof serviceSnapshotSchema>;
export const serviceObservationSchema = object({
  id,
  receivedAt: date,
  success: Type.Boolean(),
  errorCode: nullable(text),
  snapshot: nullable(serviceSnapshotSchema),
});
export type ServiceObservation = Static<typeof serviceObservationSchema>;
export const serviceStates = [
  "healthy",
  "waiting",
  "degraded",
  "stopped",
  "stale",
  "unavailable",
  "unknown",
] as const;
export type ServiceState = (typeof serviceStates)[number];
export const planningServiceSchema = object({
  key: text,
  name: text,
  onDemand: Type.Optional(Type.Boolean()),
  configurationVersion: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
  enabled: Type.Boolean(),
  state: enumeration(serviceStates),
  reason: text,
  latest: nullable(serviceObservationSchema),
  lastSuccessful: nullable(serviceObservationSchema),
});
export type PlanningService = Static<typeof planningServiceSchema>;
export const serviceSchema = object({
  key: text,
  name: text,
  onDemand: Type.Optional(Type.Boolean()),
  configurationVersion: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
  projectId: id,
  enabled: Type.Boolean(),
  intervalMs: Type.Integer(),
  staleAfterMs: Type.Integer(),
  allowWaiting: Type.Boolean(),
  activityTimeoutMs: nullable(Type.Integer()),
  state: enumeration(serviceStates),
  reason: text,
  nextCheckAt: nullable(date),
  latest: nullable(serviceObservationSchema),
  lastSuccessful: nullable(serviceObservationSchema),
});
export type Service = Static<typeof serviceSchema>;
export const servicesSchema = object({
  services: Type.Array(serviceSchema),
  checkedAt: date,
});
