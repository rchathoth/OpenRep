import { analysisPolicy } from "./analysis-policy.ts";
import { browserSettings } from "./engine/settings.ts";

export type StoredAnalysis = string | string[];
export interface AnalysisStore {
  read(key: string): Promise<unknown>;
  write(key: string, value: StoredAnalysis): Promise<void>;
}

const STORE = "positions";
const LIMIT = 4096;
let connection: Promise<IDBDatabase> | undefined;

function database() {
  if (!connection) {
    connection = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("openrep.analysis", 1);
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore(STORE);
        store.createIndex("saved", "saved");
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("Analysis database blocked"));
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); connection = undefined; };
        db.onclose = () => { connection = undefined; };
        resolve(db);
      };
    });
  }
  return connection;
}

// A blocked or slow disk must not hold up a live search.
async function lookup(key: string) {
  const db = await database();
  return new Promise<unknown>((resolve, reject) => {
    const tx = db.transaction(STORE);
    const request = tx.objectStore(STORE).get(key);
    request.onsuccess = () => resolve(request.result?.value);
    tx.onabort = () => reject(tx.error);
  });
}

export function browserAnalysisStore(): AnalysisStore {
  const policy = analysisPolicy(browserSettings());
  return {
    async read(key) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          lookup(`${policy}|${key}`),
          new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 80); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    async write(key, value) {
      const db = await database();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE, "readwrite");
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        const store = tx.objectStore(STORE);
        store.put({ saved: Date.now(), value }, `${policy}|${key}`);
        const count = store.count();
        count.onsuccess = () => {
          if (count.result <= LIMIT) return;
          const oldest = store.index("saved").getAllKeys(undefined, 128);
          oldest.onsuccess = () => oldest.result.forEach(id => store.delete(id));
        };
      });
    },
  };
}
