import { describe, expect, test } from 'bun:test';
import { createRunSessionStore } from './run-session-store';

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
});
