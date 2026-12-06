# Media metering: TRY ON (root `/`, `/preview-card/`), KIDS (`/kids/`), FX (`/fx/`)

Both the root TRY ON page (`index.html` + `app.js`) and `/preview-card/` bill through ONE shared module, `usage-heartbeat.js`
(DOM-free core + small browser installer), against ONE server path: `POST https://live.medhug.ai/api/usage` (PR #10 contract)
with a session issued by `POST https://live.medhug.ai/api/decart-token` `{feature:"tryon", metering:"heartbeat"}`.
Policy values and billing rules live on the server (suggested defaults, pending owner approval); nothing client-side can switch metering off.

## How root TRY ON meters
- `app.js` fetches the pinned core (jsDelivr `@424f015…`, **unchanged**) and patches it in memory. Every patch is counted:
  a miss is `console.error`'d and listed in `window.__jtTryonPatchReport`; metering patches are *critical* (a miss aborts loading
  instead of running an unbilled try-on).
- Token: `window.__jtFreshDecartToken` → `fetchHeartbeatToken()`; 402 `balance_empty` / 403 `cabin_disabled` / 409 `session_active` show clear zh/en messages.
- Start: patched right after `realtime.connect()` resolves, before `applyGarment` → `seq 0`, `seconds 0`, `final:false`.
- Then every `heartbeat_interval_s` (default 15 s): integer seconds ≤ 60 (fraction carried). Failed beat → same seq, same body resent; long gaps are split into beats ≤ 60 s.
- End: `disconnectApi`, `endSession`, `toggleCamera`-off and a failed connect after start send `final:true`; `pagehide` uses `sendBeacon` (text/plain).
- Server `continue:false` / 402 / 409 (`sequence_conflict`, `session_closed`, `unknown_session`, `session_expired`) end the try-on with a message.
- STAGE / TALK and `usage-client.js` are unchanged.

## Camera toggle / device switch (root TRY ON)
- `cam-switch.js` handles `#btn-cam-toggle` in a capture listener that stops propagation, so the core's own `toggleCamera` onclick never ran for real clicks (before: camera off only stopped the tracks; Lucy + heartbeat kept running). Now OFF calls `window.__jtEndLucy()` (defined by the `disconnectApi` patch): Lucy `disconnect()` + one `final:true` beat, the same as the core's toggle-off body. Idempotent: repeated OFF / End / `stop()` never send a second final.
- Camera ON again starts nothing: no token, no beats. A new try-on goes through the normal flow (new token -> new `usage_session_id` -> seq 0); the old id is never resumed.
- `window.__jtConnEpoch` / `__jtCancelTryon`: every end bumps the epoch and drops the unused pending session. A connect that resolves after a camera-off (or after the 30 s race timeout) is disconnected and never metered.
- Device switch: `#btn-cam-switch` is not in `index.html` or the core (unreachable); if it ever exists, clicking it ends the live session first (one final).
- Production server without `usage_session_id`: the toggle works as before, no beats.

## KIDS and FX (contract v3 section 3)
`kids/app.js` and `fx/app.js` use the same shared `usage-heartbeat.js` (`createFeatureMetering`, feature `"kids"` / `"fx"`, each with its own server-issued session id, finalized independently).
- Token: `POST /api/decart-token {feature:"kids"|"fx", metering:"heartbeat"}`; 402 `balance_empty` / 403 `cabin_disabled` / 409 `session_active` / 409 `metering_required` show a clear message (English by default on these pages, Chinese if `jt_lang=zh`).
- `seq 0` is sent the moment `realtime.connect()` resolves (KIDS used to start `UsageClient` *before* connect). Beats, retries (same seq + same body), splits at 60 s, final on stop / end / disconnect / camera off / failed start / `beforeunload`, `pagehide` beacon: identical to TRY ON.
- Server `continue:false`, 402 or any non-retryable 4xx ends the transform with a message (no final beat is sent for a session the server already ended).

### Compatibility fallback (current production server)
The server before jt-cabin-live #14 ignores the token body and returns only `{token}`. The decision is made **per run from the token response**:
| token response | KIDS / FX | TRY ON / preview-card |
|---|---|---|
| has `usage_session_id` | heartbeat session only; legacy `UsageClient` is NOT used for that run | heartbeat session |
| no `usage_session_id` | exactly today's legacy: `UsageClient.start(feature)` before connect, `stop(feature)` at the end (one-shot, capped at 60 s, unchanged `usage-client.js`); no session beats | no session beats (TRY ON is not metered today) |
Never both for the same run.

### Rollout order
1. Merge medhug-cabin **#4 first** (backward compatible with the current server: KIDS/FX keep today's legacy billing, TRY ON stays unmetered).
2. Then merge jt-cabin-live **#14** (token requires `metering:"heartbeat"`, always returns `usage_session_id`); from then on KIDS/FX/TRY ON are heartbeat-metered.
3. Merge at idle time and reload the cabin browser afterwards.

Old cached pages (loaded before #4, still open after #14): their token requests have no marker, so the server answers `409 metering_required` - no service and no unmetered token. A reload fixes it. GitHub Pages serves `main` with a short cache; `kids/app.js?v=kids6` and `fx/app.js?v=fx5` bust the module cache.

## Production
Pages serves `main` at https://medhug.ai: these files (`app.js`, `usage-heartbeat.js`, `kids/`, `fx/`) only reach production when this branch is merged to `main`.
The jsDelivr pin `@424f015…` is only the core and is NOT changed. The server side (`/api/usage` session handling, token `metering:"heartbeat"`) must be live first.

## Checks
`node check-tryon-metering.mjs` (unit + root page in headless Chrome, network mocked), `node check-kids-fx-metering.mjs` (KIDS/FX unit + headless Chrome, session and legacy-fallback paths) and `node preview-card/check-preview-card.mjs`. Add `--no-browser` for the static/unit part only.
