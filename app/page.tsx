"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { EngineSnapshot, LeadRecord } from "@/lib/domain/types";

async function post(op: Record<string, unknown>) {
  const res = await fetch("/api/command", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(op),
  });
  if (!res.ok) throw new Error(await res.text());
  return (await res.json()) as EngineSnapshot;
}

function badgeClass(source: string) {
  if (source === "human") return "badge human";
  if (source === "model") return "badge model";
  return "badge deterministic";
}

function formatWhen(iso: string) {
  const d = new Date(iso);
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
    timeZoneName: "short",
  }).format(d);
}

function slaLabel(lead: LeadRecord, now: string) {
  if (lead.slaBreached) return "SLA breached";
  if (!lead.slaDueAt) return "SLA not armed";
  const ms = new Date(lead.slaDueAt).getTime() - new Date(now).getTime();
  const mins = Math.round(ms / 60000);
  return mins >= 0 ? `${mins} min remaining` : "SLA breached";
}

export default function Page() {
  const [snap, setSnap] = useState<EngineSnapshot | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const res = await fetch("/api/state");
    setSnap(await res.json());
  }, []);

  useEffect(() => {
    refresh().catch((e) => setError(String(e)));
  }, [refresh]);

  const lead = useMemo(() => {
    if (!snap?.leads.length) return null;
    return snap.leads.find((l) => l.inboundId === selected) ?? snap.leads[0];
  }, [snap, selected]);

  async function run(op: Record<string, unknown>) {
    setError(null);
    try {
      const next = await post(op);
      setSnap(next);
      if (next.leads[0]) setSelected((cur) => cur ?? next.leads[0].inboundId);
    } catch (e) {
      setError(String(e));
    }
  }

  return (
    <main className="page">
      <header className="top">
        <div>
          <div className="kicker">Northline Heating &amp; Air · fixture-backed</div>
          <h1>Revenue Rescue</h1>
          <p className="lede">
            High-intent HVAC inbound is acknowledged, routed, and escalated before the overnight inbox
            burns the lead. Models classify; policy and humans own consequences.
          </p>
        </div>
        <div className="actions">
          <button onClick={() => run({ op: "seed" })}>Load canonical night</button>
          <button className="secondary" onClick={() => run({ op: "reset" })}>
            Reset
          </button>
        </div>
      </header>

      {error ? <p className="badge bad">{error}</p> : null}

      <div className="row">
        <aside className="stack">
          <div className="card">
            <div className="kicker">Now {snap ? formatWhen(snap.now) : "—"}</div>
            <p className="source">Provider: {snap?.providerMode ?? "fixture"} · {snap?.leads.length ?? 0} leads</p>
          </div>
          {(snap?.leads ?? []).map((item) => (
            <button
              key={item.inboundId}
              className={lead?.inboundId === item.inboundId ? "lead-btn active" : "lead-btn"}
              onClick={() => setSelected(item.inboundId)}
            >
              <strong>{item.lead.name}</strong>
              <div className="meta">
                {item.state} · {item.category ?? "uncategorized"} · {slaLabel(item, snap?.now ?? "")}
              </div>
            </button>
          ))}
          {!snap?.leads.length ? <div className="empty">No leads yet. Load the canonical night.</div> : null}
        </aside>

        <section>
          {!lead ? (
            <div className="card empty">Select a lead to inspect decisions.</div>
          ) : (
            <>
              <div className="card">
                <div className="kicker">{lead.lead.channel} · {lead.inboundId}</div>
                <h2>{lead.lead.name}</h2>
                <p>{lead.lead.message}</p>
                <p className="source">
                  {lead.lead.phone ?? "no phone"} · {lead.lead.email ?? "no email"} · {lead.lead.afterHours ? "after hours" : "business hours"}
                </p>
                <span className={lead.slaBreached ? "badge bad" : "badge warn"}>{slaLabel(lead, snap!.now)}</span>{" "}
                <span className="badge">{lead.state}</span>{" "}
                <span className={badgeClass(lead.lastSource)}>{lead.lastSource}</span>
              </div>

              <div className="inspector">
                <div>
                  <h3>What happened</h3>
                  <p>{lead.timeline.at(-1)?.what ?? "Nothing applied yet."}</p>
                </div>
                <div>
                  <h3>Why</h3>
                  <p>{lead.lastWhy}</p>
                </div>
                <div>
                  <h3>Now</h3>
                  <p>
                    {lead.state}
                    {lead.queue ? ` · ${lead.queue}` : ""}
                  </p>
                </div>
                <div>
                  <h3>Needs a human</h3>
                  <p>{lead.waitingAuthority ? lead.waitingReason : "Nothing waiting."}</p>
                </div>
                <div>
                  <h3>Next</h3>
                  <p>{lead.nextAction}</p>
                </div>
              </div>

              <div className="card">
                <h3>Decision log</h3>
                <ol className="timeline">
                  {lead.timeline.map((entry) => (
                    <li key={entry.eventId}>
                      <span className={badgeClass(entry.source)}>{entry.source}</span> {entry.what}
                      <div className="source">{formatWhen(entry.at)} · {entry.why}</div>
                    </li>
                  ))}
                </ol>
              </div>

              <div className="actions">
                <button onClick={() => run({ op: "duplicate", inboundId: lead.inboundId })}>Replay duplicate inbound</button>
                <button className="secondary" onClick={() => run({ op: "outOfOrder" })}>
                  Out-of-order service lead
                </button>
                <button className="secondary" onClick={() => run({ op: "advanceMinutes", minutes: 20 })}>
                  Advance 20 minutes
                </button>
                <button className="secondary" onClick={() => run({ op: "invalidModel" })}>
                  Inject invalid model output
                </button>
                {lead.state !== "resolved" && lead.state !== "discarded" ? (
                  <>
                    <button onClick={() => run({ op: "human", inboundId: lead.inboundId, action: { type: "resolve", note: "Dispatcher reached the customer; technician assigned." } })}>
                      Human: resolve
                    </button>
                    <button className="secondary" onClick={() => run({ op: "human", inboundId: lead.inboundId, action: { type: "discard", note: "Confirmed spam or duplicate." } })}>
                      Human: discard
                    </button>
                  </>
                ) : null}
                {lead.waitingAuthority ? (
                  <button onClick={() => run({ op: "human", inboundId: lead.inboundId, action: { type: "reclassify", category: "emergency", note: "Owner heard furnace-out in the voicemail." } })}>
                    Human: classify emergency
                  </button>
                ) : null}
              </div>
            </>
          )}
        </section>
      </div>
    </main>
  );
}
