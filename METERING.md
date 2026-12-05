# TRY ON metering (root `/` and `/preview-card/`)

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
- KIDS / FX / STAGE / TALK and `usage-client.js` are unchanged.

## Production
Pages serves `main` at https://medhug.ai: these root files (`app.js`, `usage-heartbeat.js`) only reach production when this branch is merged to `main`.
The jsDelivr pin `@424f015…` is only the core and is NOT changed. The server side (`/api/usage` session handling, token `metering:"heartbeat"`) must be live first.

## Checks
`node check-tryon-metering.mjs` (unit + root page in headless Chrome, network mocked) and `node preview-card/check-preview-card.mjs`.
