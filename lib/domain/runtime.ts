import { classifyMessage, classifierFromEnv, type Classifier } from "./classifier";
import {
  applyEvent,
  createEngine,
  ingestLead,
  makeEvent,
  replay,
  type Engine,
} from "./engine";
import type { DomainEvent, EngineSnapshot, HumanAction, InboundLead, LeadRecord } from "./types";

export interface PersistedStore {
  now: string;
  events: DomainEvent[];
  providerMode: "fixture" | "real-provider";
  downstreamOk: boolean;
}

export function snapshot(engine: Engine, providerMode: "fixture" | "real-provider"): EngineSnapshot {
  return {
    now: engine.now,
    leads: [...engine.records.values()].sort((a, b) => a.lead.receivedAt.localeCompare(b.lead.receivedAt)),
    appliedEventIds: [...engine.seenEventIds],
    emittedEffects: engine.effects,
    providerMode,
  };
}

export async function ingestWithClassifier(
  engine: Engine,
  lead: InboundLead,
  classifier: Classifier,
  downstreamOk: boolean,
): Promise<LeadRecord> {
  const raw = await classifier.classify(lead.message);
  return ingestLead(engine, lead, raw, classifier.mode === "fixture" ? "model" : "model", downstreamOk);
}

export function applyHumanAction(engine: Engine, inboundId: string, action: HumanAction, at: string): LeadRecord {
  applyEvent(
    engine,
    makeEvent("HumanDecisionRecorded", inboundId, at, { action }, "human", `human:${inboundId}:${action.type}:${at}`),
  );
  return engine.records.get(inboundId)!;
}

export function advanceClock(engine: Engine, now: string, inboundId = "clock"): void {
  applyEvent(engine, makeEvent("ClockAdvanced", inboundId, now, { now }, "deterministic", `clock:${now}`));
}

export { classifyMessage, classifierFromEnv, createEngine, ingestLead, replay, makeEvent, applyEvent };
