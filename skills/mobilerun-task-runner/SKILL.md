---
name: mobilerun-task-runner
description: Build, run, test, or troubleshoot TypeScript task runners that start Mobilerun tasks server-side and render a live device stream with @mobilerun/react. Use for device selection, device.run/task.refresh/task.stop flows, single-use stream keys, serial polling, cancellation, or the bundled Bun and React task-runner example. Do not use for Python webhook receivers, workflow triggers or actions, or direct browser-side Mobilerun API calls.
---

# Mobilerun task runner

Use the repository's runnable
[TypeScript task runner](../../examples/typescript/task-runner/) as the source
of truth. Resolve this link relative to this `SKILL.md`, even when the current
working directory is elsewhere. Preserve its server/browser trust boundary and
task lifecycle when adapting it.

## Workflow

1. Read the example's
   [`README.md`](../../examples/typescript/task-runner/README.md),
   [`package.json`](../../examples/typescript/task-runner/package.json), and
   [`.env.example`](../../examples/typescript/task-runner/.env.example).
2. Install `@mobilerun/sdk` and `@mobilerun/react` from npm. Do not add local
   package overrides. Use the example's published React 0.5.0 `tokenProvider`
   API and SDK 6.x (minimum 6.3.1). Keep `MOBILERUN_API_KEY` on the server and
   use `MOBILERUN_API_URL` only to override the default API base.
3. Use `MobilerunSDK` object handles: `sdk.devices.fromId(deviceId).run()`,
   `sdk.tasks.fromId(taskId).refresh()`, and `task.stop()`. Keep SDK calls
   behind a server adapter. Keep validation and public response
   schemas independent from SDK response types.
4. Implement the run lifecycle: list eligible devices, start a task, bind its
   ID to the selected device, expose device URL metadata, poll status serially,
   and clear the binding on terminal status or cancellation. Mint a fresh key
   through the run's `tokenProvider` for each connection, including reconnects.
5. For offline work, run tests, typechecking, and the production build. Do not
   start a real task.
6. Only when the user explicitly requests live verification, use a valid key
   and an available device to run and, if needed, cancel a real task. Report
   that this consumes Mobilerun resources.

## Required boundaries

- Never send `MOBILERUN_API_KEY` to the browser or expose raw SDK
  responses through local routes.
- Accept only the documented public task fields. Keep model selection, output
  schema, credentials, and other privileged or expensive SDK options under
  server control.
- Validate request bodies, task IDs, task statuses, device summaries, and
  outbound response shapes before crossing the browser boundary.
- Return only the fields the UI needs. Convert upstream failures to stable,
  non-secret error responses. Set SDK `logLevel: 'off'` for the client that
  mints keys; mint failures log status only, never error objects or bodies.
- Store only a bounded, expiring run-to-device binding and optional device
  `streamUrl`. Create the binding only after starting a run locally. Polls may
  refresh a missing device URL, but cannot create or renew a binding. Expired,
  missing or lost bindings require a new run, including after server restart.
- Return metadata only from start and poll routes. Ignore deprecated device
  credentials and task stream URLs; they disappear on 2027-01-31. Never cache,
  persist or log keys, or fall back to deprecated fields.
- Mint via JSON `POST /api/runs/:taskId/stream-key` with an empty object, using
  `sdk.streamTokens.create({ deviceId, ttlSeconds: 120 }, { maxRetries: 0,
  timeout: 10_000 })`. Resolve the device ID from the local binding, never from
  browser input. Before minting and before returning the key, check that the
  binding is live and the current nonterminal task still uses that device.
  Reject blank, failed, timed-out or stale results. Return only `key` with
  `Cache-Control: no-store`; no key is minted by starting or polling a task.
- Give `DeviceStream` a provider scoped to the current run and remount it by
  run ID. Keep `hideNavigation` with the example's existing navigation controls.
  The provider obtains a separate key on every invocation; concurrent attempts
  and reconnects never reuse one. The browser connects directly to the device
  stream using secure WebSockets.
- Local samples omit `allowedOrigins`: the API's HTTP origin rule accepts
  `localhost`, while this example also serves `127.0.0.1`. Hosted integrations
  must authenticate users, authorize their devices and bind keys to a configured
  application origin. The API key and its creator role need `stream_key.create`,
  `device.stream` and `device.control` permissions.
- Poll with one request at a time. Abort requests on reset or unmount, apply a
  timeout, back off after errors, and keep an active task cancellable when a
  poll fails.
- Bind the single-user example server to `127.0.0.1`. Validate loopback Host
  and matching Origin on every `/api/*` route. These checks are not user
  authentication. Require application authentication, per-user task ownership,
  device authorization, rate limiting and auditing before remote or multi-user
  deployment.

## Architecture

Preserve the example's responsibility split:

- `src/server/mobilerun-adapter.ts`: published SDK calls and server-owned task
  options;
- `src/server/task-service.ts`: SDK-independent orchestration and narrow task
  views;
- `src/server/run-session-store.ts`: bounded, expiring run-to-device bindings;
- `src/server/api-app.ts`: validation, safe HTTP responses, and route surface;
- `src/shared/contracts.ts`: schemas shared across the trust boundary;
- `src/client/api-client.ts`: same-origin HTTP transport;
- `src/client/runner-machine.ts` and `use-task-runner.ts`: deterministic UI
  lifecycle and non-overlapping polling.

Do not combine trigger workflows with this task-runner lifecycle. Use
`mobilerun-webhooks` for signed webhook receivers and webhook file downloads.

After changes, run `bun run check` from the task-runner directory and run the
skill validator when it is available. Never perform live task or device actions
unless the user explicitly requests them.
