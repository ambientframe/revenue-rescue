import { describe, expect, it } from "vitest";
import { classifyMessage, parseClassification, authoritativeCategory } from "@/lib/domain/classifier";
import { applyEvent, createEngine, ingestLead, replay, makeEvent, validateLead } from "@/lib/domain/engine";
import { ackIsPolicySafe, policySafeAck } from "@/lib/domain/policy";
import { leads } from "@/lib/fixtures";
import type { Classification } from "@/lib/domain/types";

const now = "2026-01-15T03:40:00.000Z";

describe("canonical HVAC emergency", () => {
  it("runs inbound → validate → classify → ack → route → SLA", () => {
    const engine = createEngine(now);
    const rec = ingestLead(engine, leads.maria, classifyMessage(leads.maria.message), "model", true);
    expect(rec.state).toBe("routed");
    expect(rec.category).toBe("emergency");
    expect(rec.queue).toBe("after_hours_dispatcher");
    expect(rec.acknowledgmentsSent).toBe(1);
    expect(rec.classificationSource).toBe("model");
    expect(rec.timeline.some((t) => t.source === "deterministic")).toBe(true);
    expect(rec.timeline.some((t) => t.source === "model")).toBe(true);
    expect(engine.effects.filter((e) => e.kind === "acknowledge")).toHaveLength(1);
  });

  it("duplicate inbound does not send a second acknowledgment", () => {
    const engine = createEngine(now);
    ingestLead(engine, leads.maria, classifyMessage(leads.maria.message), "model", true);
    ingestLead(engine, leads.maria, classifyMessage(leads.maria.message), "model", true);
    const rec = engine.records.get(leads.maria.inboundId)!;
    expect(rec.acknowledgmentsSent).toBe(1);
    expect(engine.effects.filter((e) => e.kind === "acknowledge")).toHaveLength(1);
  });

  it("out-of-order classification is parked until receive", () => {
    const engine = createEngine(now);
    const cls = classifyMessage(leads.service.message);
    const parked = applyEvent(
      engine,
      makeEvent("ClassificationAccepted", leads.service.inboundId, leads.service.receivedAt, { classification: cls }, "model", "ooo"),
    );
    expect(parked.ignored).toBe("parked");
    ingestLead(engine, leads.service, cls, "model", true);
    const rec = engine.records.get(leads.service.inboundId)!;
    expect(rec.state).toBe("routed");
    expect(rec.category).toBe("service");
  });

  it("missing contact fails safe to invalid and waits for a human", () => {
    const engine = createEngine(now);
    const rec = ingestLead(engine, leads.missing, classifyMessage(leads.missing.message), "model", true);
    expect(rec.state).toBe("invalid");
    expect(rec.waitingAuthority).toBe("human");
    expect(rec.acknowledgmentsSent).toBe(0);
  });

  it("uncertain classification never auto-acks", () => {
    const engine = createEngine(now);
    const rec = ingestLead(engine, leads.uncertain, classifyMessage(leads.uncertain.message), "model", true);
    expect(rec.state).toBe("waiting_human");
    expect(rec.category).toBe("uncertain");
    expect(rec.acknowledgmentsSent).toBe(0);
  });

  it("spam is held for human discard, never auto-discarded", () => {
    const engine = createEngine(now);
    const rec = ingestLead(engine, leads.spam, classifyMessage(leads.spam.message), "model", true);
    expect(rec.state).toBe("waiting_human");
    expect(rec.category).toBe("spam");
    applyEvent(
      engine,
      makeEvent("LeadDiscarded", rec.inboundId, now, { note: "bot" }, "model", "bad-discard"),
    );
    expect(engine.records.get(rec.inboundId)!.state).toBe("waiting_human");
    applyEvent(
      engine,
      makeEvent("LeadDiscarded", rec.inboundId, now, { note: "owner confirmed spam" }, "human", "ok-discard"),
    );
    expect(engine.records.get(rec.inboundId)!.state).toBe("discarded");
  });

  it("schema-invalid model output never becomes category", () => {
    const engine = createEngine(now);
    const rec = ingestLead(engine, { ...leads.maria, inboundId: "bad-schema" }, { vip: true, confidence: 4 }, "model", true);
    expect(rec.category).toBeUndefined();
    expect(rec.state).toBe("waiting_human");
    expect(rec.waitingReason).toMatch(/schema/);
  });

  it("downstream failure after retry waits for a human", () => {
    const engine = createEngine(now);
    const rec = ingestLead(engine, leads.quote, classifyMessage(leads.quote.message), "model", false);
    expect(rec.state).toBe("waiting_human");
    expect(rec.downstreamFailures).toBe(2);
    expect(rec.acknowledgmentsSent).toBe(0);
  });

  it("SLA clock breach escalates without a second owner ping on replay", () => {
    const engine = createEngine(now);
    ingestLead(engine, leads.maria, classifyMessage(leads.maria.message), "model", true);
    applyEvent(engine, makeEvent("ClockAdvanced", "clock", "2026-01-15T04:10:00.000Z", { now: "2026-01-15T04:10:00.000Z" }, "deterministic", "tick1"));
    const rec = engine.records.get(leads.maria.inboundId)!;
    expect(rec.state).toBe("escalated");
    expect(rec.slaBreached).toBe(true);
    const first = engine.effects.filter((e) => e.kind === "escalate_owner").length;
    const again = replay(engine.log, engine.now);
    expect(again.records.get(leads.maria.inboundId)!.state).toBe("escalated");
    expect(again.effects.filter((e) => e.kind === "escalate_owner")).toHaveLength(first);
  });

  it("replay of the event log reproduces state", () => {
    const engine = createEngine(now);
    ingestLead(engine, leads.maria, classifyMessage(leads.maria.message), "model", true);
    const copy = replay(engine.log, engine.now);
    expect(copy.records.get(leads.maria.inboundId)?.state).toBe(engine.records.get(leads.maria.inboundId)?.state);
    expect(copy.records.get(leads.maria.inboundId)?.acknowledgmentsSent).toBe(1);
  });
});

describe("policy and schema", () => {
  it("acks contain no arrival promise or price", () => {
    for (const cat of ["emergency", "quote", "service"] as const) {
      const ack = policySafeAck(cat);
      expect(ack.ok).toBe(true);
      if (ack.ok) expect(ackIsPolicySafe(ack.body)).toBe(true);
    }
  });

  it("strict schema rejects extra fields", () => {
    expect(parseClassification({ category: "emergency", confidence: 0.9, rationale: "x", evidenceSpans: [], extra: 1 }).ok).toBe(false);
  });

  it("low confidence becomes uncertain", () => {
    const c: Classification = { category: "emergency", confidence: 0.4, rationale: "thin", evidenceSpans: ["heat"] };
    expect(authoritativeCategory(c)).toBe("uncertain");
  });

  it("validateLead fails without contact", () => {
    expect(validateLead(leads.missing).ok).toBe(false);
  });
});
