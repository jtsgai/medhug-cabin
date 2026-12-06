(function () {
  function video() { return document.getElementById("video-output"); }
  function fab() { return document.getElementById("btn-cam-toggle"); }
  function live() {
    const v = video();
    const s = v && v.srcObject;
    if (!s) return false;
    try { return s.getVideoTracks().some((t) => t.readyState === "live"); }
    catch (_) { return false; }
  }
  function paint() {
    const b = fab();
    if (!b) return;
    b.classList.remove("hidden");
    b.style.setProperty("display", "block", "important");
    b.style.setProperty("position", "fixed", "important");
    b.style.setProperty("right", "22px", "important");
    b.style.setProperty("bottom", "28px", "important");
    b.style.setProperty("z-index", "9999", "important");
    b.style.setProperty("pointer-events", "auto", "important");
    b.classList.toggle("is-off", !live());
  }
  async function flip(e) {
    e.preventDefault();
    e.stopPropagation();
    if (live()) {
      if (window.jtCamOff) window.jtCamOff();
      // This capture listener stops propagation, so the core's own onclick (toggleCamera) never runs for real clicks:
      // end the Lucy session + send the final heartbeat here (idempotent; no-op when nothing is live).
      try { if (window.__jtEndLucy) window.__jtEndLucy(); } catch (_) {}
      return paint();
    }
    if (window.jtCamOn) window.jtCamOn();
    try {
      const s = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { width: { ideal: 1080 }, height: { ideal: 1920 }, frameRate: { ideal: 30 } }
      });
      const v = video();
      if (v) {
        v.srcObject = s;
        v.muted = true;
        await v.play().catch(() => {});
      }
    } catch (err) {
      console.warn("[JT] CAM", err);
    }
    paint();
  }
  function bind() {
    const b = fab();
    if (b && !b._bound) {
      b._bound = true;
      b.addEventListener("click", flip, true);
    }
    const bar = document.getElementById("btn-cam-switch");
    if (bar) {
      bar.style.display = "none";
      // Device switch (button is hidden and the core has no handler for it, so this is unreachable today). If it is ever
      // invoked: end the live try-on first (Lucy disconnect + ONE final beat) - never switch the camera under a billed
      // session. A new session then needs the normal flow (new token -> new usage_session_id -> seq 0).
      if (!bar._jtBound) {
        bar._jtBound = true;
        bar.addEventListener("click", () => { try { if (window.__jtEndLucy) window.__jtEndLucy(); } catch (_) {} }, true);
      }
    }
    paint();
  }
  bind();
  setInterval(bind, 600); // bind() is idempotent and repaints; also picks up a #btn-cam-switch added later
})();
