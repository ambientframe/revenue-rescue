import { NextResponse } from "next/server";
import { z } from "zod";
import { classifierFromEnv } from "@/lib/domain/classifier";
import { applyEvent, ingestLead, makeEvent } from "@/lib/domain/engine";
import { applyHumanAction, advanceClock, ingestWithClassifier, snapshot } from "@/lib/domain/runtime";
import { persistEngine, readSnapshot, saveStore, defaultNow } from "@/lib/domain/store";
import { leads } from "@/lib/fixtures";
import type { HumanAction, InboundLead } from "@/lib/domain/types";

export const dynamic = "force-dynamic";

const humanActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("reclassify"), category: z.enum(["emergency", "quote", "service", "spam", "uncertain"]), note: z.string() }),
  z.object({ type: z.literal("approve_route"), queue: z.enum(["after_hours_dispatcher", "on_call_tech", "sales", "service_coordinator", "owner_review"]), note: z.string() }),
  z.object({ type: z.literal("retry_downstream"), note: z.string() }),
  z.object({ type: z.literal("escalate"), note: z.string() }),
  z.object({ type: z.literal("resolve"), note: z.string() }),
  z.object({ type: z.literal("discard"), note: z.string() }),
]);

const commandSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("reset") }),
  z.object({ op: z.literal("seed") }),
  z.object({ op: z.literal("ingest"), inboundId: z.string() }),
  z.object({ op: z.literal("duplicate"), inboundId: z.string() }),
  z.object({ op: z.literal("outOfOrder"), inboundId: z.string() }),
  z.object({ op: z.literal("advanceMinutes"), minutes: z.number().int().positive() }),
  z.object({ op: z.literal("toggleDownstream") }),
  z.object({ op: z.literal("human"), inboundId: z.string(), action: humanActionSchema }),
  z.object({ op: z.literal("invalidModel") }),
  z.object({
    op: z.literal("custom"),
    lead: z.object({
      inboundId: z.string(),
      receivedAt: z.string(),
      channel: z.enum(["web_form", "voicemail", "sms"]),
      name: z.string(),
      phone: z.string().optional(),
      email: z.string().optional(),
      address: z.string().optional(),
      message: z.string(),
      afterHours: z.boolean(),
      commercialAccount: z.boolean(),
    }),
  }),
]);

export async function POST(req: Request) {
  const body = commandSchema.parse(await req.json());
  if (body.op === "reset") {
    saveStore({ now: defaultNow(), events: [], providerMode: "fixture", downstreamOk: true });
    const { snapshot } = readSnapshot();
    return NextResponse.json(snapshot);
  }

  const current = readSnapshot();
  const { engine, store } = current;
  const classifier = classifierFromEnv();

  if (body.op === "seed") {
    for (const lead of [leads.maria, leads.quote, leads.missing, leads.uncertain, leads.spam, leads.conflict]) {
      if (engine.records.has(lead.inboundId)) continue;
      await ingestWithClassifier(engine, lead, classifier, store.downstreamOk);
    }
    persistEngine(engine, store);
    return NextResponse.json(snapshot(engine, store.providerMode));
  }

  if (body.op === "ingest") {
    const lead = leads[body.inboundId as keyof typeof leads] ?? Object.values(leads).find((l) => l.inboundId === body.inboundId);
    if (!lead) return NextResponse.json({ error: "unknown_lead" }, { status: 404 });
    await ingestWithClassifier(engine, lead, classifier, store.downstreamOk);
    persistEngine(engine, store);
    return NextResponse.json(snapshot(engine, store.providerMode));
  }

  if (body.op === "custom") {
    await ingestWithClassifier(engine, body.lead as InboundLead, classifier, store.downstreamOk);
    persistEngine(engine, store);
    return NextResponse.json(snapshot(engine, store.providerMode));
  }

  if (body.op === "duplicate") {
    const lead = Object.values(leads).find((l) => l.inboundId === body.inboundId);
    if (!lead) return NextResponse.json({ error: "unknown_lead" }, { status: 404 });
    const before = engine.effects.filter((e) => e.kind === "acknowledge" && e.key === `ack:${lead.inboundId}`).length;
    await ingestWithClassifier(engine, lead, classifier, store.downstreamOk);
    persistEngine(engine, store);
    const snap = snapshot(engine, store.providerMode);
    return NextResponse.json({ ...snap, duplicateAckCount: before });
  }

  if (body.op === "outOfOrder") {
    const lead = leads.service;
    const cls = { category: "service", confidence: 0.88, rationale: "tune-up", evidenceSpans: ["tune-up"] };
    applyEvent(engine, makeEvent("ClassificationAccepted", lead.inboundId, lead.receivedAt, { classification: cls }, "model", `ooo-cacc:${lead.inboundId}`));
    ingestLead(engine, lead, cls, "model", true);
    persistEngine(engine, store);
    return NextResponse.json(snapshot(engine, store.providerMode));
  }

  if (body.op === "advanceMinutes") {
    const next = new Date(new Date(engine.now).getTime() + body.minutes * 60_000).toISOString();
    advanceClock(engine, next, "clock");
    persistEngine(engine, store);
    return NextResponse.json(snapshot(engine, store.providerMode));
  }

  if (body.op === "toggleDownstream") {
    store.downstreamOk = !store.downstreamOk;
    saveStore(store);
    return NextResponse.json({ ...snapshot(engine, store.providerMode), downstreamOk: store.downstreamOk });
  }

  if (body.op === "human") {
    applyHumanAction(engine, body.inboundId, body.action as HumanAction, engine.now);
    persistEngine(engine, store);
    return NextResponse.json(snapshot(engine, store.providerMode));
  }

  if (body.op === "invalidModel") {
    const lead = {
      ...leads.maria,
      inboundId: "inb_invalid_model",
      message: "Furnace is out, house is 52 degrees",
    };
    ingestLead(engine, lead, { category: "vip", confidence: 1.2, extraField: true }, "model", true);
    persistEngine(engine, store);
    return NextResponse.json(snapshot(engine, store.providerMode));
  }

  return NextResponse.json({ error: "unhandled" }, { status: 400 });
}
