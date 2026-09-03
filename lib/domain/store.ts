import fs from "node:fs";
import path from "node:path";
import { createEngine, replay } from "./engine";
import { snapshot, type PersistedStore } from "./runtime";
import type { EngineSnapshot } from "./types";
import type { Engine } from "./engine";

const DATA_DIR = path.join(process.cwd(), "data");
const STORE_PATH = path.join(DATA_DIR, "store.json");

export function defaultNow(): string {
  return "2026-01-15T03:40:00.000Z";
}

export function loadStore(): PersistedStore {
  if (!fs.existsSync(STORE_PATH)) {
    return { now: defaultNow(), events: [], providerMode: "fixture", downstreamOk: true };
  }
  return JSON.parse(fs.readFileSync(STORE_PATH, "utf8")) as PersistedStore;
}

export function saveStore(store: PersistedStore): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2));
}

export function engineFromStore(store: PersistedStore): Engine {
  const engine = store.events.length ? replay(store.events, store.now) : createEngine(store.now);
  engine.now = store.now;
  return engine;
}

export function persistEngine(engine: Engine, previous: PersistedStore): EngineSnapshot {
  const store: PersistedStore = {
    now: engine.now,
    events: engine.log,
    providerMode: previous.providerMode,
    downstreamOk: previous.downstreamOk,
  };
  saveStore(store);
  return snapshot(engine, store.providerMode);
}

export function readSnapshot(): { store: PersistedStore; engine: Engine; snapshot: EngineSnapshot } {
  const store = loadStore();
  const engine = engineFromStore(store);
  return { store, engine, snapshot: snapshot(engine, store.providerMode) };
}
