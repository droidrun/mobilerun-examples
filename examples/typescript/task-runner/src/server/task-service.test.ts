import { describe, expect, spyOn, test } from 'bun:test';
import type { DeviceRetrieveResponse } from '@mobilerun/sdk/resources/devices/devices';
import type { TaskGetStatusResponse, TaskRunResponse } from '@mobilerun/sdk/resources/tasks/tasks';
import { taskStatusSchema } from '@/shared/contracts';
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
  return createTaskService(createDeps(overrides));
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
    const service = createTaskService(createDeps({
      stopTask: async (taskId) => {
        cancelled.push(taskId);
        return { cancelled: true };
      },
    }));

    await expect(service.cancel(TASK_ID)).resolves.toEqual({ cancelled: true });
    expect(cancelled).toEqual([TASK_ID]);
  });

  test('passes cancellation failures through unchanged', async () => {
    const stopError = new Error('Stop temporarily unavailable');
    const service = createService({
      stopTask: async () => { throw stopError; },
    });
    await expect(service.cancel(TASK_ID)).rejects.toBe(stopError);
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

  test('mints separate keys for concurrent attempts using the retrieved task device', async () => {
    const devices: string[] = [];
    const tasks: string[] = [];
    const service = createService({
      retrieveTask: async (id) => {
        tasks.push(id);
        return { task: { deviceId: DEVICE_ID, status: 'running' } };
      },
      mintStreamKey: async (id) => {
        devices.push(id);
        return { key: `fresh-${devices.length}` };
      },
    });
    expect(await Promise.all([service.mintStreamKey(TASK_ID), service.mintStreamKey(TASK_ID)]))
      .toEqual([{ key: 'fresh-1' }, { key: 'fresh-2' }]);
    expect(tasks).toEqual([TASK_ID, TASK_ID]);
    expect(devices).toEqual([DEVICE_ID, DEVICE_ID]);
  });

  test.each([
    { label: 'completed', task: { deviceId: DEVICE_ID, status: 'completed' as const } },
    { label: 'failed', task: { deviceId: DEVICE_ID, status: 'failed' as const } },
    { label: 'cancelled', task: { deviceId: DEVICE_ID, status: 'cancelled' as const } },
    { label: 'without device', task: { status: 'running' as const } },
  ])('refuses a task $label before minting', async ({ task }) => {
    const minted: string[] = [];
    const service = createService({
      retrieveTask: async () => ({ task }),
      mintStreamKey: async (id) => { minted.push(id); return { key: 'must-not-mint' }; },
    });
    await expect(service.mintStreamKey(TASK_ID)).rejects.toMatchObject({ status: 409 });
    expect(minted).toEqual([]);
  });

  test('omits stream metadata when polling a terminal task', async () => {
    const service = createService({
      retrieveTask: async () => ({ task: { deviceId: DEVICE_ID, status: 'cancelled' } }),
    });
    expect((await service.retrieve(TASK_ID)).streamUrl).toBeUndefined();
  });

  test('rejects blank keys instead of exposing credentials', async () => {
    const service = createService({ mintStreamKey: async () => ({ key: '  ' }) });
    await service.start({ task: 'Open Settings', deviceId: DEVICE_ID, maxSteps: 30 });
    await expect(service.mintStreamKey(TASK_ID)).rejects.toThrow();
  });

});
