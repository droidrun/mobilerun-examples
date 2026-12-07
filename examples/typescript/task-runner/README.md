# Embedded Mobilerun task runner

This example starts a Mobilerun task with the server-side `@mobilerun/sdk`
object API and renders the returned device stream with `@mobilerun/react`.

The Mobilerun API key never reaches the browser:

```text
browser ──same-origin HTTP──▶ Bun + Hono ──@mobilerun/sdk──▶ Mobilerun API
   │
   └────@mobilerun/react + per-connection stream key──────▶ device stream
```

## What it demonstrates

- starting a task with `device.run()` on a `MobilerunSDK` device handle;
- listing available devices and selecting one for the task;
- resolving the `streamUrl` of the selected device for the task;
- minting a fresh, single-use stream key for every viewer connection through
  a task-bound server route (`sdk.streamTokens.create`) and handing it to
  `DeviceStream` through `tokenProvider`;
- polling a narrow server endpoint for task status and structured output;
- cancelling a running task with `task.stop()`;
- keeping no credential in polling responses or in the server cache;
- expiring and bounding the in-memory task-to-device association cache;
- polling without overlapping task-status requests;
- keeping the secret API key on the server.

This is deliberately called a **task runner**. Mobilerun trigger flows are a
separate automation surface with triggers, actions, and executions.

## Requirements

- [Bun](https://bun.sh/)
- a Mobilerun API key

All dependencies come from npm. The example does not use local package
overrides.

## Install

```bash
cd examples/typescript/task-runner
bun install
cp .env.example .env
```

Set the server-side key:

```dotenv
MOBILERUN_API_KEY=dr_sk_...
```

The older name `MOBILERUN_CLOUD_API_KEY` is still accepted as a fallback.

The example always binds to `127.0.0.1`; it cannot accidentally expose its
unauthenticated task and stream-key routes to the local network. Put an
authenticated application or reverse proxy in front of it before making it
remotely accessible.

## Run

```bash
bun run dev
```

Open [http://localhost:3000](http://localhost:3000).

The browser calls only the local `/api/runs` routes. The live WebSocket is
opened directly against the `streamUrl`, authenticated with a stream key the
server minted for that connection; it is not proxied through the example
server. Polling never mints: a key is created only when the panel connects or
reconnects.

## API routes

| Route | Purpose |
| --- | --- |
| `GET /api/devices` | List available devices through `devices.list()` |
| `POST /api/runs` | Validate a small public input contract and call `device.run()` |
| `GET /api/runs/:taskId` | Return a narrow task status/result view (no credential) |
| `POST /api/runs/:taskId/stream-key` | Mint one stream key for the device the task runs on |
| `POST /api/runs/:taskId/cancel` | Call `task.stop()` |
| `GET /api/health` | Report whether the server SDK is configured |

The stream-key route takes only the task ID. The server looks up the task's
device itself, refuses finished tasks with `409 stream_unavailable`, and never
reads a device ID from the browser. Each call returns a new key; a key is
never reused or cached.

The start route requires `deviceId` and intentionally accepts only `task`,
`deviceId`, and `maxSteps`. The server owns the model and output schema, so
sensitive or expensive SDK options cannot be passed through from the browser.

The server adds a fixed output schema with a short `summary` and an
`observations` list. Keeping the schema server-side prevents the browser from
requesting arbitrarily large or complex outputs.

## Architecture

The example keeps each boundary explicit:

```text
src/
├── client/
│   ├── components/          # device, form, and telemetry UI
│   ├── api-client.ts        # same-origin browser transport
│   ├── runner-machine.ts    # pure run lifecycle reducer
│   └── use-task-runner.ts   # cancellable start + serial polling
├── server/
│   ├── api-app.ts           # narrow Hono routes
│   ├── mobilerun-adapter.ts # the only Mobilerun SDK adapter
│   ├── run-session-store.ts # bounded, expiring task-to-device association
│   └── task-service.ts      # SDK-independent task orchestration
└── shared/
    └── contracts.ts         # Zod schemas shared by both boundaries
```

Browser `fetch()` calls stop at the same-origin `/api/*` routes. Every call from
the server to Mobilerun goes through the published `@mobilerun/sdk`; the live
device UI and control channel use the published `@mobilerun/react` package.

## Verify

```bash
bun run check
```

## Production notes

This is a focused integration example, not a multi-user application. Before
deploying it publicly:

- add your own user authentication and authorization;
- associate task IDs with the authenticated user;
- add rate limiting and request auditing;
- authorize the stream-key route per user and task: it mints for any task the
  server's API key can see;
- replace the bounded in-memory association store when running multiple replicas;
- review which task options your users may control.
