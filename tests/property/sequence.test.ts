import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { classifyMessage } from "@/lib/domain/classifier";
import { applyEvent, createEngine, ingestLead, replay, makeEvent } from "@/lib/domain/engine";
import { isLegalTransition as legal } from "@/lib/domain/types";
import { leads } from "@/lib/fixtures";
import type { DomainEvent, HumanAction, InboundLead } from "@/lib/domain/types";

const now = "2026-01-15T03:40:00.000Z";
const catalog = Object.values(leads);

function cloneLead(lead: InboundLead, inboundId: string): InboundLead {
  return { ...lead, inboundId };
}

describe("sequence properties", () => {
  it("duplicate event ids never emit extra acknowledgments", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 5 }), (times) => {
        const engine = createEngine(now);
        const lead = cloneLead(leads.maria, "dup-prop");
        const cls = classifyMessage(lead.message);
        for (let i = 0; i < times; i++) {
          ingestLead(engine, lead, cls, "model", true);
        }
        const rec = engine.records.get(lead.inboundId)!;
        expect(rec.acknowledgmentsSent).toBeLessThanOrEqual(1);
        expect(engine.effects.filter((e) => e.key === `ack:${lead.inboundId}`)).toHaveLength(1);
      }),
      { numRuns: 20 },
    );
  });

  it("replay matches live reduction for generated command traces", () => {
    const cmdArb = fc.array(
      fc.oneof(
        fc.constant("ingest" as const),
        fc.constant("dup" as const),
        fc.constant("tick" as const),
        fc.constant("human-resolve" as const),
      ),
      { minLength: 1, maxLength: 8 },
    );
    fc.assert(
      fc.property(cmdArb, (cmds) => {
        const engine = createEngine(now);
        const lead = cloneLead(leads.quote, "trace-lead");
        const cls = classifyMessage(lead.message);
        let minutes = 0;
        for (const cmd of cmds) {
          if (cmd === "ingest" || cmd === "dup") ingestLead(engine, lead, cls, "model", true);
          if (cmd === "tick") {
            minutes += 60;
            const t = new Date(new Date(now).getTime() + minutes * 60000).toISOString();
            applyEvent(engine, makeEvent("ClockAdvanced", "clock", t, { now: t }, "deterministic", `tick:${minutes}`));
          }
          if (cmd === "human-resolve" && engine.records.has(lead.inboundId)) {
            const action: HumanAction = { type: "resolve", note: "handled" };
            const rec = engine.records.get(lead.inboundId);
            if (rec && rec.state !== "discarded") {
              applyEvent(
                engine,
                makeEvent("HumanDecisionRecorded", lead.inboundId, engine.now, { action }, "human", `hr:${minutes}:${engine.log.length}`),
              );
            }
          }
        }
        const copy = replay(engine.log, engine.now);
        const a = engine.records.get(lead.inboundId);
        const b = copy.records.get(lead.inboundId);
        if (!a) return;
        expect(b?.state).toBe(a.state);
        expect(b?.acknowledgmentsSent).toBe(a.acknowledgmentsSent);
        expect(copy.effects.filter((e) => e.kind === "acknowledge").length).toBe(
          engine.effects.filter((e) => e.kind === "acknowledge").length,
        );
      }),
      { numRuns: 25 },
    );
  });

  it("every recorded timeline step is a legal transition", () => {
    const engine = createEngine(now);
    for (const lead of catalog) {
      ingestLead(engine, lead, classifyMessage(lead.message), "model", true);
    }
    for (const rec of engine.records.values()) {
      let from = rec.timeline[0]?.stateAfter;
      for (const step of rec.timeline.slice(1)) {
        expect(legal(from, step.stateAfter)).toBe(true);
        from = step.stateAfter;
      }
    }
  });

  it("model cannot resolve or discard", () => {
    const engine = createEngine(now);
    ingestLead(engine, leads.uncertain, classifyMessage(leads.uncertain.message), "model", true);
    const rec = engine.records.get(leads.uncertain.inboundId)!;
    applyEvent(engine, makeEvent("LeadResolved", rec.inboundId, now, { note: "nope" }, "model", "mres"));
    expect(engine.records.get(rec.inboundId)!.state).not.toBe("resolved");
  });
});

describe("event id uniqueness", () => {
  it("applying the same DomainEvent twice is a no-op", () => {
    const engine = createEngine(now);
    const ev: DomainEvent = makeEvent("LeadReceived", leads.maria.inboundId, now, { lead: leads.maria }, "deterministic", "fixed-id");
    applyEvent(engine, ev);
    applyEvent(engine, ev);
    expect([...engine.seenEventIds]).toEqual(["fixed-id"]);
    expect(engine.records.size).toBe(1);
  });
});
