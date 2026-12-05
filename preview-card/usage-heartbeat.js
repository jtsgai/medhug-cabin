// Try-on heartbeat metering (contract: POST https://live.medhug.ai/api/usage/heartbeat).
// Pure, DOM-free logic; Node can import this file. Billing is decided by the server only:
// nothing here (and no URL param) can switch metering off.
export const HEARTBEAT_URL = "https://live.medhug.ai/api/usage/heartbeat";
export const DEFAULT_INTERVAL_S = 15;
export const MIN_INTERVAL_S = 5;
export const MAX_INTERVAL_S = 60;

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
 * @param {object} o
 * @param {(body:object)=>Promise<{ok:boolean,status?:number,json?:object}|null>} o.send  normal beat (fetch)
 * @param {(body:object)=>boolean} [o.beacon] used for final beats on pagehide
 * @param {()=>number} [o.now] ms clock
 * @param {(fn:Function,ms:number)=>any} [o.setTimer] / o.clearTimer
 * @param {(reason:string)=>void} [o.onStop] called when the server says continue:false
 */
export function createHeartbeat(o) {
  const now = o.now || (() => Date.now());
  const setTimer = o.setTimer || ((fn, ms) => setInterval(fn, ms));
  const clearTimer = o.clearTimer || ((t) => clearInterval(t));
  const feature = o.feature || "tryon";
  let active = false, sessionId = null, seq = 0, carry = 0, last = 0, timer = null, inflight = null, intervalS = DEFAULT_INTERVAL_S;
  const pendingExact = new Map();

  // Whole seconds on the wire (the server rounds each beat up, so fractions would over-bill);
  // the fractional remainder rides along to the next beat, and the final beat rounds up.
  function take(final) {
    const t = now();
    const exact = round3(Math.max(0, carry + (t - last) / 1000));
    last = t;
    const seconds = final ? Math.ceil(exact) : Math.floor(exact);
    const body = { feature, session_id: sessionId, seq: seq++, seconds };
    if (final) body.final = true;
    pendingExact.set(body.seq, exact);
    return body;
  }

  async function post(body, sender) {
    const exact = pendingExact.get(body.seq) ?? body.seconds;
    pendingExact.delete(body.seq);
    let res = null;
    try { res = await sender(body); } catch (_) { res = null; }
    if (res && res.ok) { carry = Math.max(0, round3(exact - body.seconds)); return res; }
    carry = exact; // failed beat: carry its seconds into the next seq
    return null;
  }

  async function tick() {
    if (!active || inflight) return; // never overlap; elapsed time keeps accruing
    const body = take(false);
    const sid = sessionId;
    inflight = post(body, o.send);
    const res = await inflight;
    inflight = null;
    if (!active || sid !== sessionId) return;
    const j = res && res.json;
    if (j && j.continue === false) {
      const reason = j.reason || "balance_empty";
      halt();
      try { o.onStop && o.onStop(reason); } catch (_) { /* ignore */ }
    }
  }

  function halt() {
    active = false;
    if (timer != null) { clearTimer(timer); timer = null; }
  }

  return {
    start({ sessionId: sid, intervalS: iv } = {}) {
      if (active) return sessionId;
      sessionId = sid || newSessionId();
      intervalS = resolveIntervalS(iv);
      seq = 0; carry = 0; pendingExact.clear(); last = now(); active = true;
      timer = setTimer(tick, intervalS * 1000);
      return sessionId;
    },
    // Final beat. viaBeacon: synchronous best-effort for pagehide.
    async stop({ viaBeacon = false } = {}) {
      if (!active) return null;
      halt();
      if (!viaBeacon && inflight) { try { await inflight; } catch (_) { /* ignore */ } }
      const body = take(true);
      if (viaBeacon && o.beacon) {
        let queued = false;
        try { queued = o.beacon(body); } catch (_) { queued = false; }
        if (queued) return null;
      }
      return post(body, o.send);
    },
    tick,
    isActive: () => active,
    state: () => ({ active, sessionId, seq, carry, intervalS }),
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

// Error `code` set on the thrown Error so reasonFromError can show a specific message.
export function tokenErrorCode(status, body) {
  const e = body && typeof body === "object" ? body.error : "";
  if (status === 402 || e === "balance_empty") return "balance_empty";
  // 403 also covers e.g. a rejected cookie/origin ("forbidden"); only the explicit code means disabled.
  if (e === "cabin_disabled") return "cabin_disabled";
  return "";
}

export const STOP_TEXTS = {
  zh: { balance_empty: "额度已用完，试衣已结束，请联系店员充值", cabin_disabled: "本试衣舱暂时停用，试衣已结束" },
  en: { balance_empty: "Credits ran out - try-on ended. Please ask staff to top up", cabin_disabled: "This cabin is currently disabled - try-on ended" },
};
export function stopText(reason, en) {
  const t = STOP_TEXTS[en ? "en" : "zh"];
  return t[reason] || t.balance_empty;
}

// ---- browser wiring ----
export function installBrowser(win = window) {
  const sender = async (body) => {
    const r = await fetch(HEARTBEAT_URL, {
      method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    let json = null;
    try { json = await r.json(); } catch (_) { /* ignore */ }
    return { ok: r.ok, status: r.status, json };
  };
  const beacon = (body) => {
    if (!navigator.sendBeacon) return false;
    return navigator.sendBeacon(HEARTBEAT_URL, new Blob([JSON.stringify(body)], { type: "text/plain;charset=UTF-8" }));
  };
  const isEn = () => { try { return (localStorage.getItem("jt_lang") || "zh") === "en"; } catch (_) { return false; } };
  let pending = null; // from the latest /api/decart-token response
  const hb = createHeartbeat({
    send: sender, beacon,
    onStop: (reason) => {
      win.__jtTryonReason?.(stopText(reason, isEn()));
      try { win.__jtEndTryon?.(); } catch (_) { /* ignore */ }
    },
  });
  win.__jtHb = {
    setPending(p) { pending = p; },
    start() { const p = pending; pending = null; hb.start({ sessionId: p && p.sessionId, intervalS: p && p.intervalS }); },
    stop() { return hb.stop(); },
    tick: () => hb.tick(),
    state: () => hb.state(),
  };
  win.addEventListener("pagehide", () => { hb.stop({ viaBeacon: true }); });
  return win.__jtHb;
}
