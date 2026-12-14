# Embedded Mobilerun task runner

This example starts a Mobilerun task with the server-side `@mobilerun/sdk`
object API and renders the returned device stream with `@mobilerun/react`.

The Mobilerun API key never reaches the browser:

```text
browser ──same-origin HTTP──▶ Bun + Hono ──@mobilerun/sdk──▶ Mobilerun API
   │
   └────@mobilerun/react + single-use key─────────────────▶ device stream
```

## What it demonstrates

- starting a task with `device.run()` on a `MobilerunSDK` device handle;
- listing available devices and selecting one for the task;
- resolving `streamUrl` from the selected device, ignoring deprecated credential fields;
- polling a narrow server endpoint for task status and structured output;
- cancelling a running task with `task.stop()`;
- minting a fresh stream key from `tokenProvider` for every connection and reconnect;
- expiring and bounding local run-to-device bindings without caching keys;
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
authenticated application with per-user device authorization in front of it before
making it remotely accessible. Host and Origin checks protect every `/api/*`
route for this local, single-user example; they are not user authentication.

## Run

```bash
bun run dev
```

Open [http://localhost:3000](http://localhost:3000).

The browser calls only the local `/api/runs` routes. The live WebSocket is
opened directly against the device `streamUrl` with a fresh single-use key; it is
not proxied through the example server.

## API routes

| Route | Purpose |
| --- | --- |
| `GET /api/devices` | List available devices through `devices.list()` |
| `POST /api/runs` | Validate a small public input contract and call `device.run()` |
| `GET /api/runs/:taskId` | Return a narrow task status/result view |
| `POST /api/runs/:taskId/stream-key` | Mint a single-use key for a known live local run (empty JSON body) |
| `POST /api/runs/:taskId/cancel` | Call `task.stop()` |
| `GET /api/health` | Report whether the server SDK is configured |

The start route requires `deviceId` and intentionally accepts only `task`,
`deviceId`, and `maxSteps`. The server owns the model and output schema, so
sensitive or expensive SDK options cannot be passed through from the browser.

The server adds a fixed output schema with a short `summary` and an
`observations` list. Keeping the schema server-side prevents the browser from
requesting arbitrarily large or complex outputs.

Start and poll responses contain metadata only. The server binds a run to the
selected device only after starting it locally. Before minting, it checks that
the task still runs on that device; the browser cannot override the device ID.
Bindings expire after 30 minutes and clear on terminal status or cancellation.
A lost, expired or unknown binding requires a new run, including after a server
restart. Polling an arbitrary task ID cannot create a binding.

Keys have a 120-second lifetime and are minted with SDK retries and logging
disabled. The server returns only `key` with `Cache-Control: no-store`; it never
stores keys or includes them in polls. Mint failures log status only. The local
sample omits `allowedOrigins` because the API's HTTP origin rule accepts
`localhost`, while this sample also serves `127.0.0.1`. A hosted integration must
bind keys to its configured application origin and authorize the device before
minting. The API key and its creator role need `stream_key.create`,
`device.stream` and `device.control` permissions.

The deprecated device token and task stream URL disappear on 2027-01-31. This
example uses the published React 0.5.0 `tokenProvider` API and SDK 6.x; migrate the
browser and server together.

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
│   ├── run-session-store.ts # bounded, expiring run-to-device bindings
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
- replace the bounded in-memory run binding store when running multiple replicas;
- review which task options your users may control.
