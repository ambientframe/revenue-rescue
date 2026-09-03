export type DecisionSource = "deterministic" | "model" | "human";

export type LeadState =
  | "received"
  | "invalid"
  | "classified"
  | "acknowledged"
  | "routed"
  | "waiting_human"
  | "escalated"
  | "resolved"
  | "discarded";

export type LeadCategory = "emergency" | "quote" | "service" | "spam" | "uncertain";

export type QueueName =
  | "after_hours_dispatcher"
  | "on_call_tech"
  | "sales"
  | "service_coordinator"
  | "owner_review";

export type EventType =
  | "LeadReceived"
  | "LeadValidated"
  | "LeadRejected"
  | "ClassificationProposed"
  | "ClassificationAccepted"
  | "AcknowledgmentQueued"
  | "AcknowledgmentSent"
  | "LeadRouted"
  | "SlaArmed"
  | "SlaBreached"
  | "HumanDecisionRecorded"
  | "DownstreamAttemptFailed"
  | "DownstreamRecovered"
  | "LeadEscalated"
  | "LeadResolved"
  | "LeadDiscarded"
  | "ClockAdvanced";

export const TERMINAL_STATES: ReadonlySet<LeadState> = new Set(["resolved", "discarded"]);

export const LEGAL_TRANSITIONS: Record<LeadState, readonly LeadState[]> = {
  received: ["invalid", "classified", "waiting_human", "discarded"],
  invalid: ["waiting_human", "discarded", "classified"],
  classified: ["acknowledged", "waiting_human", "discarded"],
  acknowledged: ["routed", "waiting_human", "escalated", "resolved", "discarded"],
  routed: ["resolved", "escalated", "waiting_human", "discarded"],
  waiting_human: ["classified", "acknowledged", "routed", "escalated", "resolved", "discarded"],
  escalated: ["resolved", "routed", "waiting_human", "discarded"],
  resolved: [],
  discarded: [],
};

export interface InboundLead {
  inboundId: string;
  receivedAt: string;
  channel: "web_form" | "voicemail" | "sms";
  name: string;
  phone?: string;
  email?: string;
  address?: string;
  message: string;
  afterHours: boolean;
  commercialAccount: boolean;
}

export interface Classification {
  category: LeadCategory;
  confidence: number;
  rationale: string;
  evidenceSpans: string[];
}

export interface DomainEvent {
  eventId: string;
  inboundId: string;
  type: EventType;
  occurredAt: string;
  recordedAt: string;
  decisionSource: DecisionSource;
  payload: Record<string, unknown>;
}

export interface SideEffect {
  key: string;
  kind: "acknowledge" | "notify_queue" | "escalate_owner" | "none";
  body?: string;
  queue?: QueueName;
}

export interface TimelineEntry {
  at: string;
  eventId: string;
  type: EventType;
  what: string;
  why: string;
  source: DecisionSource;
  stateAfter: LeadState;
}

export interface LeadRecord {
  inboundId: string;
  state: LeadState;
  category?: LeadCategory;
  classificationSource?: DecisionSource;
  queue?: QueueName;
  slaDueAt?: string;
  slaBreached: boolean;
  waitingReason?: string;
  waitingAuthority?: "human";
  nextAction: string;
  lastWhy: string;
  lastSource: DecisionSource;
  lead: InboundLead;
  timeline: TimelineEntry[];
  acknowledgmentsSent: number;
  downstreamFailures: number;
  parkedEventIds: string[];
}

export interface EngineSnapshot {
  now: string;
  leads: LeadRecord[];
  appliedEventIds: string[];
  emittedEffects: SideEffect[];
  providerMode: "fixture" | "real-provider";
}

export interface ReduceResult {
  record: LeadRecord;
  effects: SideEffect[];
  ignored?: "duplicate_event" | "duplicate_inbound_side_effect" | "parked" | "illegal_transition" | "schema_rejected";
  error?: string;
}

export type HumanAction =
  | { type: "reclassify"; category: LeadCategory; note: string }
  | { type: "approve_route"; queue: QueueName; note: string }
  | { type: "retry_downstream"; note: string }
  | { type: "escalate"; note: string }
  | { type: "resolve"; note: string }
  | { type: "discard"; note: string };

export function isLegalTransition(from: LeadState, to: LeadState): boolean {
  if (from === to) return true;
  return LEGAL_TRANSITIONS[from].includes(to);
}

export function contactOk(lead: InboundLead): boolean {
  const phone = (lead.phone ?? "").replace(/\D/g, "");
  const email = (lead.email ?? "").trim();
  return phone.length >= 10 || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function hasIdentity(lead: InboundLead): boolean {
  return lead.name.trim().length >= 2 && lead.message.trim().length >= 8;
}
