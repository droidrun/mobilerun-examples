import { describe, expect, spyOn, test } from 'bun:test';
import { MobilerunSDK } from '@mobilerun/sdk';
import type { TaskGetStatusResponse } from '@mobilerun/sdk/resources/tasks/tasks';
import { taskStatusSchema } from '@/shared/contracts';
import { createMobilerunTaskDeps } from './mobilerun-adapter';
import { createRunSessionStore } from './run-session-store';
import {
  createTaskService,
  StreamUnavailableError,
  type TaskServiceDeps,
} from './task-service';

const TASK_ID = '3c118ac1-b69d-4773-a4c2-ab6f072e7557';
const DEVICE_ID = '67937442-41bd-4a67-a16e-e1ce86c99568';

function createDeps(
  overrides: Partial<TaskServiceDeps> = {},
): TaskServiceDeps {
  let mintCount = 0;
  return {
    runTask: async () => ({
      id: TASK_ID,
      status: 'created',
      streamUrl: 'wss://stream.example/device',
    }),
    listDevices: async () => [
      {
        id: DEVICE_ID,
        name: 'Example device',
        state: 'ready',
        type: 'dedicated_premium_device',
      },
    ],
    retrieveTask: async () => ({
      task: {
        id: TASK_ID,
        deviceId: DEVICE_ID,
        status: 'running',
        succeeded: null,
        steps: 3,
        output: null,
        finishedAt: null,
      },
    }),
    retrieveDevice: async () => ({
      streamUrl: 'wss://stream.example/device',
    }),
    mintStreamKey: async () => {
      mintCount += 1;
      return `fresh-key-${mintCount}`;
    },
    stopTask: async () => ({ cancelled: true }),
    ...overrides,
  };
}

function createService(overrides: Partial<TaskServiceDeps> = {}) {
  return createTaskService(createDeps(overrides), createRunSessionStore());
}

describe('task service', () => {
  test('starts a task and returns the stream URL without minting a key', async () => {
    const minted: Array<string> = [];
    const result = await createService({
      mintStreamKey: async (deviceId) => {
        minted.push(deviceId);
        return 'must-not-mint';
      },
    }).start({
      task: 'Open Settings',
      deviceId: DEVICE_ID,
      maxSteps: 30,
    });

    expect(result).toEqual({
      id: TASK_ID,
      status: 'created',
      streamUrl: 'wss://stream.example/device',
    });
    expect(minted).toEqual([]);
  });

  test('returns a narrow task view without SDK-only fields', async () => {
    const task = await createService().retrieve(TASK_ID);

    expect(task).toEqual({
      id: TASK_ID,
      status: 'running',
      succeeded: null,
      steps: 3,
      output: null,
      finishedAt: null,
      streamUrl: 'wss://stream.example/device',
    });
    expect('userId' in task).toBe(false);
    expect('trajectory' in task).toBe(false);
  });

  test('polling never mints and ignores a legacy device token', async () => {
    const minted: Array<string> = [];
    const legacyDevice = {
      streamUrl: 'wss://stream.example/device',
      streamToken: 'legacy-device-token',
    };
    const service = createService({
      retrieveDevice: async () => legacyDevice,
      mintStreamKey: async (deviceId) => {
        minted.push(deviceId);
        return 'must-not-mint';
      },
    });

    const first = await service.retrieve(TASK_ID);
    const second = await service.retrieve(TASK_ID);

    expect(JSON.stringify([first, second])).not.toContain('legacy-device-token');
    expect('streamToken' in first).toBe(false);
    expect(minted).toEqual([]);
  });

  test('keeps task status when the stream URL lookup fails', async () => {
    const service = createService({
      retrieveDevice: async () => {
        throw new Error('temporary device lookup failure');
      },
    });

    const task = await service.retrieve(TASK_ID);

    expect(task.status).toBe('running');
    expect(task.steps).toBe(3);
    expect(task.streamUrl).toBeUndefined();
  });

  test('does not look up or expose a stream for terminal tasks', async () => {
    let deviceCalls = 0;
    const service = createService({
      retrieveTask: async () => ({
        task: {
          id: TASK_ID,
          deviceId: DEVICE_ID,
          status: 'completed',
          succeeded: true,
        },
      }),
      retrieveDevice: async () => {
        deviceCalls += 1;
        return { streamUrl: 'wss://stream.example/device' };
      },
    });

    const task = await service.retrieve(TASK_ID);

    expect(task.status).toBe('completed');
    expect(task.streamUrl).toBeUndefined();
    expect(deviceCalls).toBe(0);
  });

  test('mints a fresh key for every connection of a running task', async () => {
    const minted: Array<string> = [];
    let counter = 0;
    const service = createService({
      mintStreamKey: async (deviceId) => {
        minted.push(deviceId);
        counter += 1;
        return `key-${counter}`;
      },
    });

    const first = await service.streamKey(TASK_ID);
    const second = await service.streamKey(TASK_ID);

    expect(first).toEqual({ streamToken: 'key-1' });
    expect(second).toEqual({ streamToken: 'key-2' });
    expect(minted).toEqual([DEVICE_ID, DEVICE_ID]);
  });

  test('mints for the device the task runs on, not a cached legacy entry', async () => {
    const sessions = createRunSessionStore();
    const legacyEntry = {
      deviceId: 'cached-other-device',
      streamUrl: 'wss://stream.example/old',
      streamToken: 'legacy-device-token',
    };
    sessions.set(TASK_ID, legacyEntry);
    const minted: Array<string> = [];
    const service = createTaskService(
      createDeps({
        mintStreamKey: async (deviceId) => {
          minted.push(deviceId);
          return 'fresh-key';
        },
      }),
      sessions,
    );

    await expect(service.streamKey(TASK_ID)).resolves.toEqual({
      streamToken: 'fresh-key',
    });
    expect(minted).toEqual([DEVICE_ID]);
  });

  test('falls back to the stored device when the task record has none', async () => {
    const sessions = createRunSessionStore();
    sessions.set(TASK_ID, {
      deviceId: DEVICE_ID,
      streamUrl: 'wss://stream.example/device',
    });
    const minted: Array<string> = [];
    const service = createTaskService(
      createDeps({
        retrieveTask: async () => ({ task: { id: TASK_ID, status: 'running' } }),
        mintStreamKey: async (deviceId) => {
          minted.push(deviceId);
          return 'fresh-key';
        },
      }),
      sessions,
    );

    await service.streamKey(TASK_ID);

    expect(minted).toEqual([DEVICE_ID]);
  });

  test('never mints without a device for the task', async () => {
    const minted: Array<string> = [];
    const service = createService({
      retrieveTask: async () => ({ task: { id: TASK_ID, status: 'running' } }),
      mintStreamKey: async (deviceId) => {
        minted.push(deviceId);
        return 'must-not-mint';
      },
    });

    await expect(service.streamKey(TASK_ID)).rejects.toBeInstanceOf(
      StreamUnavailableError,
    );
    expect(minted).toEqual([]);
  });

  test.each(['completed', 'failed', 'cancelled'] as const)(
    'never mints for a %s task and drops its stored session',
    async (status) => {
      const sessions = createRunSessionStore();
      sessions.set(TASK_ID, {
        deviceId: DEVICE_ID,
        streamUrl: 'wss://stream.example/device',
      });
      const minted: Array<string> = [];
      const service = createTaskService(
        createDeps({
          retrieveTask: async () => ({
            task: { id: TASK_ID, deviceId: DEVICE_ID, status },
          }),
          mintStreamKey: async (deviceId) => {
            minted.push(deviceId);
            return 'must-not-mint';
          },
        }),
        sessions,
      );

      await expect(service.streamKey(TASK_ID)).rejects.toBeInstanceOf(
        StreamUnavailableError,
      );
      expect(minted).toEqual([]);
      expect(sessions.get(TASK_ID)).toBeUndefined();
    },
  );

  test('never mints when the task lookup fails', async () => {
    const minted: Array<string> = [];
    const service = createService({
      retrieveTask: async () => {
        throw Object.assign(new Error('not found'), { status: 404 });
      },
      mintStreamKey: async (deviceId) => {
        minted.push(deviceId);
        return 'must-not-mint';
      },
    });

    await expect(service.streamKey(TASK_ID)).rejects.toMatchObject({ status: 404 });
    expect(minted).toEqual([]);
  });

  test.each(['', undefined])('lists devices with name %p', async (name) => {
    const service = createService({
      listDevices: async () => [{
        id: DEVICE_ID,
        ...(name === undefined ? {} : { name }),
        state: 'ready',
        type: 'dedicated_premium_device',
      }],
    });

    expect(await service.listDevices()).toEqual([{
      id: DEVICE_ID,
      name: '',
      state: 'ready',
      type: 'dedicated_premium_device',
    }]);
  });

  test('warns once per invalid device id and skips invalid records', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const service = createService({
        listDevices: async () => [
          { name: 'Missing id', state: 'ready', type: 'dedicated_premium_device' },
          { id: 'incomplete', name: 'Missing state' },
        ],
      });

      expect(await service.listDevices()).toEqual([]);
      expect(await service.listDevices()).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith('Skipping invalid device', {
        deviceId: '<missing>', paths: ['id'],
      });
      expect(warn).toHaveBeenCalledWith('Skipping invalid device', {
        deviceId: 'incomplete', paths: ['state', 'type'],
      });
    } finally {
      warn.mockRestore();
    }
  });

  test('passes cancellation to the SDK adapter', async () => {
    const cancelled: Array<string> = [];
    const service = createService({
      stopTask: async (taskId) => {
        cancelled.push(taskId);
        return { cancelled: true };
      },
    });

    await expect(service.cancel(TASK_ID)).resolves.toEqual({ cancelled: true });
    expect(cancelled).toEqual([TASK_ID]);
  });

  test('parses every SDK task status and rejects unsupported statuses', () => {
    const statuses = {
      prepared: true,
      queued: true,
      created: true,
      running: true,
      cancelling: true,
      completed: true,
      failed: true,
      cancelled: true,
    } satisfies Record<TaskGetStatusResponse['status'], true>;
    expect(Object.keys(statuses)).toEqual(taskStatusSchema.options);
    for (const status of Object.keys(statuses)) {
      expect(status).toBe(taskStatusSchema.parse(status));
    }
    expect(taskStatusSchema.safeParse('paused').success).toBe(false);
  });
});

type Recorded = { method: string; path: string; body: unknown };

function createAdapterDeps(respond: (request: Recorded) => unknown) {
  const requests: Array<Recorded> = [];
  const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const recorded = {
      method: init?.method ?? 'GET',
      path: url.pathname,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    requests.push(recorded);
    return Response.json(respond(recorded));
  };
  const sdk = new MobilerunSDK({
    apiKey: 'test-key-not-a-secret',
    baseURL: 'https://api.example/v1',
    fetch: fakeFetch as typeof fetch,
    maxRetries: 0,
  });
  return { deps: createMobilerunTaskDeps(sdk), requests };
}

describe('mobilerun adapter', () => {
  test('mints a stream key for exactly the given device', async () => {
    const { deps, requests } = createAdapterDeps(() => ({
      key: 'fresh-key',
      keyId: 'key-id',
      expiresAt: '2026-12-04T12:00:00.000Z',
    }));

    const key = await deps.mintStreamKey(DEVICE_ID);

    expect(key).toBe('fresh-key');
    expect(requests).toEqual([
      {
        method: 'POST',
        path: '/v1/identity/stream-keys',
        body: { deviceId: DEVICE_ID },
      },
    ]);
  });

  test('device lookup returns the stream URL and drops a legacy device token', async () => {
    const { deps } = createAdapterDeps(() => ({
      id: DEVICE_ID,
      streamUrl: 'wss://stream.example/device',
      streamToken: 'legacy-device-token',
    }));

    const device = await deps.retrieveDevice(DEVICE_ID);

    expect(device).toEqual({ streamUrl: 'wss://stream.example/device' });
  });
});
