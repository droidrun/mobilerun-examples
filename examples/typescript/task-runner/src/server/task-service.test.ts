import { describe, expect, spyOn, test } from 'bun:test';
import type { DeviceRetrieveResponse } from '@mobilerun/sdk/resources/devices/devices';
import type { TaskGetStatusResponse, TaskRunResponse } from '@mobilerun/sdk/resources/tasks/tasks';
import { taskStatusSchema } from '@/shared/contracts';
import { createRunSessionStore, type RunSessionStore } from './run-session-store';
import {
  createTaskService,
  type TaskServiceDeps,
} from './task-service';

const TASK_ID = '3c118ac1-b69d-4773-a4c2-ab6f072e7557';
const DEVICE_ID = '67937442-41bd-4a67-a16e-e1ce86c99568';

function createDeps(
  overrides: Partial<TaskServiceDeps> = {},
): TaskServiceDeps {
  return {
    runTask: async () => ({
      id: TASK_ID,
      status: 'created',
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
    mintStreamKey: async () => ({ key: 'fresh-key' }),
    stopTask: async () => ({ cancelled: true }),
    ...overrides,
  };
}

function createService(overrides: Partial<TaskServiceDeps> = {}) {
  return createTaskService(createDeps(overrides), createRunSessionStore());
}

describe('task service', () => {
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
    const sessions = createRunSessionStore();
    sessions.set(TASK_ID, { bindingId: 'binding-1', deviceId: DEVICE_ID });
    const service = createTaskService(createDeps({
      stopTask: async (taskId) => {
        cancelled.push(taskId);
        return { cancelled: true };
      },
    }), sessions);

    await expect(service.cancel(TASK_ID)).resolves.toEqual({ cancelled: true });
    expect(cancelled).toEqual([TASK_ID]);
    expect(sessions.get(TASK_ID)).toBeUndefined();
  });

  test('mints with a copying store', async () => {
    const backing = createRunSessionStore();
    const sessions: RunSessionStore = {
      ...backing,
      get: (taskId) => structuredClone(backing.get(taskId)),
    };
    const service = createTaskService(createDeps(), sessions);
    await service.start({ task: 'Open Settings', deviceId: DEVICE_ID, maxSteps: 30 });
    expect(sessions.get(TASK_ID)?.streamUrl).toBe('wss://stream.example/device');
    expect(await service.mintStreamKey(TASK_ID)).toEqual({ key: 'fresh-key' });
  });

  test('refuses a binding replaced during mint', async () => {
    const sessions = createRunSessionStore();
    const mintStarted = Promise.withResolvers<void>();
    const mintResult = Promise.withResolvers<{ key: string }>();
    const pendingService = createTaskService(createDeps({
      mintStreamKey: () => { mintStarted.resolve(); return mintResult.promise; },
    }), sessions);
    await pendingService.start({ task: 'Open Settings', deviceId: DEVICE_ID, maxSteps: 30 });
    const pending = pendingService.mintStreamKey(TASK_ID);
    await mintStarted.promise;
    const replacement = { bindingId: 'replacement', deviceId: DEVICE_ID };
    sessions.set(TASK_ID, replacement);
    mintResult.resolve({ key: 'stale-key' });
    await expect(pending).rejects.toThrow('Start a new local run');
    expect(sessions.get(TASK_ID)).toEqual(replacement);
  });

  test('restores a binding after cancellation fails so mint can retry', async () => {
    const sessions = createRunSessionStore();
    const stopError = new Error('Stop temporarily unavailable');
    const service = createTaskService(createDeps({
      stopTask: async () => { throw stopError; },
    }), sessions);
    await service.start({ task: 'Open Settings', deviceId: DEVICE_ID, maxSteps: 30 });
    const binding = sessions.get(TASK_ID);
    await expect(service.cancel(TASK_ID)).rejects.toBe(stopError);
    expect(sessions.get(TASK_ID)).toEqual(binding);
    expect(await service.mintStreamKey(TASK_ID)).toEqual({ key: 'fresh-key' });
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

  test.each([
    { label: 'new', device: { streamUrl: 'wss://stream.example/device' } satisfies Pick<DeviceRetrieveResponse, 'streamUrl'>, run: { id: TASK_ID, status: 'created' as const } satisfies TaskRunResponse },
    // Historical API responses: both deprecated fields must be ignored.
    { label: 'old', device: { streamUrl: 'wss://stream.example/device', streamToken: 'obsolete' } satisfies Pick<DeviceRetrieveResponse, 'streamUrl' | 'streamToken'>, run: { id: TASK_ID, status: 'created' as const, streamUrl: 'wss://wrong.example/task' } satisfies TaskRunResponse },
  ])('returns device metadata only for $label responses', async ({ device, run }) => {
    const minted: string[] = [];
    const service = createService({
      runTask: async () => run,
      retrieveDevice: async () => device,
      mintStreamKey: async (id) => { minted.push(id); return { key: 'unused' }; },
    });
    expect(await service.start({ task: 'Open Settings', deviceId: DEVICE_ID, maxSteps: 30 }))
      .toEqual({ id: TASK_ID, status: 'created', streamUrl: 'wss://stream.example/device' });
    expect(await service.retrieve(TASK_ID)).toEqual({
      id: TASK_ID, status: 'running', succeeded: null, steps: 3,
      output: null, finishedAt: null, streamUrl: 'wss://stream.example/device',
    });
    expect(minted).toEqual([]);
  });

  test('refreshes delayed device metadata after a temporary failure', async () => {
    let lookup = async (): Promise<Pick<DeviceRetrieveResponse, 'streamUrl'>> => {
      throw new Error('Device metadata is temporarily unavailable');
    };
    const devices: string[] = [];
    const service = createService({
      runTask: async () => ({ id: TASK_ID, status: 'created', streamUrl: 'wss://wrong.example/task' } satisfies TaskRunResponse),
      retrieveDevice: async (id) => { devices.push(id); return lookup(); },
    });
    expect(await service.start({ task: 'Open Settings', deviceId: DEVICE_ID, maxSteps: 30 }))
      .toEqual({ id: TASK_ID, status: 'created' });
    lookup = async () => ({ streamUrl: 'wss://stream.example/device' });
    expect((await service.retrieve(TASK_ID)).streamUrl).toBe('wss://stream.example/device');
    expect(devices).toEqual([DEVICE_ID, DEVICE_ID]);
  });

  test('polling an unknown run cannot create a stream binding', async () => {
    const sessions = createRunSessionStore();
    const service = createTaskService(createDeps(), sessions);
    expect(await service.retrieve(TASK_ID)).toEqual({
      id: TASK_ID, status: 'running', succeeded: null, steps: 3, output: null, finishedAt: null,
    });
    expect(sessions.get(TASK_ID)).toBeUndefined();
    await expect(service.mintStreamKey(TASK_ID)).rejects.toThrow();
  });

  test('mints separate keys for concurrent connection attempts on the selected device', async () => {
    const devices: string[] = [];
    const sessions = createRunSessionStore();
    const service = createTaskService(createDeps({ mintStreamKey: async (id) => {
      devices.push(id);
      return { key: `fresh-${devices.length}` };
    } }), sessions);
    await service.start({ task: 'Open Settings', deviceId: DEVICE_ID, maxSteps: 30 });
    expect(await Promise.all([service.mintStreamKey(TASK_ID), service.mintStreamKey(TASK_ID)]))
      .toEqual([{ key: 'fresh-1' }, { key: 'fresh-2' }]);
    expect(devices).toEqual([DEVICE_ID, DEVICE_ID]);
    expect(sessions.get(TASK_ID)).toEqual({ bindingId: expect.any(String), deviceId: DEVICE_ID, streamUrl: 'wss://stream.example/device' });
  });

  test.each([
    { label: 'terminal', task: { deviceId: DEVICE_ID, status: 'completed' as const } },
    { label: 'mismatched device', task: { deviceId: '4fc4bc67-8d14-4d24-8727-ff9b1df09cb2', status: 'running' as const } },
  ])('refuses $label runs before minting and removes their binding', async ({ task }) => {
    const minted: string[] = [];
    const sessions = createRunSessionStore();
    const service = createTaskService(createDeps({
      retrieveTask: async () => ({ task }),
      mintStreamKey: async (id) => { minted.push(id); return { key: 'must-not-mint' }; },
    }), sessions);
    await service.start({ task: 'Open Settings', deviceId: DEVICE_ID, maxSteps: 30 });
    await expect(service.mintStreamKey(TASK_ID)).rejects.toThrow();
    expect(minted).toEqual([]);
    expect(sessions.get(TASK_ID)).toBeUndefined();
    expect((await service.retrieve(TASK_ID)).streamUrl).toBeUndefined();
  });

  test('clears terminal bindings when polling before another connection', async () => {
    const sessions = createRunSessionStore();
    const service = createTaskService(createDeps({ retrieveTask: async () => ({ task: {
      deviceId: DEVICE_ID, status: 'cancelled',
    } }) }), sessions);
    await service.start({ task: 'Open Settings', deviceId: DEVICE_ID, maxSteps: 30 });
    expect((await service.retrieve(TASK_ID)).streamUrl).toBeUndefined();
    expect(sessions.get(TASK_ID)).toBeUndefined();
  });

  test('polls without a device URL expire at the original binding deadline', async () => {
    let now = 0;
    const sessions = createRunSessionStore({ ttlMs: 100, now: () => now });
    const service = createTaskService(createDeps({ retrieveDevice: async () => ({}) }), sessions);
    await service.start({ task: 'Open Settings', deviceId: DEVICE_ID, maxSteps: 30 });
    now = 50;
    expect((await service.retrieve(TASK_ID)).streamUrl).toBeUndefined();
    now = 99;
    expect((await service.retrieve(TASK_ID)).streamUrl).toBeUndefined();
    now = 100;
    expect((await service.retrieve(TASK_ID)).streamUrl).toBeUndefined();
    expect(sessions.get(TASK_ID)).toBeUndefined();
    await expect(service.mintStreamKey(TASK_ID)).rejects.toThrow('Start a new local run');
  });

  test('expired bindings stay expired through polls and require a new run', async () => {
    let now = 0;
    const service = createTaskService(createDeps(), createRunSessionStore({ ttlMs: 100, now: () => now }));
    await service.start({ task: 'Open Settings', deviceId: DEVICE_ID, maxSteps: 30 });
    now = 100;
    expect((await service.retrieve(TASK_ID)).streamUrl).toBeUndefined();
    await expect(service.mintStreamKey(TASK_ID)).rejects.toThrow();
    await service.start({ task: 'Open Settings', deviceId: DEVICE_ID, maxSteps: 30 });
    expect(await service.mintStreamKey(TASK_ID)).toEqual({ key: 'fresh-key' });
  });

  test.each(['cancel', 'terminal', 'expiry'] as const)('discards a key when %s happens during mint', async (ending) => {
    let now = 0;
    let taskStatus: 'running' | 'completed' = 'running';
    const started = Promise.withResolvers<void>();
    const minted = Promise.withResolvers<{ key: string }>();
    const service = createTaskService(createDeps({
      retrieveTask: async () => ({ task: { deviceId: DEVICE_ID, status: taskStatus } }),
      mintStreamKey: () => { started.resolve(); return minted.promise; },
    }), createRunSessionStore({ ttlMs: 100, now: () => now }));
    await service.start({ task: 'Open Settings', deviceId: DEVICE_ID, maxSteps: 30 });
    const pending = service.mintStreamKey(TASK_ID);
    await started.promise;
    const end = {
      cancel: () => service.cancel(TASK_ID),
      terminal: () => { taskStatus = 'completed'; },
      expiry: () => { now = 100; },
    };
    await end[ending]();
    minted.resolve({ key: 'late-key' });
    await expect(pending).rejects.toThrow('Start a new local run');
  });

  test('rejects blank keys instead of exposing credentials', async () => {
    const service = createService({ mintStreamKey: async () => ({ key: '  ' }) });
    await service.start({ task: 'Open Settings', deviceId: DEVICE_ID, maxSteps: 30 });
    await expect(service.mintStreamKey(TASK_ID)).rejects.toThrow();
  });

});
