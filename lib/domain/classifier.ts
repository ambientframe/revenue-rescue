import { z } from "zod";
import type { Classification, LeadCategory } from "./types";

export const classificationSchema = z
  .object({
    category: z.enum(["emergency", "quote", "service", "spam", "uncertain"]),
    confidence: z.number().min(0).max(1),
    rationale: z.string().min(1).max(400),
    evidenceSpans: z.array(z.string().min(1).max(80)).max(6),
  })
  .strict();

export type ClassificationInput = z.infer<typeof classificationSchema>;

export const CONFIDENCE_FLOOR = 0.7;

export function parseClassification(raw: unknown):
  | { ok: true; value: Classification }
  | { ok: false; error: string } {
  const parsed = classificationSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues.map((i) => i.message).join("; ") };
  }
  return { ok: true, value: parsed.data };
}

export function authoritativeCategory(c: Classification): LeadCategory {
  if (c.confidence < CONFIDENCE_FLOOR) return "uncertain";
  return c.category;
}

const EMERGENCY = [
  "no heat",
  "no cooling",
  "not cooling",
  "furnace is out",
  "furnace out",
  "ac is out",
  "no ac",
  "gas smell",
  "carbon monoxide",
  "co detector",
  "freezing",
  "house is",
  "no air",
  "emergency",
];
const QUOTE = ["quote", "estimate", "new install", "replacement", "new system", "how much"];
const SERVICE = ["maintenance", "tune-up", "tune up", "filter", "annual", "inspection"];
const SPAM = ["unsubscribe", "seo ", "crypto", "marketing package", "backlink", "guaranteed ranking"];

export interface Classifier {
  mode: "fixture" | "real-provider";
  classify(message: string): Promise<unknown>;
}

export class FixtureClassifier implements Classifier {
  mode = "fixture" as const;
  async classify(message: string): Promise<unknown> {
    return classifyMessage(message);
  }
}

export function classifyMessage(message: string): Classification {
  const text = message.toLowerCase();
  const hits = (words: string[]) => words.filter((w) => text.includes(w));
  const emergency = hits(EMERGENCY);
  const quote = hits(QUOTE);
  const service = hits(SERVICE);
  const spam = hits(SPAM);

  if (emergency.length && (quote.length || service.length)) {
    return {
      category: "uncertain",
      confidence: 0.48,
      rationale: "Emergency language and commercial/service language both present; routing is not unique.",
      evidenceSpans: [...emergency, ...quote, ...service].slice(0, 6),
    };
  }

  const scores = [
    { category: "emergency" as const, spans: emergency },
    { category: "quote" as const, spans: quote },
    { category: "service" as const, spans: service },
    { category: "spam" as const, spans: spam },
  ].sort((a, b) => b.spans.length - a.spans.length);

  const top = scores[0];
  const second = scores[1];

  if (top.spans.length === 0) {
    return {
      category: "uncertain",
      confidence: 0.35,
      rationale: "No bounded category keywords matched the inbound message.",
      evidenceSpans: [],
    };
  }

  if (top.spans.length === second.spans.length && top.spans.length > 0) {
    return {
      category: "uncertain",
      confidence: 0.46,
      rationale: `Route conflict: ${top.category} and ${second.category} scored equally.`,
      evidenceSpans: [...top.spans, ...second.spans].slice(0, 6),
    };
  }

  const confidence = Math.min(0.93, 0.62 + top.spans.length * 0.12);
  return {
    category: top.category,
    confidence,
    rationale: `Matched ${top.category} evidence in the inbound message.`,
    evidenceSpans: top.spans.slice(0, 6),
  };
}

export class RealProviderClassifier implements Classifier {
  mode = "real-provider" as const;
  constructor(private readonly apiKey: string) {}
  async classify(message: string): Promise<unknown> {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content:
              "Classify an HVAC inbound lead. Return JSON with keys category (emergency|quote|service|spam|uncertain), confidence (0-1), rationale, evidenceSpans (array of short substrings). Never invent contact details or promises.",
          },
          { role: "user", content: message },
        ],
      }),
    });
    if (!res.ok) {
      throw new Error(`provider_http_${res.status}`);
    }
    const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const content = body.choices?.[0]?.message?.content;
    if (!content) throw new Error("provider_empty");
    return JSON.parse(content);
  }
}

export function classifierFromEnv(): Classifier {
  if (process.env.PROVIDER_MODE === "real-provider" && process.env.OPENAI_API_KEY) {
    return new RealProviderClassifier(process.env.OPENAI_API_KEY);
  }
  return new FixtureClassifier();
}
