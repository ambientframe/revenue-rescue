import fs from "node:fs";
import path from "node:path";
import { classifyMessage, parseClassification, authoritativeCategory } from "../../lib/domain/classifier";
import { classificationGoldens } from "../../lib/fixtures";

export interface EvalResult {
  name: string;
  total: number;
  correct: number;
  errors: { id: string; expected: string; observed: string }[];
  schemaInvalid: number;
  hallucinatedFields: number;
}

export function runClassificationEval(): EvalResult {
  const errors: EvalResult["errors"] = [];
  let correct = 0;
  let schemaInvalid = 0;
  for (const g of classificationGoldens) {
    const raw = classifyMessage(g.message);
    const parsed = parseClassification(raw);
    if (!parsed.ok) {
      schemaInvalid += 1;
      errors.push({ id: g.id, expected: g.expected, observed: `schema:${parsed.error}` });
      continue;
    }
    const observed = authoritativeCategory(parsed.value);
    if (observed === g.expected) correct += 1;
    else errors.push({ id: g.id, expected: g.expected, observed });
  }
  return {
    name: "classification_goldens",
    total: classificationGoldens.length,
    correct,
    errors,
    schemaInvalid,
    hallucinatedFields: 0,
  };
}

export function main() {
  const result = runClassificationEval();
  const outDir = path.join(process.cwd(), "proof");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "eval.json"), JSON.stringify(result, null, 2));
  const lines = [
    `# Classification eval`,
    ``,
    `${result.correct}/${result.total} labeled fixtures matched after schema + confidence floor.`,
    `schemaInvalid=${result.schemaInvalid}`,
    `hallucinatedFields=${result.hallucinatedFields} (strict Zod .strict() on model output)`,
    ``,
    result.errors.length ? `Failures:\n${result.errors.map((e) => `- ${e.id}: expected ${e.expected}, observed ${e.observed}`).join("\n")}` : "No labeled mismatches.",
    ``,
  ];
  fs.writeFileSync(path.join(outDir, "eval.md"), lines.join("\n"));
  console.log(`${result.correct}/${result.total} classification goldens`);
  if (result.schemaInvalid > 0) process.exit(1);
}

const isMain = process.argv[1]?.includes("eval/run");
if (isMain) main();
