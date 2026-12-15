import { describe, expect, spyOn, test } from 'bun:test';
import { createApiApp } from './api-app';
import type { TaskService } from './task-service';

const TASK_ID = '3c118ac1-b69d-4773-a4c2-ab6f072e7557';
const DEVICE_ID = '67937442-41bd-4a67-a16e-e1ce86c99568';

function createService(
  overrides: Partial<TaskService> = {},
): TaskService {
  return {
    start: async () => ({
      id: TASK_ID,
      status: 'created',
      streamUrl: 'wss://stream.example/device',
    }),
    listDevices: async () => [],
    retrieve: async () => ({
      id: TASK_ID,
      status: 'running',
      succeeded: null,
      steps: 1,
      output: null,
      finishedAt: null,
    }),
    mintStreamKey: async () => ({ key: 'fresh-key' }),
    cancel: async () => ({ cancelled: true }),
    ...overrides,
  };
}

function localRequest(app: ReturnType<typeof createApiApp>, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (!headers.has('Host')) headers.set('Host', 'localhost:3000');
  return app.request(path, { ...init, headers });
}

describe('API contracts', () => {
  test.each([
    { label: 'missing host', host: undefined, origin: undefined },
    { label: 'foreign host', host: 'attacker.example:3000', origin: undefined },
    { label: 'wrong port', host: 'localhost:4000', origin: undefined },
    { label: 'foreign origin', host: 'localhost:3000', origin: 'https://attacker.example' },
    { label: 'null origin', host: 'localhost:3000', origin: 'null' },
  ])('blocks $label on every API route', async ({ host, origin }) => {
    const app = createApiApp({ service: createService() });
    const headers = new Headers();
    if (host !== undefined) headers.set('Host', host);
    if (origin !== undefined) headers.set('Origin', origin);
    const responses = await Promise.all([
      app.request('/api/health', { headers }),
      app.request('/api/devices', { headers }),
      app.request('/api/runs', { method: 'POST', headers }),
      app.request(`/api/runs/${TASK_ID}`, { headers }),
      app.request(`/api/runs/${TASK_ID}/cancel`, { method: 'POST', headers }),
      app.request(`/api/runs/${TASK_ID}/stream-key`, { method: 'POST', headers }),
    ]);
    expect(responses.map((response) => response.status)).toEqual([403, 403, 403, 403, 403, 403]);
    expect(responses.map((response) => response.headers.get('Cache-Control')))
      .toEqual(['no-store', 'no-store', 'no-store', 'no-store', 'no-store', 'no-store']);
  });

  test.each([
    { host: 'localhost:3000', port: 3000 },
    { host: '127.0.0.1:3000', port: 3000 },
    { host: '[::1]:3000', port: 3000 },
    { host: 'localhost:4000', port: 4000 },
  ])('mints for a same-origin request at $host', async ({ host, port }) => {
    const tasks: string[] = [];
    const app = createApiApp({ port, service: createService({ mintStreamKey: async (id) => {
      tasks.push(id);
      return { key: 'fresh-key', keyId: 'private-id', expiresAt: '2026-12-14T12:00:00Z' };
    } }) });
    const response = await app.request(`/api/runs/${TASK_ID}/stream-key`, {
      method: 'POST', headers: { Host: host, Origin: `http://${host}`, 'Content-Type': 'application/json' }, body: '{}',
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ key: 'fresh-key' });
    expect(tasks).toEqual([TASK_ID]);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  test('ignores a browser device override', async () => {
    const tasks: string[] = [];
    const app = createApiApp({ service: createService({ mintStreamKey: async (id) => {
      tasks.push(id); return { key: 'fresh-key' };
    } }) });
    const response = await localRequest(app, `/api/runs/${TASK_ID}/stream-key`, {
      method: 'POST', headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceId: DEVICE_ID }),
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ key: 'fresh-key' });
    expect(tasks).toEqual([TASK_ID]);
  });

  test.each([
    { label: 'foreign Origin', headers: new Headers({ Origin: 'https://attacker.example', 'Content-Type': 'application/json' }), status: 403 },
    { label: 'missing Origin', headers: new Headers({ 'Content-Type': 'application/json' }), status: 403 },
    { label: 'non-JSON Content-Type', headers: new Headers({ Origin: 'http://localhost:3000', 'Content-Type': 'text/plain' }), status: 400 },
  ])('refuses mint with $label', async ({ headers, status }) => {
    const tasks: string[] = [];
    const app = createApiApp({ service: createService({ mintStreamKey: async (id) => {
      tasks.push(id);
      return { key: 'must-not-mint' };
    } }) });
    const response = await localRequest(app, `/api/runs/${TASK_ID}/stream-key`, {
      method: 'POST', headers, body: '{}',
    });
    expect(response.status).toBe(status);
    expect(tasks).toEqual([]);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  test.each([401, 403, 409, 422, 503])('sanitizes mint errors and logs only status %s', async (status) => {
    const log = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const tasks: string[] = [];
      const app = createApiApp({ service: createService({ mintStreamKey: async (id) => {
        tasks.push(id);
        throw Object.assign(new Error('private upstream body'), { status });
      } }) });
      const response = await localRequest(app, `/api/runs/${TASK_ID}/stream-key`, {
        method: 'POST', headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' }, body: '{}',
      });
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({
        error: 'stream_key_unavailable', message: 'The stream is unavailable. Try again or start a new local run.',
      });
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(tasks).toEqual([TASK_ID]);
      expect(log.mock.calls).toEqual([['stream key mint failed', status]]);
    } finally { log.mockRestore(); }
  });

  test('reports a missing server API key without leaking a secret', async () => {
    const app = createApiApp({ service: null });
    const response = await localRequest(app, '/api/devices');

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: 'missing_api_key',
      message: 'Set MOBILERUN_API_KEY on the server.',
    });
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  test('rejects privileged SDK fields before starting a task', async () => {
    let startCalled = false;
    const app = createApiApp({
      service: createService({
        start: async () => {
          startCalled = true;
          throw new Error('must not run');
        },
      }),
    });
    const response = await localRequest(app, '/api/runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        task: 'Open Settings',
        deviceId: DEVICE_ID,
        maxSteps: 30,
        credentials: [{ packageName: 'example', credentialNames: ['password'] }],
      }),
    });

    expect(response.status).toBe(400);
    expect(startCalled).toBe(false);
  });

  test('rejects malformed JSON without throwing', async () => {
    const app = createApiApp({ service: createService() });
    const response = await localRequest(app, '/api/runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{',
    });

    expect(response.status).toBe(400);
  });

  test('rejects invalid task IDs before calling the service', async () => {
    let retrieveCalled = false;
    const app = createApiApp({
      service: createService({
        retrieve: async () => {
          retrieveCalled = true;
          throw new Error('must not run');
        },
      }),
    });

    const response = await localRequest(app, '/api/runs/not-a-uuid');

    expect(response.status).toBe(400);
    expect(retrieveCalled).toBe(false);
  });

  test('maps an already-terminal cancellation to a safe 409 response', async () => {
    const consoleError = spyOn(console, 'error').mockImplementation(() => {});
    const app = createApiApp({
      service: createService({
        cancel: async () => {
          throw Object.assign(new Error('upstream detail'), { status: 409 });
        },
      }),
    });

    const response = await localRequest(app, `/api/runs/${TASK_ID}/cancel`, {
      method: 'POST',
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'task_already_terminal',
      message: 'The task already reached a terminal state.',
    });
    consoleError.mockRestore();
  });
});
