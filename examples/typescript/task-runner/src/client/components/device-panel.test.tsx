import { afterEach, describe, expect, mock, test } from 'bun:test';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createInitialRunnerState, type RunnerState } from '@/client/runner-machine';

type StreamProps = { tokenProvider?: () => Promise<string>; streamToken?: string };

let streamProps: StreamProps = {};
const actualReact = await import('@mobilerun/react');
mock.module('@mobilerun/react', () => ({
  ...actualReact,
  DeviceStream: (props: StreamProps): ReactNode => {
    streamProps = props;
    return null;
  },
}));
const { DevicePanel } = await import('./device-panel');

const RUN_ONE = '3c118ac1-b69d-4773-a4c2-ab6f072e7557';
const RUN_TWO = '9d2b6e1c-7f55-4c0e-8a3e-6a1f0c0e2b11';
const realFetch = globalThis.fetch;

type Request = { path: string; method: string | undefined; body: unknown; headers: unknown };

function fakeHttp(): Array<Request> {
  const requests: Array<Request> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      path: String(input),
      method: init?.method,
      body: init?.body,
      headers: init?.headers,
    });
    return Response.json({ streamToken: `fresh-key-${requests.length}` });
  }) as typeof fetch;
  return requests;
}

function legacyRunState(runId: string): RunnerState {
  const legacyFields = { streamToken: 'legacy-device-token' };
  return {
    ...createInitialRunnerState(),
    ...legacyFields,
    phase: 'active',
    runId,
    status: 'running',
    streamUrl: 'wss://stream.example/device',
  };
}

function renderPanel(runId: string): StreamProps {
  renderToStaticMarkup(<DevicePanel state={legacyRunState(runId)} />);
  return streamProps;
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('device panel stream provider', () => {
  test('mints a fresh key per call from the current run route', async () => {
    const requests = fakeHttp();
    const props = renderPanel(RUN_ONE);
    const provider = props.tokenProvider;

    const first = await provider?.();
    const second = await provider?.();

    expect(first).toBe('fresh-key-1');
    expect(second).toBe('fresh-key-2');
    expect(requests.map((request) => [request.path, request.method])).toEqual([
      [`/api/runs/${RUN_ONE}/stream-key`, 'POST'],
      [`/api/runs/${RUN_ONE}/stream-key`, 'POST'],
    ]);
    expect(requests.every((request) => request.body === undefined)).toBe(true);
    expect(JSON.stringify(requests)).not.toContain('legacy-device-token');
    expect(props.streamToken).toBeUndefined();
  });

  test('a different run asks its own route', async () => {
    const requests = fakeHttp();

    await renderPanel(RUN_TWO).tokenProvider?.();

    expect(requests.map((request) => request.path)).toEqual([
      `/api/runs/${RUN_TWO}/stream-key`,
    ]);
  });
});
