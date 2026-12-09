import { events, notifications, type DbOrTx } from "@hq/database";
import type { HqContext } from "./context";

export interface EmitInput {
  organizationId: string;
  type: string;
  summary: string;
  subjectType?: string | null;
  subjectId?: string | null;
  actorType?: "user" | "agent" | "system";
  actorId?: string | null;
  payload?: Record<string, unknown>;
}

/** Persist a domain event and fan it out to realtime subscribers. */
export async function emitEvent(ctx: Pick<HqContext, "publish">, db: DbOrTx, e: EmitInput): Promise<void> {
  await db.insert(events).values({
    organizationId: e.organizationId,
    type: e.type,
    summary: e.summary,
    subjectType: e.subjectType ?? null,
    subjectId: e.subjectId ?? null,
    actorType: e.actorType ?? "system",
    actorId: e.actorId ?? null,
    payload: e.payload ?? {},
  });
  await ctx
    .publish(e.organizationId, {
      type: e.type,
      summary: e.summary,
      subjectType: e.subjectType,
      subjectId: e.subjectId,
      payload: e.payload,
      at: new Date().toISOString(),
    })
    .catch(() => {
      /* realtime is best-effort; the event row is the source of truth */
    });
}

export async function notify(
  ctx: Pick<HqContext, "publish">,
  db: DbOrTx,
  n: { organizationId: string; kind: string; title: string; body?: string; link?: string; severity?: "info" | "low" | "medium" | "high" | "critical"; userId?: string | null },
): Promise<void> {
  await db.insert(notifications).values({
    organizationId: n.organizationId,
    userId: n.userId ?? null,
    kind: n.kind,
    title: n.title,
    body: n.body ?? null,
    link: n.link ?? null,
    severity: n.severity ?? "info",
  });
  await ctx.publish(n.organizationId, { type: "notification", summary: n.title, payload: { link: n.link, severity: n.severity }, at: new Date().toISOString() }).catch(() => {});
}
