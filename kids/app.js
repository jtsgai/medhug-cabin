import { createDecartClient, models } from "https://esm.sh/@decartai/sdk";
import { STR } from "./i18n.js";
import { createFeatureMetering } from "../usage-heartbeat.js?v=m3"; // shared heartbeat metering (contract v3) + legacy fallback

const $ = (s) => document.querySelector(s);

let characters = [];
let selectedId = null;
let localStream = null;
let realtimeClient = null;
let sessionActive = false;
let switching = false;
let decartToken = "";
// Metering: heartbeat session when the token response carries usage_session_id, else today's legacy UsageClient.
const metering = createFeatureMetering(window, {
  feature: "kids",
  onStop: (_reason, message) => { // server said stop (continue:false / 402 / non-retryable 4xx)
    stopPresenceWatch();
    stopTransform(false).then(() => { toast(message); setStatus(message); });
  },
});

let presenceTimer = null;
let absenceSince = null;
const ABSENCE_EXIT_MS = 5000;
let presenceRunning = false;

let lang = "en";
localStorage.setItem("kids_l1_lang", "en");

function t(key) {
  return (STR[lang] && STR[lang][key]) || (STR.en[key] || key);
}
function toast(msg) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add("hidden"), 3200);
}
function setStatus(text, show = true) {
  const el = $("#status");
  if (!el) return;
  el.textContent = text || "";
  el.classList.toggle("hidden", !show || !text);
}
function getChar(id) {
  return characters.find((c) => c.id === id);
}
async function getDecartToken() {
  try { decartToken = await metering.token(); }
  catch (e) {
    const code = errText(e);
    const msg = metering.tokenMessage(code);
    throw new Error(msg ? "msg:" + msg : code === "balance_empty" ? "no-credit" : "no-token");
  }
  return decartToken;
}
function applyI18n() {
  document.documentElement.lang = "en";
  const hl = $("#headline");
  if (hl) hl.textContent = t("headline");
  const btnLang = $("#btn-lang");
  if (btnLang) btnLang.textContent = "TRY ON";
  const btnStop = $("#btn-stop");
  if (btnStop) btnStop.textContent = t("exit");
  updateLogoState();
}
function speakWelcome(ch) {
  try {
    window.speechSynthesis.cancel();
    const text = ch.welcome_en || ch.welcome_zh || `Hi, I'm ${ch.name}`;
    const u = new SpeechSynthesisUtterance(text || `Hi, I'm ${ch.name}`);
    u.lang = "en-US";
    u.rate = 0.95;
    window.speechSynthesis.speak(u);
  } catch (e) { console.warn("tts", e); }
}
function showEmpty(show) { $("#empty-state")?.classList.toggle("hidden", !show); }
function applyLayoutFromStorage() {
  try {
    const raw = localStorage.getItem("kids_l1_layout_v1");
    if (!raw) return;
    const s = JSON.parse(raw);
    const root = document.querySelector(".cabin");
    if (!root) return;
    const map = {
      "--topbar-h": (s.topbar_height ?? 64) + "px",
      "--side-w": (s.side_width ?? 112) + "px",
      "--char-img": (s.char_img ?? 74) + "px",
      "--logo-pct": (s.logo_3d_pct ?? 52) + "%",
      "--gap": (s.gap ?? 4) + "px",
      "--pad": (s.padding ?? 8) + "px",
      "--logo-text-h": (s.logo_text_h ?? 32) + "px",
      "--headline-size": (s.headline_size ?? 16) + "px",
      "--topbar-oy": (s.topbar_offset_y ?? 0) + "px",
      "--char-gap": (s.char_gap ?? 6) + "px",
    };
    for (const [k, v] of Object.entries(map)) root.style.setProperty(k, v);
  } catch (e) { console.warn("layout apply", e); }
}
function updateLogoState() {
  const btn = $("#btn-logo-start");
  document.getElementById("jt-dock")?.classList.toggle("locked", sessionActive);
  if (!btn) return;
  const ready = !!selectedId && !sessionActive;
  btn.disabled = !ready;
  btn.classList.toggle("pulse", !sessionActive);
  const logoImg = btn.querySelector(".logo-3d");
  if (logoImg) logoImg.classList.add("pulse-always");
  const tip = $("#empty-text");
  if (tip) {
    if (sessionActive) tip.textContent = "";
    else if (selectedId) tip.textContent = t("clickLogo");
    else tip.textContent = t("pickFriend");
  }
}
function makeCard(c) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "char-card" + (c.id === selectedId ? " active" : "");
  btn.innerHTML = `<div class="char-name">${c.name_zh || c.name}</div><img src="./assets/${c.display || c.ref}" alt="${c.name}" loading="lazy" />`;
  btn.onclick = () => onSelectCharacter(c.id);
  return btn;
}
function renderChars() {
  const left = $("#col-left");
  const right = $("#col-right");
  if (!left || !right) return;
  left.innerHTML = "";
  right.innerHTML = "";
  const list = characters.slice(0, 16);
  const mid = Math.ceil(list.length / 2);
  list.slice(0, mid).forEach((c) => left.appendChild(makeCard(c)));
  list.slice(mid).forEach((c) => right.appendChild(makeCard(c)));
}
async function onSelectCharacter(id) {
  if (id === selectedId && sessionActive) return;
  selectedId = id;
  renderChars();
  updateLogoState();
  if (sessionActive && realtimeClient) await switchCharacterLive(id);
}
async function switchCharacterLive(id) {
  const ch = getChar(id);
  if (!ch || !realtimeClient || switching) return;
  switching = true;
  setStatus(`${t("switchTo")} ${ch.name_zh || ch.name}…`);
  try {
    const file = await urlToFile("./assets/" + ch.ref, ch.ref);
    await realtimeClient.set({ prompt: ch.prompt, image: file, enhance: true });
    setStatus(`${t("performingWith")} ${ch.name}`);
    speakWelcome(ch);
  } catch (e) {
    console.warn(e);
    toast(`${t("switchFail")}: ${errText(e).slice(0, 40)}`);
  } finally { switching = false; }
}
async function detectPersonInFrame(videoEl) {
  if (!videoEl || videoEl.readyState < 2) return true;
  try {
    if (window.FaceDetector) {
      const fd = detectPersonInFrame._fd || (detectPersonInFrame._fd = new FaceDetector({ fastMode: true, maxDetectedFaces: 1 }));
      const faces = await fd.detect(videoEl);
      if (faces && faces.length > 0) return true;
    }
  } catch (_) {}
  return true;
}
function stopPresenceWatch() {
  presenceRunning = false;
  if (presenceTimer) { clearInterval(presenceTimer); presenceTimer = null; }
  absenceSince = null;
}
function startPresenceWatch() {
  stopPresenceWatch();
  presenceRunning = true;
  absenceSince = null;
  const video = $("#video-output");
  presenceTimer = setInterval(async () => {
    if (!sessionActive || !presenceRunning) return;
    let present = true;
    try { present = await detectPersonInFrame(video); } catch (_) { present = true; }
    const now = Date.now();
    if (present) { absenceSince = null; return; }
    if (absenceSince == null) absenceSince = now;
    const gone = now - absenceSince;
    if (gone >= ABSENCE_EXIT_MS) {
      stopPresenceWatch();
      await stopTransform(false);
      toast(t("autoEnd"));
    } else {
      setStatus(`${t("autoEndStatus")} ${Math.ceil((ABSENCE_EXIT_MS - gone) / 1000)}s`);
    }
  }, 400);
}
async function startCamera() {
  if (localStream) {
    const tracks = localStream.getVideoTracks?.() || [];
    if (localStream.active && tracks.some((tr) => tr.readyState === "live")) {
      $("#video-output").srcObject = localStream;
      return localStream;
    }
    try { localStream.getTracks().forEach((tr) => tr.stop()); } catch (_) {}
    localStream = null;
  }
  localStream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: "user", width: { ideal: 720 }, height: { ideal: 1280 }, frameRate: { ideal: 30 } },
  });
  const v = $("#video-output");
  v.srcObject = localStream;
  v.muted = true;
  await v.play().catch(() => {});
  return localStream;
}
async function urlToFile(path, name) {
  const res = await fetch(path);
  if (!res.ok) throw new Error("Cannot load " + path);
  const blob = await res.blob();
  return new File([blob], name, { type: blob.type || "image/png" });
}
function errText(e) {
  if (!e) return "Unknown error";
  if (typeof e === "string") return e;
  return e.message || e.code || String(e);
}
async function startTransform() {
  const ch = getChar(selectedId);
  if (!ch) return toast(t("pickFriend"));
  if (sessionActive) return;
  try { await getDecartToken(); }
  catch (e) {
    const m = errText(e);
    const msg = m.startsWith("msg:") ? m.slice(4) : m === "no-credit" ? t("noCredit") : t("unavailable");
    toast(msg);
    setStatus(msg);
    return;
  }
  const logoBtn = $("#btn-logo-start");
  if (logoBtn) logoBtn.disabled = true;
  setStatus(t("connecting"));
  try { await startCamera(); }
  catch (e) {
    toast(`${t("startFailCam")}: ${errText(e).slice(0, 40)}`);
    showEmpty(true);
    updateLogoState();
    return;
  }
  metering.beforeConnect(); // legacy fallback only: exactly today's start (before connect)
  let timeoutId;
  try {
    const model = models.realtime("lucy-latest");
    const client = createDecartClient({ apiKey: decartToken });
    const connectPromise = client.realtime.connect(localStream, {
      model,
      mirror: "auto",
      onRemoteStream: (remote) => {
        const v = $("#video-output");
        v.srcObject = remote;
        v.muted = true;
        v.play().catch(() => {});
        showEmpty(false);
      },
      onError: (err) => console.warn("[kids] realtime error", err),
    });
    const timeoutPromise = new Promise((_, reject) => { timeoutId = setTimeout(() => reject(new Error("Timeout")), 30000); });
    realtimeClient = await Promise.race([connectPromise, timeoutPromise]);
    clearTimeout(timeoutId);
    metering.afterConnect(); // session mode: seq 0 right after connect resolves
    setStatus(t("transforming"));
    const file = await urlToFile("./assets/" + ch.ref, ch.ref);
    await realtimeClient.set({ prompt: ch.prompt, image: file, enhance: true });
    sessionActive = true;
    startPresenceWatch();
    setStatus(`${t("performingWith")} ${ch.name}`);
    $("#btn-stop").classList.remove("hidden");
    updateLogoState();
    speakWelcome(ch);
  } catch (e) {
    clearTimeout(timeoutId);
    toast(`${t("transformFail")}: ${errText(e).slice(0, 50)}`);
    await stopTransform(false);
  } finally { updateLogoState(); }
}
async function requestStop() {
  if (!sessionActive) return;
  if (!window.confirm(t("endConfirm"))) return;
  await stopTransform(true);
}
async function stopTransform(showToast = true) {
  void metering.stop(); // final beat (session) or legacy one-shot report
  stopPresenceWatch();
  try { window.speechSynthesis?.cancel(); } catch (_) {}
  if (realtimeClient) {
    try { realtimeClient.disconnect(); } catch (_) {}
    realtimeClient = null;
  }
  sessionActive = false;
  switching = false;
  $("#btn-stop").classList.add("hidden");
  setStatus("", false);
  showEmpty(true);
  updateLogoState();
  try { await startCamera(); } catch (_) {}
  if (showToast) toast(t("ended"));
}
async function init() {
  applyI18n();
  const res = await fetch("./characters.json");
  const data = await res.json();
  characters = data.characters || [];
  applyLayoutFromStorage();
  renderChars();
  showEmpty(true);
  updateLogoState();
  $("#btn-logo-start").onclick = () => startTransform();
  $("#btn-stop").onclick = () => requestStop();
  const btnLang = $("#btn-lang");
  if (btnLang) {
    btnLang.textContent = "TRY ON";
    btnLang.onclick = () => { window.location.href = "../index.html"; };
  }
  try { await startCamera(); } catch (e) { console.warn("camera", e); }
  window.addEventListener("beforeunload", () => { void metering.stop({ viaBeacon: true }); try { realtimeClient?.disconnect(); } catch (_) {} });
}
init().catch((e) => { console.error(e); toast(errText(e)); });
