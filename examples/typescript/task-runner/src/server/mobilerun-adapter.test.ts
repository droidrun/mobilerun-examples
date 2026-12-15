import { describe, expect, test } from 'bun:test';
import { MobilerunSDK } from '@mobilerun/sdk';
import type { DeviceRetrieveResponse } from '@mobilerun/sdk/resources/devices/devices';
import type { TaskRunResponse } from '@mobilerun/sdk/resources/tasks/tasks';
import type { StreamTokenCreateResponse } from '@mobilerun/sdk/resources/stream-tokens';
import { createMobilerunTaskDeps } from './mobilerun-adapter';

const DEVICE_ID = '67937442-41bd-4a67-a16e-e1ce86c99568';
const TASK_ID = '3c118ac1-b69d-4773-a4c2-ab6f072e7557';
const DEVICE = {
  id: DEVICE_ID, activeTaskId: TASK_ID, assignedAt: null,
  createdAt: '2026-12-14T12:00:00Z', updatedAt: '2026-12-14T12:00:00Z',
  name: 'Example device', platform: 'android', state: 'ready', stateMessage: '',
  streamUrl: 'wss://stream.example/device', taskCount: 1, terminatesAt: null, type: 'dedicated_premium_device',
} satisfies DeviceRetrieveResponse;

function sdkWithResponse(body: unknown) {
  return new MobilerunSDK({
    apiKey: 'test-only', baseURL: 'https://api.example/v1', logLevel: 'off',
    fetch: async () => Response.json(body),
  });
}

describe('Mobilerun adapter', () => {
  test.each([
    { label: 'new', device: DEVICE, task: { id: TASK_ID, status: 'created' } satisfies TaskRunResponse },
    // Historical API fixtures with deprecated fields still present.
    { label: 'old', device: { ...DEVICE, streamToken: 'obsolete' } satisfies DeviceRetrieveResponse,
      task: { id: TASK_ID, status: 'created', streamUrl: 'wss://wrong.example/task' } satisfies TaskRunResponse },
  ])('drops deprecated fields from $label SDK responses', async ({ device, task }) => {
    expect(await createMobilerunTaskDeps(sdkWithResponse(device)).retrieveDevice(DEVICE_ID))
      .toStrictEqual({ streamUrl: 'wss://stream.example/device' });
    expect(await createMobilerunTaskDeps(sdkWithResponse(task)).runTask({
      task: 'Open Settings', deviceId: DEVICE_ID, maxSteps: 30,
    })).toStrictEqual({ id: TASK_ID, status: 'created' });
  });

  test('mints for the selected device with local origin restrictions omitted', async () => {
    const requests: Array<{ path: string; method: string; body: unknown }> = [];
    const minted = { key: 'single-use-key', keyId: 'key-1', expiresAt: '2026-12-14T12:02:00Z' } satisfies StreamTokenCreateResponse;
    const sdk = new MobilerunSDK({
      apiKey: 'test-only', baseURL: 'https://api.example/v1', logLevel: 'off',
      fetch: async (input, init) => {
        requests.push({ path: String(input), method: init?.method ?? '', body: JSON.parse(String(init?.body)) });
        return Response.json(minted, { status: 201 });
      },
    });
    expect(await createMobilerunTaskDeps(sdk).mintStreamKey(DEVICE_ID)).toStrictEqual({ key: 'single-use-key' });
    expect(requests).toStrictEqual([{
      path: 'https://api.example/v1/identity/stream-keys', method: 'POST', body: { deviceId: DEVICE_ID, ttlSeconds: 120 },
    }]);
  });

  test('does not retry a refused mint', async () => {
    let attempts = 0;
    const sdk = new MobilerunSDK({
      apiKey: 'test-only', baseURL: 'https://api.example/v1', logLevel: 'off',
      fetch: async () => {
        attempts += 1;
        return Response.json({ error: 'unavailable' }, { status: 503, headers: { 'retry-after-ms': '1' } });
      },
    });
    await expect(createMobilerunTaskDeps(sdk).mintStreamKey(DEVICE_ID)).rejects.toThrow();
    expect(attempts).toBe(1);
  });
});
