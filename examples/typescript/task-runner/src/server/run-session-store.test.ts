import { describe, expect, test } from 'bun:test';
import { createRunSessionStore } from './run-session-store';

const BINDING = {
  bindingId: 'binding-1',
  streamUrl: 'wss://stream.example/device',
  deviceId: '67937442-41bd-4a67-a16e-e1ce86c99568',
};

describe('run session store', () => {
  test('expires bindings after the configured TTL', () => {
    let now = 1_000;
    const store = createRunSessionStore({ ttlMs: 100, now: () => now });
    store.set('task-1', BINDING);

    expect(store.get('task-1')).toEqual(BINDING);
    now = 1_100;
    expect(store.get('task-1')).toBeUndefined();
  });

  test('evicts the oldest entry at the size limit', () => {
    const store = createRunSessionStore({ maxEntries: 2 });
    store.set('task-1', BINDING);
    store.set('task-2', BINDING);
    store.set('task-3', BINDING);

    expect(store.get('task-1')).toBeUndefined();
    expect(store.get('task-2')).toEqual(BINDING);
    expect(store.get('task-3')).toEqual(BINDING);
  });
});
