import { ENGINE_SCRIPT, defaultSettings } from "./engine/settings.ts";
import type { EngineSettings } from "./engine/types.ts";

// Bump this revision if validation, reply filtering or the storage format changes.
export function analysisPolicy(settings: EngineSettings = defaultSettings()) {
  const { movetime, threads, hashMb, depth } = settings;
  return [ENGINE_SCRIPT, "v1-pv1-pv5-100cp", movetime, threads, hashMb, depth ?? "auto"].join(":");
}
