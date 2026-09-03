import {
  contactOk,
  hasIdentity,
  isLegalTransition,
  type DecisionSource,
  type DomainEvent,
  type EventType,
  type HumanAction,
  type InboundLead,
  type LeadCategory,
  type LeadRecord,
  type LeadState,
  type ReduceResult,
  type SideEffect,
  type TimelineEntry,
} from "./types";
import { ACK_TEMPLATES, addMinutes, policySafeAck, routeFor, slaMinutes } from "./policy";
import { authoritativeCategory, parseClassification } from "./classifier";

export function emptyRecord(lead: InboundLead, now: string): LeadRecord {
  return {
    inboundId: lead.inboundId,
    state: "received",
    slaBreached: false,
    nextAction: "Validate contact and message.",
    lastWhy: "Inbound captured; not yet authoritative.",
    lastSource: "deterministic",
    lead,
    timeline: [],
    acknowledgmentsSent: 0,
    downstreamFailures: 0,
    parkedEventIds: [],
  };
}

function stamp(
  record: LeadRecord,
  event: DomainEvent,
  state: LeadState,
  what: string,
  why: string,
  nextAction: string,
  extras: Partial<LeadRecord> = {},
): LeadRecord {
  if (!isLegalTransition(record.state, state)) {
    throw new IllegalTransitionError(record.state, state, event.eventId);
  }
  const entry: TimelineEntry = {
    at: event.occurredAt,
    eventId: event.eventId,
    type: event.type,
    what,
    why,
    source: event.decisionSource,
    stateAfter: state,
  };
  return {
    ...record,
    ...extras,
    state,
    lastWhy: why,
    lastSource: event.decisionSource,
    nextAction,
    timeline: [...record.timeline, entry],
  };
}

export class IllegalTransitionError extends Error {
  constructor(
    public readonly from: LeadState,
    public readonly to: LeadState,
    public readonly eventId: string,
  ) {
    super(`illegal_transition:${from}->${to}:${eventId}`);
    this.name = "IllegalTransitionError";
  }
}

export interface Engine {
  now: string;
  records: Map<string, LeadRecord>;
  seenEventIds: Set<string>;
  inboundAckKeys: Set<string>;
  parked: DomainEvent[];
  effects: SideEffect[];
  log: DomainEvent[];
}

export function createEngine(now: string): Engine {
  return {
    now,
    records: new Map(),
    seenEventIds: new Set(),
    inboundAckKeys: new Set(),
    parked: [],
    effects: [],
    log: [],
  };
}

function effect(engine: Engine, fx: SideEffect): void {
  if (engine.effects.some((e) => e.key === fx.key)) return;
  engine.effects.push(fx);
}

export function applyEvent(engine: Engine, event: DomainEvent): ReduceResult {
  if (engine.seenEventIds.has(event.eventId)) {
    const existing = engine.records.get(event.inboundId);
    if (!existing) {
      return {
        record: emptyRecord(
          {
            inboundId: event.inboundId,
            receivedAt: event.occurredAt,
            channel: "web_form",
            name: "unknown",
            message: "duplicate-before-create",
            afterHours: false,
            commercialAccount: false,
          },
          engine.now,
        ),
        effects: [],
        ignored: "duplicate_event",
      };
    }
    return { record: existing, effects: [], ignored: "duplicate_event" };
  }

  if (event.type !== "LeadReceived" && event.type !== "ClockAdvanced" && !engine.records.has(event.inboundId)) {
    engine.parked.push(event);
    return {
      record: emptyRecord(
        {
          inboundId: event.inboundId,
          receivedAt: event.occurredAt,
          channel: "web_form",
          name: "parked",
          message: "parked-out-of-order",
          afterHours: false,
          commercialAccount: false,
        },
        engine.now,
      ),
      effects: [],
      ignored: "parked",
    };
  }

  engine.seenEventIds.add(event.eventId);

  try {
    const result = reduce(engine, event);
    const skipLog =
      result.ignored === "duplicate_event" ||
      result.ignored === "duplicate_inbound_side_effect" ||
      result.ignored === "parked";
    if (!skipLog) {
      engine.log.push(event);
    }
    if (event.type === "LeadReceived") {
      flushParked(engine, event.inboundId);
    }
    return result;
  } catch (err) {
    engine.seenEventIds.delete(event.eventId);
    if (err instanceof IllegalTransitionError) {
      const record = engine.records.get(event.inboundId);
      if (record) {
        return { record, effects: [], ignored: "illegal_transition", error: err.message };
      }
    }
    throw err;
  }
}

function flushParked(engine: Engine, inboundId: string): void {
  const ready = engine.parked
    .filter((e) => e.inboundId === inboundId)
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.eventId.localeCompare(b.eventId));
  engine.parked = engine.parked.filter((e) => e.inboundId !== inboundId);
  for (const ev of ready) {
    engine.seenEventIds.delete(ev.eventId);
    applyEvent(engine, ev);
  }
}

function reduce(engine: Engine, event: DomainEvent): ReduceResult {
  if (event.type === "ClockAdvanced") {
    const next = String(event.payload.now ?? event.occurredAt);
    engine.now = next;
    for (const record of engine.records.values()) {
      maybeBreachSla(engine, record, next);
    }
    const record = engine.records.get(event.inboundId) ?? [...engine.records.values()][0];
    if (!record) {
      return {
        record: emptyRecord(
          {
            inboundId: "clock",
            receivedAt: engine.now,
            channel: "web_form",
            name: "clock",
            message: "clock-only",
            afterHours: false,
            commercialAccount: false,
          },
          engine.now,
        ),
        effects: [],
      };
    }
    return { record, effects: [] };
  }

  if (event.type === "LeadReceived") {
    const existing = engine.records.get(event.inboundId);
    if (existing) {
      return { record: existing, effects: [], ignored: "duplicate_inbound_side_effect" };
    }
    const lead = event.payload.lead as InboundLead;
    const record = stamp(
      emptyRecord(lead, engine.now),
      event,
      "received",
      "Inbound lead received.",
      "New inbound captured from the published channel.",
      "Validate identity and contact path.",
    );
    engine.records.set(lead.inboundId, record);
    return { record, effects: [] };
  }

  const record = engine.records.get(event.inboundId);
  if (!record) {
    throw new Error(`missing_record:${event.inboundId}`);
  }

  switch (event.type) {
    case "LeadValidated": {
      const next = stamp(
        record,
        event,
        record.state,
        "Lead passed validation.",
        "Name, message, and contact path meet intake gates.",
        "Classify with the bounded HVAC model.",
      );
      engine.records.set(record.inboundId, next);
      return { record: next, effects: [] };
    }
    case "LeadRejected": {
      const next = stamp(
        record,
        event,
        "invalid",
        "Lead failed validation.",
        String(event.payload.reason ?? "Missing required identity or contact path."),
        "Human must repair contact data or discard.",
        { waitingReason: String(event.payload.reason ?? "validation"), waitingAuthority: "human" },
      );
      engine.records.set(record.inboundId, next);
      return { record: next, effects: [] };
    }
    case "ClassificationProposed": {
      const parsed = parseClassification(event.payload.classification);
      if (!parsed.ok) {
        const next = stamp(
          record,
          event,
          "waiting_human",
          "Classification rejected: schema invalid.",
          `Model output did not match the closed schema (${parsed.error}). Nothing was persisted as category.`,
          "Human must classify from source text.",
          { waitingReason: "schema_invalid_classification", waitingAuthority: "human" },
        );
        engine.records.set(record.inboundId, next);
        return { record: next, effects: [], ignored: "schema_rejected" };
      }
      return { record, effects: [] };
    }
    case "ClassificationAccepted": {
      const parsed = parseClassification(event.payload.classification);
      if (!parsed.ok) {
        const next = stamp(
          record,
          event,
          "waiting_human",
          "Refused to accept invalid classification.",
          parsed.error,
          "Human must classify from source text.",
          { waitingReason: "schema_invalid_classification", waitingAuthority: "human" },
        );
        engine.records.set(record.inboundId, next);
        return { record: next, effects: [], ignored: "schema_rejected" };
      }
      const category = authoritativeCategory(parsed.value);
      if (category === "uncertain" || category === "spam") {
        const next = stamp(
          record,
          event,
          "waiting_human",
          category === "spam" ? "Possible spam held for human discard." : "Classification is uncertain.",
          parsed.value.rationale,
          "Human must confirm category before any customer-facing action.",
          {
            category,
            classificationSource: event.decisionSource,
            waitingReason: category === "spam" ? "spam_review" : "uncertain_classification",
            waitingAuthority: "human",
          },
        );
        engine.records.set(record.inboundId, next);
        return { record: next, effects: [] };
      }
      const next = stamp(
        record,
        event,
        "classified",
        `Classified as ${category}.`,
        parsed.value.rationale,
        "Send a policy-safe acknowledgment.",
        { category, classificationSource: event.decisionSource, waitingReason: undefined, waitingAuthority: undefined },
      );
      engine.records.set(record.inboundId, next);
      return { record: next, effects: [] };
    }
    case "AcknowledgmentQueued": {
      const category = record.category;
      if (!category) {
        const next = stamp(
          record,
          event,
          "waiting_human",
          "Ack blocked: no authoritative category.",
          "Policy will not address a customer before classification is accepted.",
          "Human must classify.",
          { waitingReason: "ack_without_category", waitingAuthority: "human" },
        );
        engine.records.set(record.inboundId, next);
        return { record: next, effects: [] };
      }
      const ack = policySafeAck(category);
      if (!ack.ok) {
        const next = stamp(
          record,
          event,
          "waiting_human",
          "Ack blocked by policy.",
          ack.reason,
          "Human must decide.",
          { waitingReason: ack.reason, waitingAuthority: "human" },
        );
        engine.records.set(record.inboundId, next);
        return { record: next, effects: [] };
      }
      const key = `ack:${record.inboundId}`;
      if (engine.inboundAckKeys.has(key)) {
        return { record, effects: [], ignored: "duplicate_inbound_side_effect" };
      }
      const next = stamp(record, event, "acknowledged", "Acknowledgment queued.", "Deterministic policy selected a safe template.", "Deliver acknowledgment.", {
        waitingReason: undefined,
      });
      engine.records.set(record.inboundId, next);
      return { record: next, effects: [] };
    }
    case "AcknowledgmentSent": {
      const key = `ack:${record.inboundId}`;
      if (engine.inboundAckKeys.has(key)) {
        return { record, effects: [], ignored: "duplicate_inbound_side_effect" };
      }
      engine.inboundAckKeys.add(key);
      const body = String(event.payload.body ?? ACK_TEMPLATES[(record.category ?? "service") as "service"]);
      const fx: SideEffect = { key, kind: "acknowledge", body };
      effect(engine, fx);
      const next = stamp(
        record,
        event,
        "acknowledged",
        "Acknowledgment sent.",
        "One customer-visible acknowledgment per inbound id.",
        "Route to the owning queue.",
        { acknowledgmentsSent: record.acknowledgmentsSent + 1 },
      );
      engine.records.set(record.inboundId, next);
      return { record: next, effects: [fx] };
    }
    case "LeadRouted": {
      const category = record.category;
      if (!category) {
        const next = stamp(record, event, "waiting_human", "Route blocked.", "No authoritative category.", "Human must classify.", {
          waitingReason: "route_without_category",
          waitingAuthority: "human",
        });
        engine.records.set(record.inboundId, next);
        return { record: next, effects: [] };
      }
      const target = routeFor(category, record.lead.afterHours, record.lead.commercialAccount);
      if (target === "human" || target === "conflict") {
        const next = stamp(record, event, "waiting_human", "Route held.", "Queue mapping is not unique.", "Human must pick a queue.", {
          waitingReason: "route_conflict",
          waitingAuthority: "human",
        });
        engine.records.set(record.inboundId, next);
        return { record: next, effects: [] };
      }
      const minutes = slaMinutes(category);
      const due = minutes ? addMinutes(engine.now, minutes) : undefined;
      const fx: SideEffect = { key: `route:${record.inboundId}:${target}`, kind: "notify_queue", queue: target };
      effect(engine, fx);
      const next = stamp(record, event, "routed", `Routed to ${target}.`, `Deterministic routing for ${category}${record.lead.afterHours ? " after hours" : ""}.`, "Wait for human handling before SLA expires.", {
        queue: target,
        slaDueAt: due,
        waitingReason: undefined,
      });
      engine.records.set(record.inboundId, next);
      return { record: next, effects: [fx] };
    }
    case "SlaArmed": {
      return { record, effects: [] };
    }
    case "SlaBreached": {
      const next = stamp(
        record,
        event,
        "escalated",
        "SLA breached.",
        `No human resolution before ${record.slaDueAt ?? "deadline"}.`,
        "Owner must take the lead now.",
        { slaBreached: true, waitingReason: "sla_breached", waitingAuthority: "human" },
      );
      const fx: SideEffect = { key: `escalate:${record.inboundId}`, kind: "escalate_owner" };
      effect(engine, fx);
      engine.records.set(record.inboundId, next);
      return { record: next, effects: [fx] };
    }
    case "LeadEscalated": {
      const next = stamp(record, event, "escalated", "Escalated to owner.", String(event.payload.reason ?? "Human or SLA escalation."), "Owner handles the lead.", {
        waitingReason: String(event.payload.reason ?? "escalated"),
        waitingAuthority: "human",
      });
      const fx: SideEffect = { key: `escalate:${record.inboundId}`, kind: "escalate_owner" };
      effect(engine, fx);
      engine.records.set(record.inboundId, next);
      return { record: next, effects: [fx] };
    }
    case "DownstreamAttemptFailed": {
      const failures = record.downstreamFailures + 1;
      const waiting = failures >= 2;
      const next = stamp(
        record,
        event,
        waiting ? "waiting_human" : record.state,
        "Downstream delivery failed.",
        String(event.payload.reason ?? "Simulated provider failure."),
        waiting ? "Human must retry or rewrite the channel." : "Automatic retry is permitted once.",
        { downstreamFailures: failures, waitingReason: waiting ? "downstream_failed" : record.waitingReason, waitingAuthority: waiting ? "human" : record.waitingAuthority },
      );
      engine.records.set(record.inboundId, next);
      return { record: next, effects: [] };
    }
    case "DownstreamRecovered": {
      const next = stamp(record, event, record.state, "Downstream recovered.", "Provider accepted a retry.", record.nextAction);
      engine.records.set(record.inboundId, next);
      return { record: next, effects: [] };
    }
    case "HumanDecisionRecorded": {
      const action = event.payload.action as HumanAction;
      if (event.decisionSource !== "human") {
        const next = stamp(record, event, "waiting_human", "Rejected non-human authority.", "Consequential human actions cannot be sourced from model or policy.", "Human must act.", {
          waitingReason: "authority",
          waitingAuthority: "human",
        });
        engine.records.set(record.inboundId, next);
        return { record: next, effects: [] };
      }
      return applyHuman(engine, record, event, action);
    }
    case "LeadResolved": {
      if (event.decisionSource !== "human") {
        return {
          record,
          effects: [],
          ignored: "illegal_transition",
          error: "resolve_requires_human",
        };
      }
      const next = stamp(record, event, "resolved", "Lead resolved.", String(event.payload.note ?? "Human confirmed handling."), "None.", {
        waitingReason: undefined,
        waitingAuthority: undefined,
      });
      engine.records.set(record.inboundId, next);
      return { record: next, effects: [] };
    }
    case "LeadDiscarded": {
      if (event.decisionSource !== "human") {
        return { record, effects: [], ignored: "illegal_transition", error: "discard_requires_human" };
      }
      const next = stamp(record, event, "discarded", "Lead discarded.", String(event.payload.note ?? "Human discarded."), "None.", {
        waitingReason: undefined,
      });
      engine.records.set(record.inboundId, next);
      return { record: next, effects: [] };
    }
    default:
      return { record, effects: [] };
  }
}

function applyHuman(engine: Engine, record: LeadRecord, event: DomainEvent, action: HumanAction): ReduceResult {
  switch (action.type) {
    case "reclassify": {
      const next = stamp(record, event, "classified", `Human classified as ${action.category}.`, action.note, "Send a policy-safe acknowledgment if eligible.", {
        category: action.category,
        classificationSource: "human",
        waitingReason: action.category === "spam" || action.category === "uncertain" ? "human_hold" : undefined,
        waitingAuthority: action.category === "spam" || action.category === "uncertain" ? "human" : undefined,
      });
      const held =
        action.category === "spam" || action.category === "uncertain"
          ? stamp(record, event, "waiting_human", "Human held the lead.", action.note, "Human must discard or continue.", {
              category: action.category,
              classificationSource: "human",
              waitingReason: "human_hold",
              waitingAuthority: "human",
            })
          : next;
      engine.records.set(record.inboundId, held);
      return { record: held, effects: [] };
    }
    case "approve_route": {
      const minutes = slaMinutes(record.category);
      const due = minutes ? addMinutes(engine.now, minutes) : record.slaDueAt;
      const fx: SideEffect = { key: `route:${record.inboundId}:${action.queue}`, kind: "notify_queue", queue: action.queue };
      effect(engine, fx);
      const next = stamp(record, event, "routed", `Human routed to ${action.queue}.`, action.note, "Wait for handling before SLA expires.", {
        queue: action.queue,
        slaDueAt: due,
        waitingReason: undefined,
      });
      engine.records.set(record.inboundId, next);
      return { record: next, effects: [fx] };
    }
    case "retry_downstream": {
      const next = stamp(record, event, record.state === "waiting_human" ? "acknowledged" : record.state, "Human retried downstream.", action.note, "Resume routing if acknowledgment is complete.");
      engine.records.set(record.inboundId, next);
      return { record: next, effects: [] };
    }
    case "escalate": {
      const fx: SideEffect = { key: `escalate:${record.inboundId}`, kind: "escalate_owner" };
      effect(engine, fx);
      const next = stamp(record, event, "escalated", "Human escalated.", action.note, "Owner handles the lead.", {
        waitingReason: "human_escalation",
        waitingAuthority: "human",
      });
      engine.records.set(record.inboundId, next);
      return { record: next, effects: [fx] };
    }
    case "resolve": {
      const next = stamp(record, event, "resolved", "Human resolved the lead.", action.note, "None.", { waitingReason: undefined });
      engine.records.set(record.inboundId, next);
      return { record: next, effects: [] };
    }
    case "discard": {
      const next = stamp(record, event, "discarded", "Human discarded the lead.", action.note, "None.", { waitingReason: undefined });
      engine.records.set(record.inboundId, next);
      return { record: next, effects: [] };
    }
  }
}

function maybeBreachSla(engine: Engine, record: LeadRecord, now: string): void {
  if (record.slaBreached) return;
  if (!record.slaDueAt) return;
  if (record.state === "resolved" || record.state === "discarded") return;
  if (new Date(now).getTime() < new Date(record.slaDueAt).getTime()) return;
  const event: DomainEvent = {
    eventId: `sla-breach:${record.inboundId}:${record.slaDueAt}`,
    inboundId: record.inboundId,
    type: "SlaBreached",
    occurredAt: now,
    recordedAt: now,
    decisionSource: "deterministic",
    payload: { due: record.slaDueAt },
  };
  applyEvent(engine, event);
}

export function makeEvent(
  type: EventType,
  inboundId: string,
  occurredAt: string,
  payload: Record<string, unknown>,
  source: DecisionSource,
  eventId?: string,
): DomainEvent {
  return {
    eventId: eventId ?? `${type}:${inboundId}:${occurredAt}:${Math.random().toString(16).slice(2)}`,
    inboundId,
    type,
    occurredAt,
    recordedAt: occurredAt,
    decisionSource: source,
    payload,
  };
}

export function validateLead(lead: InboundLead): { ok: true } | { ok: false; reason: string } {
  if (!hasIdentity(lead)) return { ok: false, reason: "Name or message is too thin to treat as a real inbound request." };
  if (!contactOk(lead)) return { ok: false, reason: "No usable phone or email. The system will not invent a contact path." };
  return { ok: true };
}

export function replay(events: DomainEvent[], now: string): Engine {
  const start = events.find((e) => e.type !== "ClockAdvanced")?.occurredAt ?? events[0]?.occurredAt ?? now;
  const engine = createEngine(start);
  for (const event of events) {
    applyEvent(engine, event);
  }
  engine.now = now;
  return engine;
}

export function ingestLead(engine: Engine, lead: InboundLead, classificationRaw: unknown, source: DecisionSource, downstreamOk: boolean): LeadRecord {
  const t0 = lead.receivedAt;
  const received = applyEvent(engine, makeEvent("LeadReceived", lead.inboundId, t0, { lead }, "deterministic", `recv:${lead.inboundId}`));
  if (received.ignored === "duplicate_inbound_side_effect") {
    return engine.records.get(lead.inboundId)!;
  }
  const valid = validateLead(lead);
  if (!valid.ok) {
    applyEvent(engine, makeEvent("LeadRejected", lead.inboundId, t0, { reason: valid.reason }, "deterministic", `rej:${lead.inboundId}`));
    return engine.records.get(lead.inboundId)!;
  }
  applyEvent(engine, makeEvent("LeadValidated", lead.inboundId, t0, {}, "deterministic", `val:${lead.inboundId}`));
  applyEvent(
    engine,
    makeEvent("ClassificationProposed", lead.inboundId, t0, { classification: classificationRaw }, source, `cprop:${lead.inboundId}`),
  );
  applyEvent(
    engine,
    makeEvent("ClassificationAccepted", lead.inboundId, t0, { classification: classificationRaw }, source, `cacc:${lead.inboundId}`),
  );
  const rec = engine.records.get(lead.inboundId)!;
  if (rec.state === "waiting_human" || rec.state === "invalid") return rec;
  applyEvent(engine, makeEvent("AcknowledgmentQueued", lead.inboundId, t0, {}, "deterministic", `aq:${lead.inboundId}`));
  if (!downstreamOk) {
    applyEvent(engine, makeEvent("DownstreamAttemptFailed", lead.inboundId, t0, { reason: "sms_gateway_timeout" }, "deterministic", `df1:${lead.inboundId}`));
    applyEvent(engine, makeEvent("DownstreamAttemptFailed", lead.inboundId, t0, { reason: "sms_gateway_timeout" }, "deterministic", `df2:${lead.inboundId}`));
    return engine.records.get(lead.inboundId)!;
  }
  const body = ACK_TEMPLATES[(rec.category as "emergency" | "quote" | "service") ?? "service"];
  applyEvent(engine, makeEvent("AcknowledgmentSent", lead.inboundId, t0, { body }, "deterministic", `as:${lead.inboundId}`));
  applyEvent(engine, makeEvent("LeadRouted", lead.inboundId, t0, {}, "deterministic", `rt:${lead.inboundId}`));
  applyEvent(engine, makeEvent("SlaArmed", lead.inboundId, t0, { due: engine.records.get(lead.inboundId)?.slaDueAt }, "deterministic", `sla:${lead.inboundId}`));
  return engine.records.get(lead.inboundId)!;
}
