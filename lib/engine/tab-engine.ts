import { EngineClient } from "./engine-client";
import type { EngineStatus } from "./types";

let client: EngineClient | undefined;
let status: EngineStatus | "idle" = "idle";
const listeners = new Set<() => void>();

export function getTabEngine() {
  if (!client) {
    const engine = new EngineClient({
      onStatus(next) {
        if (status === next) return;
        status = next;
        listeners.forEach((notify) => notify());
      },
    });
    const updateVisibility = () => engine.setPaused(document.visibilityState === "hidden");
    document.addEventListener("visibilitychange", updateVisibility);
    updateVisibility();
    client = engine;
  }
  return client;
}

export function subscribeEngine(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}

export const getEngineStatus = () => status;
export const getInitialEngineStatus = () => "idle" as const;
