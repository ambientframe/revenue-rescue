import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const enginePath = path.join(process.cwd(), "lib/domain/engine.ts");
const original = fs.readFileSync(enginePath, "utf8");
const patches: [string, string][] = [
  ["if (engine.seenEventIds.has(event.eventId))", "if (false && engine.seenEventIds.has(event.eventId))"],
  [
    "if (existing) {\n      return { record: existing, effects: [], ignored: \"duplicate_inbound_side_effect\" };\n    }",
    "if (false && existing) {\n      return { record: existing, effects: [], ignored: \"duplicate_inbound_side_effect\" };\n    }",
  ],
];

let broken = original;
for (const [from, to] of patches) {
  if (!broken.includes(from)) {
    throw new Error(`fault injection target not found: ${from.slice(0, 80)}`);
  }
  broken = broken.replace(from, to);
}
fs.writeFileSync(enginePath, broken);

const failing = spawnSync(
  path.join("node_modules", ".bin", "vitest"),
  ["run", "tests/unit/engine.test.ts", "-t", "duplicate inbound"],
  { encoding: "utf8" },
);

fs.writeFileSync(enginePath, original);

const restored = spawnSync(
  path.join("node_modules", ".bin", "vitest"),
  ["run", "tests/unit/engine.test.ts", "-t", "duplicate inbound"],
  { encoding: "utf8" },
);

const report = {
  invariant: "no duplicate externally visible acknowledgment from replayed inbound",
  defect: "disabled event-id and inbound-id idempotency guards",
  brokenExitCode: failing.status,
  brokenFailedAsIntended: (failing.status ?? 1) !== 0,
  restoredExitCode: restored.status,
  restoredGreen: restored.status === 0,
  brokenStderrTail: (failing.stderr + failing.stdout).slice(-1500),
};

fs.mkdirSync("proof", { recursive: true });
fs.writeFileSync("proof/fault-injection.json", JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));

if (!report.brokenFailedAsIntended || !report.restoredGreen) {
  process.exit(1);
}
