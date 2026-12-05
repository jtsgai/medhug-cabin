// Shared try-on heartbeat metering (contract v2): ONE billing path, POST https://live.medhug.ai/api/usage
// (PR #10 body {feature, seconds 0..60, session_id, seq, final}) with a session issued by
// POST /api/decart-token {feature:"tryon", metering:"heartbeat"}.
// Used by BOTH the root TRY ON page (/app.js) and /preview-card/app.js.
// Part 1 (createHeartbeat & helpers) is DOM-free: Node can import this file. Part 2 (installBrowser /
// fetchHeartbeatToken) is the small browser installer. Billing is decided by the server only:
// nothing here (and no URL param) can switch metering off.
export const USAGE_URL = "https://live.medhug.ai/api/usage";
export const TOKEN_URL = "https://live.medhug.ai/api/decart-token";
export const DEFAULT_INTERVAL_S = 15;
export const MIN_INTERVAL_S = 5;
export const MAX_INTERVAL_S = 60; // also the server's per-beat cap (seconds 0..60)
export const MAX_BEAT_S = 60;
// 409 codes after which the session is dead on the server: stop try-on, never retry.
export const STOP_409 = ["sequence_conflict", "session_closed", "unknown_session", "session_expired"];

export function resolveIntervalS(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_INTERVAL_S;
  return Math.min(MAX_INTERVAL_S, Math.max(MIN_INTERVAL_S, n));
}

export function newSessionId(cryptoObj = globalThis.crypto) {
  try { if (cryptoObj && typeof cryptoObj.randomUUID === "function") return cryptoObj.randomUUID(); } catch (_) { /* fall through */ }
  const a = new Uint8Array(16);
  if (cryptoObj && cryptoObj.getRandomValues) cryptoObj.getRandomValues(a); else for (let i = 0; i < 16; i++) a[i] = Math.floor(Math.random() * 256);
  return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
}

const round3 = (x) => Math.round(x * 1000) / 1000;

/**
 * Heartbeat state machine.
 *  - start(): seq 0, seconds 0, final:false is sent immediately (call right after realtime.connect() resolves).
 *  - every tick: whole seconds (<= 60) of elapsed time; the fraction is carried to the next beat.
 *  - a beat that was not accepted is resent with the SAME seq and the SAME body (never renumbered, never merged);
 *    time that keeps accruing is sent afterwards, split into sequential beats of <= 60 s.
 *  - stop(): final beat (final:true; rounds the remainder up). stop({viaBeacon}) for pagehide.
 *  - the server ends the session with continue:false / 402 / one of STOP_409 -> onStop(reason), no further beats.
 * @param {object} o
 * @param {(body:object)=>Promise<{ok:boolean,status?:number,json?:object}|null>} o.send
 * @param {(body:object)=>boolean} [o.beacon]
 * @param {()=>number} [o.now]
 * @param {(fn:Function,ms:number)=>any} [o.setTimer] @param {(t:any)=>void} [o.clearTimer]
 * @param {(reason:string)=>void} [o.onStop]
 */
export function createHeartbeat(o) {
  const now = o.now || (() => Date.now());
  const setTimer = o.setTimer || ((fn, ms) => setInterval(fn, ms));
  const clearTimer = o.clearTimer || ((t) => clearInterval(t));
  const feature = o.feature || "tryon";
  let active = false, sessionId = null, seq = 0, accrued = 0, last = 0, timer = null, busy = null, intervalS = DEFAULT_INTERVAL_S;
  let dead = false, ending = false;
  let unacked = null; // the one body that has been created but not yet accepted

  const mkBody = (seconds, final) => ({ feature, session_id: sessionId, seq: seq++, seconds, final });
  function accrue() {
    const t = now();
    accrued = round3(accrued + Math.max(0, t - last) / 1000);
    last = t;
  }

  function stopReason(res) {
    if (!res) return null;
    const j = res.json || {};
    if (res.status === 402) return "balance_empty";
    if (res.status === 409 && STOP_409.includes(j.error)) return j.error;
    // Any other client error (409 sequence_gap, 400, 401, 403, 404...) will not heal by resending the
    // same body: stop instead of looping. Only 408/429 (and 5xx / network) are retried.
    if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) return (typeof j.error === "string" && j.error) || "session_ended";
    if (res.ok && j.continue === false) return j.reason || "balance_empty";
    return null;
  }
  function halt() {
    active = false;
    if (timer != null) { clearTimer(timer); timer = null; }
  }
  function serverStop(reason) {
    dead = true; halt(); unacked = null;
    if (ending) return; // the user already ended the session: nothing to report
    try { o.onStop && o.onStop(reason); } catch (_) { /* ignore */ }
  }

  // Send `body`; "ok" = accepted, "stopped" = the server ended the session, "retry" = resend the same body later.
  async function deliver(body) {
    let res = null;
    try { res = await o.send(body); } catch (_) { res = null; }
    const reason = stopReason(res);
    if (reason) { serverStop(reason); return "stopped"; }
    if (res && res.ok) { unacked = null; return "ok"; }
    return "retry";
  }

  // Flush everything owed: the unacked body first, then accrued time in beats of <= 60 s.
  async function flush(final) {
    if (dead) return "stopped";
    if (unacked) { const r = await deliver(unacked); if (r !== "ok") return r; }
    accrue();
    for (;;) {
      const whole = final ? Math.ceil(accrued) : Math.floor(accrued);
      if (whole > MAX_BEAT_S) { unacked = mkBody(MAX_BEAT_S, false); accrued = round3(accrued - MAX_BEAT_S); }
      else if (final) { unacked = mkBody(whole, true); accrued = 0; }
      else if (whole >= 1) { unacked = mkBody(whole, false); accrued = round3(accrued - whole); }
      else return "ok";
      const body = unacked;
      const r = await deliver(body);
      if (r !== "ok") return r;
      if (body.final || whole <= MAX_BEAT_S) return "ok";
    }
  }

  function run(fn) {
    const p = busy ? busy.then(fn, fn) : fn();
    const tracked = p.finally(() => { if (busy === tracked) busy = null; });
    busy = tracked;
    return tracked;
  }

  async function tick() {
    if (!active || busy) return null; // never overlap; elapsed time keeps accruing
    const sid = sessionId;
    const r = await run(() => flush(false));
    return sid === sessionId ? r : null;
  }

  return {
    start({ sessionId: sid, intervalS: iv } = {}) {
      if (active) return sessionId;
      // Only meter sessions issued by /api/decart-token (heartbeat mode). An older server without
      // usage_session_id would treat session beats as legacy one-minute rows and over-bill, so do nothing.
      if (!sid) { try { console.warn("[JT] no usage_session_id from token endpoint; heartbeat metering not started"); } catch (_) { /* ignore */ } return null; }
      sessionId = sid;
      intervalS = resolveIntervalS(iv);
      seq = 0; accrued = 0; unacked = null; dead = false; ending = false; last = now(); active = true;
      timer = setTimer(tick, intervalS * 1000);
      unacked = mkBody(0, false); // seq 0: hold -> active, no seconds
      run(async () => { await deliver(unacked); }); // failure => resent with the same body on the next tick
      return sessionId;
    },
    // Final beat. viaBeacon: synchronous best-effort for pagehide (text/plain sendBeacon).
    async stop({ viaBeacon = false } = {}) {
      if (!active) return null;
      halt();
      if (viaBeacon && o.beacon) {
        accrue();
        const bodies = [];
        if (unacked) bodies.push(unacked);
        while (Math.ceil(accrued) > MAX_BEAT_S) { bodies.push(mkBody(MAX_BEAT_S, false)); accrued = round3(accrued - MAX_BEAT_S); }
        bodies.push(mkBody(Math.ceil(accrued), true)); accrued = 0;
        unacked = null;
        let queued = true;
        for (const b of bodies) { try { queued = !!o.beacon(b) && queued; } catch (_) { queued = false; } }
        return queued ? null : "beacon_failed";
      }
      ending = true;
      let r = await run(() => flush(true));
      if (r === "retry" && o.beacon && unacked) { // last chance: the same body via beacon (duplicates are idempotent)
        try { if (o.beacon(unacked)) r = "ok"; } catch (_) { /* ignore */ }
      }
      return r;
    },
    tick,
    settled: () => busy || Promise.resolve(),
    isActive: () => active,
    state: () => ({ active, sessionId, seq, accrued, intervalS, unacked }),
  };
}

// ---- token response / error helpers (pure) ----
export function parseTokenResponse(data) {
  const d = data && typeof data === "object" ? data : {};
  return {
    token: typeof d.token === "string" ? d.token : "",
    sessionId: typeof d.usage_session_id === "string" && d.usage_session_id ? d.usage_session_id : null,
    intervalS: resolveIntervalS(d.heartbeat_interval_s),
  };
}

// Error `code` for a /api/decart-token refusal; used as the thrown Error's message.
export function tokenErrorCode(status, body) {
  const e = body && typeof body === "object" ? body.error : "";
  if (status === 402 || e === "balance_empty") return "balance_empty";
  // 403 also covers e.g. a rejected cookie/origin ("forbidden"); only the explicit code means disabled.
  if (e === "cabin_disabled") return "cabin_disabled";
  if (status === 409 && e === "session_active") return "session_active";
  return "";
}

// Messages when the token is refused (before try-on starts).
export const TOKEN_TEXTS = {
  zh: {
    balance_empty: "额度已用完，请联系店员充值",
    cabin_disabled: "本试衣舱暂时停用",
    session_active: "试衣舱正在使用中，请稍后再试",
  },
  en: {
    balance_empty: "Credits ran out - please ask staff to top up",
    cabin_disabled: "This cabin is currently disabled",
    session_active: "A try-on is already running in this cabin - please try again shortly",
  },
};
export function tokenText(code, en) { return (TOKEN_TEXTS[en ? "en" : "zh"])[code] || ""; }

// Messages when the server ends a running session.
export const STOP_TEXTS = {
  zh: { balance_empty: "额度已用完，试衣已结束，请联系店员充值", cabin_disabled: "本试衣舱暂时停用，试衣已结束", session_ended: "试衣会话已结束，请重新开始" },
  en: { balance_empty: "Credits ran out - try-on ended. Please ask staff to top up", cabin_disabled: "This cabin is currently disabled - try-on ended", session_ended: "The try-on session has ended - please start again" },
};
export function stopText(reason, en) {
  const t = STOP_TEXTS[en ? "en" : "zh"];
  return t[reason] || t.session_ended;
}

// ---- browser wiring ----
const isEn = () => { try { return (localStorage.getItem("jt_lang") || "zh") === "en"; } catch (_) { return false; } };

// POST /api/decart-token for heartbeat metering. Throws Error(code) for 402/403/409 gates, Error("服务暂时不可用") otherwise.
export async function fetchHeartbeatToken(win = window) {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ feature: "tryon", metering: "heartbeat" }),
  });
  if (!response.ok) {
    let body = null;
    try { body = await response.json(); } catch (_) { /* ignore */ }
    throw new Error(tokenErrorCode(response.status, body) || "服务暂时不可用");
  }
  let data = null;
  try { data = await response.json(); } catch (_) { /* ignore */ }
  const parsed = parseTokenResponse(data);
  if (!parsed.token) throw new Error("服务暂时不可用");
  win.__jtHb.setPending({ sessionId: parsed.sessionId, intervalS: parsed.intervalS });
  return parsed.token;
}

export function installBrowser(win = window) {
  const sender = async (body) => {
    const r = await fetch(USAGE_URL, {
      method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), keepalive: true,
    });
    let json = null;
    try { json = await r.json(); } catch (_) { /* ignore */ }
    return { ok: r.ok, status: r.status, json };
  };
  const beacon = (body) => {
    if (!navigator.sendBeacon) return false;
    return navigator.sendBeacon(USAGE_URL, new Blob([JSON.stringify(body)], { type: "text/plain;charset=UTF-8" }));
  };
  let pending = null; // from the latest /api/decart-token response
  const hb = createHeartbeat({
    send: sender, beacon,
    // Test hook (clock only; cannot disable metering): window.__jtHbNow = () => ms.
    now: () => (typeof win.__jtHbNow === "function" ? win.__jtHbNow() : Date.now()),
    onStop: (reason) => {
      win.__jtTryonReason?.(stopText(reason, isEn()));
      try { win.__jtEndTryon?.(); } catch (_) { /* ignore */ }
    },
  });
  win.__jtHb = {
    setPending(p) { pending = p; },
    start() { const p = pending; pending = null; return hb.start({ sessionId: p && p.sessionId, intervalS: p && p.intervalS }); },
    stop() { return hb.stop(); },
    tick: () => hb.tick(),
    settled: () => hb.settled(),
    state: () => hb.state(),
  };
  win.addEventListener("pagehide", () => { hb.stop({ viaBeacon: true }); });
  return win.__jtHb;
}
