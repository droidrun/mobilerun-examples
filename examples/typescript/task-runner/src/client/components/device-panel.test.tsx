import { describe, expect, mock, spyOn, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { createInitialRunnerState } from '@/client/runner-machine';

type StreamProps = { streamUrl: string; tokenProvider: () => Promise<string>; hideNavigation: boolean };
let streamProps: StreamProps;
mock.module('@mobilerun/react', () => ({
  DeviceStream: (props: StreamProps) => { streamProps = props; return null; },
}));
const { DevicePanel } = await import('./device-panel');

describe('device panel', () => {
  test('requests a fresh key for each connection and binds the provider to its run', async () => {
    const requests: Array<{ path: string; method?: string; body?: BodyInit | null }> = [];
    const fetchMock = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      requests.push({ path: String(input), method: init?.method, body: init?.body });
      return Response.json({ key: `key-${requests.length}` }, { status: 201 });
    }, { preconnect: fetch.preconnect }));
    try {
      const state = { ...createInitialRunnerState(), runId: 'run-1', streamUrl: 'wss://stream.example/device' };
      renderToStaticMarkup(<DevicePanel state={state} />);
      expect(streamProps.streamUrl).toBe('wss://stream.example/device');
      expect(streamProps.hideNavigation).toBe(true);
      expect(streamProps).not.toHaveProperty('streamToken');
      const firstProvider = streamProps.tokenProvider;
      expect(await firstProvider()).toBe('key-1');
      expect(await firstProvider()).toBe('key-2');
      renderToStaticMarkup(<DevicePanel state={{ ...state, runId: 'run-2' }} />);
      expect(await streamProps.tokenProvider()).toBe('key-3');
      expect(requests).toEqual([
        { path: '/api/runs/run-1/stream-key', method: 'POST', body: '{}' },
        { path: '/api/runs/run-1/stream-key', method: 'POST', body: '{}' },
        { path: '/api/runs/run-2/stream-key', method: 'POST', body: '{}' },
      ]);
    } finally { fetchMock.mockRestore(); }
  });
});
