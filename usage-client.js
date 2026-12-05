(() => {
  const ENDPOINT = "https://live.medhug.ai/api/usage";
  const FEATURES = new Set(["tryon", "kids", "fx", "stage"]);
  const HEARTBEAT_MS = 30_000;
  let active = null;

  function makeSessionId() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  async function send(session, seconds, final) {
    const body = JSON.stringify({
      feature: session.feature,
      seconds,
      session_id: session.id,
      seq: session.seq,
      final,
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await fetch(ENDPOINT, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body,
          keepalive: final,
        });
        if (response.ok) {
          session.seq += 1;
          return true;
        }
        if (response.status === 401 || response.status === 403 || response.status === 409) return false;
      } catch (_) {
        // Retry a segment with the same sequence so the server can deduplicate it.
      }
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
    }
    return false;
  }

  function elapsedWholeSeconds(session) {
    return Math.max(0, Math.floor((Date.now() - session.startedAt) / 1000) - session.sentSeconds);
  }

  async function heartbeat(session) {
    if (session.busy || session.closed) return;
    const seconds = elapsedWholeSeconds(session);
    if (seconds <= 0) return;
    session.busy = true;
    try {
      let remaining = seconds;
      while (remaining > 0 && !session.closed) {
        const segment = Math.min(60, remaining);
        if (!(await send(session, segment, false))) return;
        session.sentSeconds += segment;
        remaining -= segment;
      }
    } finally {
      session.busy = false;
    }
  }

  function start(feature) {
    if (!FEATURES.has(feature)) return;
    if (active?.feature === feature) return;
    if (active) stop(active.feature);
    const session = {
      id: makeSessionId(),
      feature,
      startedAt: Date.now(),
      sentSeconds: 0,
      seq: 0,
      busy: false,
      closed: false,
      timer: null,
    };
    session.timer = setInterval(() => { void heartbeat(session); }, HEARTBEAT_MS);
    active = session;
  }

  async function finish(session) {
    while (session.busy) await new Promise((resolve) => setTimeout(resolve, 50));
    let remaining = elapsedWholeSeconds(session);
    while (remaining > 60) {
      if (!(await send(session, 60, false))) return;
      session.sentSeconds += 60;
      remaining -= 60;
    }
    const finalSegment = Math.min(60, remaining);
    await send(session, finalSegment, true);
  }

  function stop(feature) {
    if (!active || active.feature !== feature) return;
    const session = active;
    active = null;
    session.closed = true;
    clearInterval(session.timer);
    // finish() drains any in-flight heartbeat, then sends the final segment.
    void finish(session).finally(() => { session.closed = true; });
  }

  window.UsageClient = Object.freeze({ start, stop });
  window.addEventListener("pagehide", () => {
    if (active) stop(active.feature);
  });
})();
