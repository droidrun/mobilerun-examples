import { describe, expect, test } from 'bun:test';
import { createRunSessionStore, type StreamSession } from './run-session-store';

const SESSION = {
  deviceId: '67937442-41bd-4a67-a16e-e1ce86c99568',
  streamUrl: 'wss://stream.example/device',
};

describe('run session store', () => {
  test('expires sessions after the configured TTL', () => {
    let now = 1_000;
    const store = createRunSessionStore({ ttlMs: 100, now: () => now });
    store.set('task-1', SESSION);

    expect(store.get('task-1')).toEqual(SESSION);
    now = 1_100;
    expect(store.get('task-1')).toBeUndefined();
  });

  test('evicts the oldest entry at the size limit', () => {
    const store = createRunSessionStore({ maxEntries: 2 });
    store.set('task-1', SESSION);
    store.set('task-2', SESSION);
    store.set('task-3', SESSION);

    expect(store.get('task-1')).toBeUndefined();
    expect(store.get('task-2')).toEqual(SESSION);
    expect(store.get('task-3')).toEqual(SESSION);
  });

  test('drops a legacy device token from a pre-upgrade cache entry', () => {
    const preUpgradeEntry = {
      streamUrl: SESSION.streamUrl,
      streamToken: 'legacy-device-token',
    };
    const store = createRunSessionStore();
    store.set('task-1', preUpgradeEntry as unknown as StreamSession);

    const session = store.get('task-1');

    expect(session?.streamUrl).toBe(SESSION.streamUrl);
    expect(Object.keys(session ?? {})).not.toContain('streamToken');
    expect(JSON.stringify(session)).not.toContain('legacy-device-token');
  });
});
