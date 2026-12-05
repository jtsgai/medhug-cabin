import { createDecartClient, models } from "https://esm.sh/@decartai/sdk";
import { createFeatureMetering } from "../usage-heartbeat.js?v=m3"; // shared heartbeat metering (contract v3) + legacy fallback

const $ = (s) => document.querySelector(s);
let effects = [];
let currentId = null;
let localStream = null;
let realtimeClient = null;
let sessionActive = false;
let switching = false;
let presenceTimer = null;
let absenceSince = null;
let decartToken = "";
const ABSENCE_MS = 5000;
// Metering: heartbeat session when the token response carries usage_session_id, else today's legacy UsageClient.
const metering = createFeatureMetering(window, {
  feature: "fx",
  onStop: (_reason, message) => { // server said stop (continue:false / 402 / non-retryable 4xx)
    resetFx(false).then(() => toast(message));
  },
});

function toast(msg) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add("hidden"), 2800);
}
function setStatus(text, show = true) {
  const el = $("#status");
  el.textContent = text || "";
  el.classList.toggle("hidden", !show || !text);
}
function setOffVisible(show) {
  $("#btn-reset")?.classList.toggle("hidden", !show);
}
function markActive(id) {
  document.querySelectorAll(".fx-btn").forEach((b) => b.classList.toggle("active", b.dataset.id === id));
}
function attachLocal() {
  const v = $("#video-output");
  if (!v || !localStream) return;
  v.srcObject = localStream;
  v.muted = true;
  return v.play().catch(() => {});
}
async function getDecartToken() {
  try { decartToken = await metering.token(); }
  catch (e) { throw new Error(metering.tokenMessage(e.message) || "Not available right now"); }
  return decartToken;
}
async function startCamera() {
  if (localStream && localStream.active) {
    await attachLocal();
    return localStream;
  }
  if (localStream) {
    try { localStream.getTracks().forEach((t) => t.stop()); } catch (_) {}
    localStream = null;
  }
  localStream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: "user", width: { ideal: 720 }, height: { ideal: 1280 }, frameRate: { ideal: 30 } },
  });
  await attachLocal();
  return localStream;
}
async function ensureSession() {
  if (sessionActive && realtimeClient) return;
  await getDecartToken();
  metering.beforeConnect(); // legacy fallback only: UsageClient.start("fx") (as before, once per run)
  await startCamera();
  setStatus("Connecting…");
  const model = models.realtime("lucy-latest");
  const client = createDecartClient({ apiKey: decartToken });
  realtimeClient = await client.realtime.connect(localStream, {
    model,
    mirror: "auto",
    onRemoteStream: (remote) => {
      const v = $("#video-output");
      v.srcObject = remote;
      v.muted = true;
      v.play().catch(() => {});
    },
  });
  metering.afterConnect(); // session mode: seq 0 right after connect resolves
  sessionActive = true;
  setOffVisible(true);
  startPresence();
}
async function applyEffect(id) {
  const fx = effects.find((e) => e.id === id);
  if (!fx || switching) return;
  switching = true;
  try {
    await ensureSession();
    currentId = id;
    markActive(id);
    setStatus("Applying…");
    await realtimeClient.set({ prompt: fx.prompt, enhance: true });
    setStatus("");
  } catch (e) {
    toast(String(e.message || e).slice(0, 80));
    await resetFx(false);
  } finally {
    switching = false;
  }
}
async function resetFx(show = true) {
  void metering.stop(); // final beat (session) or legacy one-shot report
  stopPresence();
  currentId = null;
  markActive(null);
  setOffVisible(false);
  if (realtimeClient) {
    try { realtimeClient.disconnect(); } catch (_) {}
    realtimeClient = null;
  }
  sessionActive = false;
  switching = false;
  setStatus("");
  await new Promise((r) => setTimeout(r, 80));
  try {
    if (localStream && localStream.active) await attachLocal();
    else await startCamera();
  } catch (_) {}
  if (show) toast("Effect off");
}
function startPresence() {
  stopPresence();
  presenceTimer = setInterval(async () => {
    if (!sessionActive) return;
    const v = $("#video-output");
    let someone = true;
    try {
      if (window.FaceDetector && v.videoWidth) {
        const det = new FaceDetector({ fastMode: true, maxDetectedFaces: 1 });
        const c = document.createElement("canvas");
        c.width = 160; c.height = 90;
        c.getContext("2d").drawImage(v, 0, 0, 160, 90);
        someone = (await det.detect(c)).length > 0;
      }
    } catch (_) {}
    if (someone) absenceSince = null;
    else {
      absenceSince = absenceSince || Date.now();
      if (Date.now() - absenceSince >= ABSENCE_MS) await resetFx(false);
    }
  }, 400);
}
function stopPresence() {
  if (presenceTimer) clearInterval(presenceTimer);
  presenceTimer = null;
  absenceSince = null;
}
function renderButtons(row, list) {
  row.innerHTML = "";
  list.forEach((fx) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "fx-btn";
    b.dataset.id = fx.id;
    b.textContent = fx.emoji;
    b.title = fx.label;
    b.onclick = () => applyEffect(fx.id);
    row.appendChild(b);
  });
}
async function init() {
  const res = await fetch("./effects.json");
  const data = await res.json();
  const left = data.effects || [];
  const right = data.halloween || [];
  effects = left.concat(right);
  renderButtons($("#fx-row"), left);
  renderButtons($("#fx-halloween"), right);
  setOffVisible(false);
  $("#btn-reset").onclick = () => resetFx(true);
  $("#btn-reset").textContent = "OFF";
  try { await startCamera(); } catch (e) { toast("Cannot open camera"); }
  window.addEventListener("beforeunload", () => { void metering.stop({ viaBeacon: true }); try { realtimeClient?.disconnect(); } catch (_) {} });
}
init();
