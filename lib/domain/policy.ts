import type { LeadCategory, QueueName } from "./types";

export const SLA_MINUTES: Record<Exclude<LeadCategory, "uncertain" | "spam">, number> = {
  emergency: 15,
  service: 120,
  quote: 240,
};

export function slaMinutes(category: LeadCategory | undefined): number | undefined {
  if (!category || category === "uncertain" || category === "spam") return undefined;
  return SLA_MINUTES[category];
}

export function addMinutes(iso: string, minutes: number): string {
  return new Date(new Date(iso).getTime() + minutes * 60_000).toISOString();
}

export function isAfterHours(nowIso: string, explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  const hour = new Date(nowIso).getUTCHours();
  // Synthetic: business hours 14:00–22:00 UTC (~9–5 US Central).
  return hour < 14 || hour >= 22;
}

export function routeFor(category: LeadCategory, afterHours: boolean, commercial: boolean): QueueName | "conflict" | "human" {
  if (category === "uncertain" || category === "spam") return "human";
  if (category === "emergency") {
    return afterHours ? "after_hours_dispatcher" : "on_call_tech";
  }
  if (category === "quote") {
    return commercial ? "sales" : "sales";
  }
  if (category === "service") return "service_coordinator";
  return "human";
}

export const ACK_TEMPLATES: Record<"emergency" | "quote" | "service", string> = {
  emergency:
    "Northline Heating & Air received your request. A dispatcher will contact you at the number you provided. We cannot confirm an arrival time until a technician is assigned.",
  quote:
    "Northline Heating & Air received your estimate request. Sales will follow up during business hours with next steps. This message does not quote a price or commit a visit.",
  service:
    "Northline Heating & Air received your service request. The service desk will follow up to schedule. This is not a confirmation of a specific appointment time.",
};

const FORBIDDEN_ACK = [
  /we'll be there/i,
  /we will be there/i,
  /arrive in \d+/i,
  /free (visit|estimate|repair)/i,
  /\$\d+/,
  /guaranteed/i,
  /waive/i,
];

export function policySafeAck(category: LeadCategory): { ok: true; body: string } | { ok: false; reason: string } {
  if (category === "uncertain" || category === "spam") {
    return { ok: false, reason: "No automatic acknowledgment for uncertain or spam leads." };
  }
  const body = ACK_TEMPLATES[category];
  if (FORBIDDEN_ACK.some((r) => r.test(body))) {
    return { ok: false, reason: "Ack template failed policy scan." };
  }
  return { ok: true, body };
}

export function ackIsPolicySafe(body: string): boolean {
  return !FORBIDDEN_ACK.some((r) => r.test(body));
}
