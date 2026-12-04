import { describe, expect, spyOn, test } from 'bun:test';
import { createApiApp } from './api-app';
import { StreamUnavailableError, type TaskService } from './task-service';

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
    streamKey: async () => ({ streamToken: 'fresh-key' }),
    cancel: async () => ({ cancelled: true }),
    ...overrides,
  };
}

describe('API contracts', () => {
  test('reports a missing server API key without leaking a secret', async () => {
    const app = createApiApp({ service: null });
    const response = await app.request('/api/devices');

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
    const response = await app.request('/api/runs', {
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
    const response = await app.request('/api/runs', {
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

    const response = await app.request('/api/runs/not-a-uuid');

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

    const response = await app.request(`/api/runs/${TASK_ID}/cancel`, {
      method: 'POST',
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'task_already_terminal',
      message: 'The task already reached a terminal state.',
    });
    consoleError.mockRestore();
  });

  test('mints a stream key for the task in the path and ignores a body device', async () => {
    const requested: Array<string> = [];
    const app = createApiApp({
      service: createService({
        streamKey: async (...args) => {
          requested.push(...args);
          return { streamToken: 'fresh-key' };
        },
      }),
    });

    const response = await app.request(`/api/runs/${TASK_ID}/stream-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'other-device' }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ streamToken: 'fresh-key' });
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(requested).toEqual([TASK_ID]);
  });

  test('rejects an invalid task ID before minting', async () => {
    let mintCalled = false;
    const app = createApiApp({
      service: createService({
        streamKey: async () => {
          mintCalled = true;
          return { streamToken: 'must-not-mint' };
        },
      }),
    });

    const response = await app.request('/api/runs/not-a-uuid/stream-key', {
      method: 'POST',
    });

    expect(response.status).toBe(400);
    expect(mintCalled).toBe(false);
  });

  test('maps a task without a live stream to a safe 409 response', async () => {
    const consoleError = spyOn(console, 'error').mockImplementation(() => {});
    const app = createApiApp({
      service: createService({
        streamKey: async () => {
          throw new StreamUnavailableError();
        },
      }),
    });

    const response = await app.request(`/api/runs/${TASK_ID}/stream-key`, {
      method: 'POST',
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'stream_unavailable',
      message: 'The task has no live device stream.',
    });
    consoleError.mockRestore();
  });

  test('maps an upstream mint failure without leaking its detail', async () => {
    const consoleError = spyOn(console, 'error').mockImplementation(() => {});
    const app = createApiApp({
      service: createService({
        streamKey: async () => {
          throw Object.assign(new Error('upstream detail'), { status: 404 });
        },
      }),
    });

    const response = await app.request(`/api/runs/${TASK_ID}/stream-key`, {
      method: 'POST',
    });
    const body = JSON.stringify(await response.json());

    expect(response.status).toBe(404);
    expect(body).toContain('stream_key_failed');
    expect(body).not.toContain('upstream detail');
    consoleError.mockRestore();
  });

  test('polling a run never mints and drops a legacy device token', async () => {
    let mintCalls = 0;
    const legacyView = {
      id: TASK_ID,
      status: 'running',
      succeeded: null,
      steps: 1,
      output: null,
      finishedAt: null,
      streamUrl: 'wss://stream.example/device',
      streamToken: 'legacy-device-token',
    };
    const app = createApiApp({
      service: createService({
        retrieve: async () => legacyView as Awaited<ReturnType<TaskService['retrieve']>>,
        streamKey: async () => {
          mintCalls += 1;
          return { streamToken: 'must-not-mint' };
        },
      }),
    });

    const response = await app.request(`/api/runs/${TASK_ID}`);
    const body = JSON.stringify(await response.json());

    expect(response.status).toBe(200);
    expect(body).toContain('wss://stream.example/device');
    expect(body).not.toContain('legacy-device-token');
    expect(mintCalls).toBe(0);
  });
});
