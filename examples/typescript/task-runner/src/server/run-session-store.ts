export type RunBinding = {
  bindingId: string;
  deviceId: string;
  streamUrl?: string;
};

export interface RunSessionStore {
  get: (taskId: string) => RunBinding | undefined;
  set: (taskId: string, binding: RunBinding) => void;
  delete: (taskId: string) => void;
}

type StoredBinding = {
  binding: RunBinding;
  expiresAt: number;
};

type RunSessionStoreOptions = {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
};

const DEFAULT_TTL_MS = 30 * 60 * 1_000;
const DEFAULT_MAX_ENTRIES = 1_000;

export function createRunSessionStore({
  ttlMs = DEFAULT_TTL_MS,
  maxEntries = DEFAULT_MAX_ENTRIES,
  now = Date.now,
}: RunSessionStoreOptions = {}): RunSessionStore {
  const entries = new Map<string, StoredBinding>();

  const pruneExpired = () => {
    const currentTime = now();
    for (const [taskId, entry] of entries) {
      if (entry.expiresAt <= currentTime) entries.delete(taskId);
    }
  };

  return {
    get(taskId) {
      const entry = entries.get(taskId);
      if (!entry) return undefined;
      if (entry.expiresAt <= now()) {
        entries.delete(taskId);
        return undefined;
      }
      return entry.binding;
    },
    set(taskId, binding) {
      pruneExpired();
      if (!entries.has(taskId) && entries.size >= maxEntries) {
        const oldestTaskId = entries.keys().next().value;
        if (oldestTaskId) entries.delete(oldestTaskId);
      }
      entries.set(taskId, {
        binding,
        expiresAt: now() + ttlMs,
      });
    },
    delete(taskId) {
      entries.delete(taskId);
    },
  };
}
