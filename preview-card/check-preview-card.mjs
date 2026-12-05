#!/usr/bin/env node
// Checks for the isolated /preview-card/ route.
//   node preview-card/check-preview-card.mjs               # unit + static + headless Chromium
//   node preview-card/check-preview-card.mjs --no-browser  # unit + static only
// Env: PREVIEW_CARD_SHOTS=<dir> screenshot dir (default: OS tmp dir), PLAYWRIGHT_MODULE=<path to playwright pkg>,
//      PLAYWRIGHT_CHROME=<chrome executable>. Playwright is NOT a dependency of this repo (static site, no package.json).
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeVtonLayout, genericCoverCrop, resolveFps, OBS_ROI,
  STATUS_OBS_CONTAIN, STATUS_GENERIC_COVER, isObsVirtualCameraLabel,
} from "./vton-in-math.js";
import {
  createHeartbeat, parseTokenResponse, tokenErrorCode, resolveIntervalS, stopText, DEFAULT_INTERVAL_S,
} from "./usage-heartbeat.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const PINNED_SHA = "424f015159b7b2cca6cacb471eaf6aae439bc1ab";
const NO_BROWSER = process.argv.includes("--no-browser");
const SHOTS = process.env.PREVIEW_CARD_SHOTS || path.join(os.tmpdir(), "preview-card-shots");

let failures = 0;
let passes = 0;
function ok(cond, name, detail = "") {
  if (cond) { passes++; console.log(`PASS  ${name}`); } else { failures++; console.log(`FAIL  ${name}${detail ? "  -> " + detail : ""}`); }
}
const near = (a, b, tol = 0.05) => Math.abs(a - b) <= tol;
function section(t) { console.log(`\n== ${t} ==`); }

// ------------------------------------------------------------------ 1. unit: computeVtonLayout
section("computeVtonLayout (Node, no DOM)");
{
  const on = { obsPresetEnabled: true, obsConfirmed: true, fps: 20 };
  const a = computeVtonLayout(1920, 1080, on);
  ok(a.status === STATUS_OBS_CONTAIN && a.reason === "preset-hit", "1920x1080 + preset ON -> obs-contain / preset-hit", JSON.stringify(a));
  ok(a.src.sx === 556 && a.src.sy === 1 && a.src.sw === 808 && a.src.sh === 1078, "1920x1080 ON: crop [556,1,808,1078]");
  ok(near(a.dst.dw, 720) && near(a.dst.dh, 960.5911) && near(a.dst.dx, 0) && near(a.dst.dy, 159.7045), "1920x1080 ON: dw=720 dh~960.5911 dx=0 dy~159.7045", JSON.stringify(a.dst));
  ok(near(a.dst.dy * 2 + a.dst.dh, 1280, 1e-9), "1920x1080 ON: top/bottom padding symmetric inside 1280");

  const b = computeVtonLayout(1280, 720, on);
  ok(b.status === STATUS_GENERIC_COVER && b.reason === "preset-miss", "1280x720 + ON -> generic-cover / preset-miss");
  ok(near(b.src.sw, 405) && near(b.src.sx, 437.5) && near(b.src.sy, 0) && near(b.src.sh, 720), "1280x720 ON: sw=405 sx=437.5 (no OBS ROI)", JSON.stringify(b.src));

  const c = computeVtonLayout(720, 1280, on);
  ok(c.status === STATUS_GENERIC_COVER && c.reason === "preset-miss", "720x1280 + ON -> generic-cover / preset-miss");
  ok(c.src.sx === 0 && c.src.sy === 0 && c.src.sw === 720 && c.src.sh === 1280, "720x1280 ON: full frame crop", JSON.stringify(c.src));

  const d = computeVtonLayout(1920, 1080, { obsPresetEnabled: false, fps: 20 });
  ok(d.status === STATUS_GENERIC_COVER && d.reason === "preset-off", "1920x1080 + OFF -> generic-cover / preset-off");
  ok(near(d.src.sw, 607.5) && near(d.src.sx, 656.25) && near(d.src.sh, 1080), "1920x1080 OFF: sw=607.5 sx=656.25", JSON.stringify(d.src));
  ok(d.dst.dx === 0 && d.dst.dy === 0 && d.dst.dw === 720 && d.dst.dh === 1280, "generic cover draws to (0,0,720,1280)");

  for (const [w, h] of [[1920, 1081], [1919, 1080], [1080, 1920], [3840, 2160], [640, 480]]) {
    const r = computeVtonLayout(w, h, on);
    ok(r.status === STATUS_GENERIC_COVER && r.reason === "preset-miss", `${w}x${h} + ON never uses the OBS ROI`);
  }
  const none = computeVtonLayout(0, 0, on);
  ok(none.status === STATUS_GENERIC_COVER && none.reason === "no-video" && none.src === null, "no measured size -> no-video, no crop");
  ok(computeVtonLayout(0, 0, { obsPresetEnabled: false }).reason === "preset-off", "no size + OFF -> preset-off");
  ok(computeVtonLayout(1920, 1080, { obsConfirmed: true }).reason === "preset-hit", "preset defaults to ON when omitted (OBS confirmed)");
  // Fix 3: the fixed OBS ROI needs a confirmed OBS source; default is generic.
  const plain = computeVtonLayout(1920, 1080);
  ok(plain.status === STATUS_GENERIC_COVER && plain.reason === "not-obs" && plain.obsConfirmed === false, "1920x1080, obsConfirmed omitted -> generic / not-obs");
  const webcam = computeVtonLayout(1920, 1080, { obsPresetEnabled: true, obsConfirmed: false, fps: 20 });
  ok(webcam.status === STATUS_GENERIC_COVER && near(webcam.src.sx, 656.25) && near(webcam.src.sw, 607.5) && webcam.backdrop === false && webcam.dst.dh === 1280, "normal 1080p webcam (C922) + preset ON -> generic crop, no OBS ROI", JSON.stringify(webcam.src));
  ok(computeVtonLayout(1280, 720, { obsConfirmed: true }).reason === "preset-miss", "confirmed OBS but 1280x720 -> preset-miss");
  ok(computeVtonLayout(1920, 1080, { obsPresetEnabled: false, obsConfirmed: true }).reason === "preset-off", "confirmed OBS + preset OFF -> preset-off");
  for (const l of ["OBS Virtual Camera", "OBS Virtual Camera (v4l2loopback)", "obs-virtual-cam"]) ok(isObsVirtualCameraLabel(l), `label "${l}" is OBS`);
  for (const l of ["Logi Virtual Cam", "ManyCam Virtual Webcam", "HD Pro Webcam C922", "Virtual Camera", "Jobs Cam", "", undefined]) ok(!isObsVirtualCameraLabel(l), `label "${l}" is NOT OBS`);
  ok(computeVtonLayout(1920, 1080, { fps: 20 }).fps === 20 && computeVtonLayout(1920, 1080, {}).fps === 20, "fps defaults to 20");
  ok(resolveFps("30") === 30 && resolveFps("abc") === 20 && resolveFps(0) === 20 && resolveFps(500) === 60, "resolveFps sanitises");
  ok(Object.isFrozen(OBS_ROI) && computeVtonLayout(1920, 1080).src !== OBS_ROI, "ROI constant is not handed out by reference");
  const g = genericCoverCrop(1920, 1080);
  ok(near(g.sx, 656.25) && near(g.sw, 607.5), "genericCoverCrop matches live vton-portrait.js math");
}

// ------------------------------------------------------------------ 1b. unit: usage heartbeat
section("usage heartbeat (Node, no DOM)");
{
  const mk = (over = {}) => {
    const sent = [];
    const clock = { t: 1_000_000 };
    const timers = [];
    const o = {
      sent, clock, timers, responses: [], beacons: [], stops: [],
    };
    const hb = createHeartbeat({
      now: () => clock.t,
      setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      clearTimer: () => {},
      send: async (body) => { sent.push(body); const r = o.responses.shift(); if (r === "fail") throw new Error("net"); return r || { ok: true, status: 200, json: { ok: true, continue: true } }; },
      beacon: (body) => { o.beacons.push(body); return true; },
      onStop: (r) => o.stops.push(r),
      ...over,
    });
    o.hb = hb;
    return o;
  };
  {
    const t = mk(); t.hb.start({ sessionId: "s-1", intervalS: 15 });
    ok(t.timers[0].ms === 15000, "interval from server (15s) arms the timer");
    t.clock.t += 15000; await t.hb.tick();
    t.clock.t += 15000; await t.hb.tick();
    t.clock.t += 15000; await t.hb.tick();
    ok(t.sent.map((b) => b.seq).join() === "0,1,2", "seq increments 0,1,2", JSON.stringify(t.sent));
    ok(t.sent.every((b) => b.feature === "tryon" && b.session_id === "s-1" && b.seconds === 15 && b.final === undefined), "each beat: feature tryon, session id, 15 s, no final");
    t.clock.t += 7000; await t.hb.stop();
    const f = t.sent[3];
    ok(f.seq === 3 && f.final === true && f.seconds === 7, "final beat: next seq, final:true, remaining 7 s", JSON.stringify(f));
    ok(!t.hb.isActive() && (await t.hb.stop()) === null && t.sent.length === 4, "stop is idempotent (no second final)");
  }
  {
    const t = mk(); t.hb.start({ sessionId: "s-2", intervalS: 15 });
    t.responses.push("fail", { ok: false, status: 500, json: null });
    t.clock.t += 15000; await t.hb.tick(); // network error
    t.clock.t += 15000; await t.hb.tick(); // 500
    t.clock.t += 15000; await t.hb.tick(); // ok, carries 15+15+15
    ok(t.sent.map((b) => b.seconds).join() === "15,30,45" && t.sent.map((b) => b.seq).join() === "0,1,2", "failed beats carry seconds forward to the next seq", JSON.stringify(t.sent));
    t.clock.t += 5000; await t.hb.tick();
    ok(t.sent[3].seconds === 5, "after a successful beat the carry is cleared");
    t.responses.push("fail"); t.clock.t += 10000; await t.hb.tick();
    t.clock.t += 2000; await t.hb.stop();
    ok(t.sent[5].final === true && t.sent[5].seconds === 12, "final beat includes carried seconds of a failed beat", JSON.stringify(t.sent[5]));
  }
  {
    const t = mk(); t.hb.start({ sessionId: "s-3", intervalS: 15 });
    t.responses.push({ ok: true, status: 200, json: { ok: true, continue: false, reason: "balance_empty" } });
    t.clock.t += 15000; await t.hb.tick();
    ok(t.stops.join() === "balance_empty" && !t.hb.isActive(), "continue:false stops the session and reports the reason");
    t.clock.t += 15000; await t.hb.tick(); await t.hb.stop();
    ok(t.sent.length === 1, "no further beats / final after continue:false", String(t.sent.length));
  }
  {
    const t = mk(); t.hb.start({ sessionId: "s-4", intervalS: 15 });
    t.clock.t += 20000; await t.hb.stop({ viaBeacon: true });
    ok(t.beacons.length === 1 && t.beacons[0].final === true && t.beacons[0].seconds === 20 && t.sent.length === 0, "pagehide: final beat goes through sendBeacon");
  }
  {
    const t = mk(); t.hb.start({ sessionId: "s-5", intervalS: 15 });
    let n = 0; for (let i = 0; i < 200; i++) { t.clock.t += 15000; await t.hb.tick(); n++; } // 50 minutes
    const total = t.sent.reduce((a, b) => a + b.seconds, 0);
    ok(t.sent.length === 200 && total === 3000 && t.hb.isActive(), "no 60 s cap: 50 min session keeps beating, total 3000 s", String(total));
  }
  {
    const t = mk(); t.hb.start({ sessionId: "s-7", intervalS: 15 });
    for (let i = 0; i < 4; i++) { t.clock.t += 15400; await t.hb.tick(); } // 61.6 s of real time
    t.clock.t += 300; await t.hb.stop(); // 61.9 s total
    const secs = t.sent.map((b) => b.seconds);
    ok(secs.every((x) => Number.isInteger(x)), "beats carry whole seconds only (server rounds each beat up)", secs.join());
    ok(secs.slice(0, 4).join() === "15,15,16,15" && secs[4] === 1 && secs.reduce((a, b) => a + b, 0) === 62, "fractions ride to the next beat; final rounds up (61.9 s -> 62 s)", secs.join());
  }
  {
    let release; const gate = new Promise((r) => { release = r; });
    const t = mk({ send: async (b) => { await gate; return { ok: true, status: 200, json: { continue: true } }; } });
    t.hb.start({ sessionId: "s-6", intervalS: 15 });
    t.clock.t += 15000; const a = t.hb.tick(); const b = t.hb.tick();
    release(); await a; await b;
    ok(t.hb.state().seq === 1, "overlapping ticks do not double-send");
  }
  {
    const t = mk(); const id = t.hb.start({ intervalS: undefined });
    ok(typeof id === "string" && id.length >= 16 && t.timers[0].ms === DEFAULT_INTERVAL_S * 1000, "no server session id/interval -> random client id, 15 s default");
    ok(resolveIntervalS(0) === 15 && resolveIntervalS("x") === 15 && resolveIntervalS(1) === 5 && resolveIntervalS(999) === 60 && resolveIntervalS(20) === 20, "resolveIntervalS clamps/defaults");
  }
  const pr = parseTokenResponse({ token: "test-token", usage_session_id: "abc", heartbeat_interval_s: 10 });
  ok(pr.token === "test-token" && pr.sessionId === "abc" && pr.intervalS === 10, "parseTokenResponse reads usage_session_id / heartbeat_interval_s");
  const old = parseTokenResponse({ token: "test-token" });
  ok(old.sessionId === null && old.intervalS === 15, "old token response (no new fields) still works");
  ok(tokenErrorCode(403, { error: "forbidden" }) === "" && tokenErrorCode(403, null) === "", "tokenErrorCode: a plain 403 (cookie/origin guard) is not reported as cabin disabled");
  ok(tokenErrorCode(402, { error: "balance_empty" }) === "balance_empty" && tokenErrorCode(403, { error: "cabin_disabled" }) === "cabin_disabled" && tokenErrorCode(500, null) === "" && tokenErrorCode(200, { error: "x" }) === "", "tokenErrorCode maps 402/403");
  ok(/额度/.test(stopText("balance_empty", false)) && /停用/.test(stopText("cabin_disabled", false)) && /Credits/.test(stopText("balance_empty", true)), "stop texts per reason / language");
}

// ------------------------------------------------------------------ 2. static
section("static checks");
const files = readdirSync(HERE).filter((f) => /\.(js|mjs|html|css|md)$/.test(f));
const read = (f) => readFileSync(path.join(HERE, f), "utf8");
for (const f of files.filter((f) => /\.(js|mjs)$/.test(f))) {
  try { execFileSync(process.execPath, ["--check", path.join(HERE, f)], { stdio: "pipe" }); ok(true, `node --check ${f}`); }
  catch (e) { ok(false, `node --check ${f}`, String(e.stderr || e.message)); }
}
{
  const html = read("index.html");
  ok(!/force-cam/.test(html) && !/ui-over-video/.test(html), "index.html has no reference to force-cam.js / ui-over-video.css");
  ok(!/cabin-aspect/.test(html), "index.html does not load cabin-aspect.*");
  const linked = [...html.matchAll(/(?:href|src)="([^"]+)"/g)].map((m) => m[1]).filter((u) => /\.(css|js)(\?|$)/.test(u));
  ok(linked.every((u) => u.startsWith("./")), "only preview-card files are loaded (no root usage-client.js: it caps at 60 s)", linked.join(", "));
  const others = files.filter((f) => !/^check-preview-card\.mjs$|^README\.md$/.test(f)).map(read).join("\n");
  ok(!/force-cam\.js|ui-over-video\.css|cabin-aspect\.css/.test(others), "no force-cam / ui-over-video / cabin-aspect reference in runtime files");
  ok(!/import\s*\(/.test(others.replace(/await import\(URL\.createObjectURL/g, "")), "no dynamic imports other than the patched core blob");
  const app = read("app.js");
  // Fix 1: no public metering bypass anywhere in runtime code, docs or tests' fixtures.
  const runtime = files.filter((f) => /\.(js|html|css)$/.test(f)).map(read).join("\n");
  ok(!/usage=0|usageOn|get\(["']usage["']\)/.test(runtime), "no ?usage=0 / usageOn metering bypass in runtime files");
  ok(!/usage=0/.test(read("README.md")), "README does not advertise a usage bypass");
  ok(!/UsageClient/.test(runtime), "preview-card no longer uses the 60 s-capped root UsageClient");
  ok(!/searchParams|location\.search|URLSearchParams/.test(read("usage-heartbeat.js")), "usage-heartbeat.js reads no URL params / flags");
  ok(app.includes("__jtHb?.start()") && app.includes("__jtHb?.stop()") && app.includes("usage-heartbeat.js"), "app.js wires heartbeat start/stop");
  // Fix 3: OBS ROI only for confirmed OBS sources.
  ok(/obsConfirmed/.test(read("vton-in.js")) && /isObsVirtualCameraLabel/.test(read("vton-in.js")) && /track\.label/.test(read("cam-gate.js")), "vton-in uses the live track label for OBS confirmation");
  ok(!/\/obs\|virtual/.test(read("cam-gate.js")), "cam-gate no longer treats any virtual camera as OBS");
  ok(app.includes('"../catalog.json"') && app.includes('"../layout.json"') && app.includes('"../assets/"'), "app.js rewrites to ../catalog.json, ../layout.json, ../assets/");
  ok(app.includes(`@${PINNED_SHA}/app.js`), "app.js loads the pinned core SHA");
  ok(app.includes("https://live.medhug.ai/api/decart-token") && app.includes('credentials: "include"'), "fresh token fetch (credentials include)");
  const reasonBody = app.slice(app.indexOf("function reasonFromError"), app.indexOf("window.__jtTryonReasonFrom")).replace(/\/\/.*$/gm, "");
  ok(reasonBody.indexOf('blob.includes("timeout")') < reasonBody.indexOf('blob.includes("credit")') && reasonBody.includes('blob.includes("timeout")') && reasonBody.includes('blob.includes("credit")'), "reasonFromError checks timeout before credit");
  ok(reasonBody.indexOf("notreadable") < reasonBody.indexOf("notallowed") && reasonBody.includes("texts.busy") && reasonBody.includes("texts.denied"), "reasonFromError classifies NotReadableError as busy, not permission");
  ok(reasonBody.includes("texts.noFrame") && reasonBody.indexOf("camnoframe") < reasonBody.indexOf('blob.includes("timeout")'), "reasonFromError classifies no-frame before generic timeout");
  ok(reasonBody.includes("const weak") && reasonBody.includes("if (weak) add(window.__jtLastCamError)"), "reasonFromError only uses __jtLastCamError when the current error is weak");
  ok(app.includes("count === 1") && app.includes("expectedCount"), "patch helper defaults to strict unique matches");
  const gate = read("cam-gate.js");
  ok(/picked\.obs/.test(gate) && /ideal:\s*1920/.test(gate) && /ideal:\s*1080/.test(gate) && /resizeMode:\s*"none"/.test(gate), "cam-gate requests 1920×1080 resizeMode none for OBS");
  const obsLit = gate.slice(gate.indexOf("picked.obs"), gate.indexOf("width: { ideal: 720 }"));
  ok(obsLit.includes("1920") && obsLit.includes('resizeMode: "none"') && !obsLit.includes("aspectRatio"), "OBS constraint branch has no aspectRatio 9/16", obsLit.slice(0, 240));
  const css = read("preview-card.css");
  ok(/grid-auto-rows:\s*max-content/.test(css), "explore grid sets grid-auto-rows: max-content");
  ok(/\.left-panel\.collapsed \.rail-current \{[^}]*display:\s*flex/.test(css), "collapsed rail keeps .rail-current visible");
  ok(app.includes("if(!window.__jtConn.isCurrent(__gen))return;window.__jtConn.invalidate()"), "stale catch does not invalidate a newer generation");
  ok(app.includes("AbortError") && app.includes("if(!window.__jtConn.isCurrent(__gen)||!cameraEnabled)") && app.includes("__jtLastCamError"), "connectApiAndTry rechecks generation after startLocalCamera");
  ok(app.includes("__jtCamGate?.markOff(!0)"), "toggleCamera off notifies cam-gate (user-off)");
  ok(/markOff/.test(gate) && /AbortError/.test(gate) && /Camera closed while opening/.test(gate) && /camEpoch/.test(gate), "cam-gate aborts late getUserMedia after camera off");
  const abortBody = gate.slice(gate.indexOf("function abortOwn"), gate.indexOf("function isFresh"));
  ok(abortBody.includes("getTracks") && !abortBody.includes("jtPortraitIn") && !abortBody.includes("__jtCamSettings"), "stale gum abort stops only its own stream (no global wipe)", abortBody.slice(0, 200));
  ok(app.includes("start-local-camera-req") && app.includes("__jtCamStart") && app.includes("__req!==window.__jtCamStart"), "startLocalCamera only assigns/clears localStream if still the latest request");
  ok(/html\.is-fullscreen-compare \.left-panel\.collapsed \.rail-current \{[^}]*display:\s*flex/.test(css), "fullscreen compact .rail-current only in collapsed rail");
  ok(!/html\.is-fullscreen-compare \.left-panel \.rail-current \{/.test(css), "fullscreen compact name is not applied when the rail is expanded");
  ok(/toggle-camera-off[\s\S]{0,900}setStatusKey/.test(app) && /toggle-camera-off[\s\S]{0,900}status_camera/.test(app), "toggleCamera off resets #status");
  ok(app.includes("if(!localStream){window.__jtTryonReason") && app.includes("__jtLastCamError"), "connectApiAndTry surfaces the last camera error instead of 'no camera stream'");
  const vin = read("vton-in.js");
  ok(vin.includes("const g = ++inputGen") && vin.includes("if (g !== inputGen || srcVideo.srcObject !== stream) return null"), "fromStream checks inputGen after play() and skips stale completion");
  ok(vin.includes("const g = ++inputGen") && vin.indexOf("const g = ++inputGen") < vin.indexOf("if (!stream)"), "inputGen increments on every fromStream call including null");
  ok(gate.includes("function failCurrent") && gate.includes("jtPortraitIn(null)") && gate.includes("__jtCamUserOff") && gate.includes("请先打开摄像头"), "cam-gate fails the current request cleanly and hints when camera is off");
  ok(gate.includes("function onSessionEnd") && gate.includes("#btn-end-close") && !gate.includes("#btn-end, #btn-end-close, #btn-session-done, #btn-end-link"), "session-end policy is only on 完成, not the combined End selector");
  ok(gate.includes('const CAM_AFTER_SESSION = "on"') && gate.includes("function camAfterSession") && gate.includes("camAfterSession"), "CAM_AFTER_SESSION default is on and is readable at runtime");
  ok(gate.includes("function resolvePortraitTimeout") && gate.includes('get("camTimeoutMs")') && gate.includes("6000") && gate.includes("2000") && gate.includes("15000"), "portrait timeout default is 6000ms; camTimeoutMs is clamped to 2000–15000");
  const restorePatch = app.slice(app.indexOf("restore-cam-user-off"), app.indexOf("hold-session-end"));
  ok(restorePatch.includes("__jtCamUserOff") && restorePatch.includes("setCameraOffStage(!0)") && restorePatch.includes("return") && !restorePatch.includes("jtCamOn"), "restoreLocalCamera stays off when __jtCamUserOff is set (no jtCamOn)");
  ok(app.includes("hold-session-end") && app.includes("onSessionEnd") && app.includes("cam-force-off") && app.includes("__jtForceCamOff"), "hold auto-finish calls onSessionEnd; failCurrent can force the core button off");
  const markOffBody = gate.slice(gate.indexOf("function markOff"), gate.indexOf("function clearUserOff"));
  ok(markOffBody.includes("getTracks") && markOffBody.includes("__jtRawStream"), "markOff immediately stops the current request stream");
  ok(gate.includes("function cameraIsLive") && gate.includes("!cameraIsLive()"), "try-on intercept is skipped when the camera is actually live");
  ok(gate.includes("function closeProductModal") && gate.includes("Turn the camera on first"), "blocked 试穿 closes the product modal and has an English hint");
  ok(gate.includes("CamNoFrame") && gate.includes("no camera frames") && gate.includes("withTimeout") && gate.includes("PORTRAIT_MS"), "jtPortraitIn waits have a timeout and no-frame error");
  ok(gate.includes("__jtLastCamError = null") && app.includes("restore-cam-user-off") && app.includes("hold-ms") && app.includes("cam-button-aria"), "last cam error is cleared and session-restore patches exist");

  const secretRe = /(sk-[A-Za-z0-9]{16,}|eyJ[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{12,}|api[_-]?key["']?\s*[:=]\s*["'][A-Za-z0-9_\-]{16,}["']|Bearer\s+[A-Za-z0-9._-]{16,})/i;
  ok(!files.some((f) => f !== "check-preview-card.mjs" && secretRe.test(read(f))), "no key/token-looking strings in preview-card files");
  ok(readFileSync(path.join(REPO, "config.js"), "utf8").includes('DECART_API_KEY = ""'), "root config.js still has an empty key");
}
{
  const git = (...a) => execFileSync("git", a, { cwd: REPO, encoding: "utf8" }).trim();
  let names = [];
  try {
    names = [...git("diff", "--name-only", "origin/main").split("\n"), ...git("ls-files", "--others", "--exclude-standard").split("\n")].filter(Boolean);
  } catch (e) { ok(false, "git diff origin/main", String(e.message)); }
  // The only allowed path outside preview-card/ is this route's own read-only CI workflow.
  const allowed = (n) => n.startsWith("preview-card/") || n === ".github/workflows/preview-card-check.yml";
  ok(names.length > 0 && names.every(allowed), "changed/untracked paths are ONLY under preview-card/ (+ its CI workflow)", names.filter((n) => !allowed(n)).join(", "));
  const staged = git("diff", "--name-only", "--cached");
  ok(staged === "" || staged.split("\n").every((n) => n.startsWith("preview-card/")), "nothing outside preview-card/ is staged");
  ok(!names.some((n) => /package(-lock)?\.json$|node_modules/.test(n)), "no package.json / node_modules added");
}

if (NO_BROWSER) { finish(); }

// ------------------------------------------------------------------ 3. browser
section("headless Chromium @ 1440x2560, dpr 1.5");

function loadPlaywright() {
  const cands = [process.env.PLAYWRIGHT_MODULE, "playwright"];
  try { cands.push(path.join(execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(), "playwright")); } catch { /* ignore */ }
  cands.push(path.join(os.homedir(), ".local/lib/node_modules/playwright"));
  const req = createRequire(import.meta.url);
  for (const c of cands.filter(Boolean)) { try { return req(c); } catch { /* next */ } }
  throw new Error("playwright module not found (set PLAYWRIGHT_MODULE)");
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
    s.on("error", reject);
  });
}

const STUB_SDK = `
export const models = { realtime: (name) => ({ __model: name }) };
export function createDecartClient(opts) {
  window.__stub = window.__stub || { calls: [] };
  window.__stub.apiKey = opts && opts.apiKey;
  return { realtime: { connect: async (stream, o) => {
    const id = window.__stub.connectStarted = (window.__stub.connectStarted || 0) + 1;
    const delay = (window.__stubConnectDelays && window.__stubConnectDelays.length)
      ? Number(window.__stubConnectDelays.shift())
      : (Number(window.__stubConnectDelay) || 0);
    if (delay) await new Promise((r) => setTimeout(r, delay));
    if (window.__connectThrow) throw new Error(String(window.__connectThrow));
    const client = {
      id,
      set: async (a) => { window.__stub.calls.push({ prompt: a.prompt, enhance: a.enhance, image: a.image && a.image.name, imageType: a.image && a.image.type, id }); },
      disconnect: () => {
        window.__stub.disconnected = (window.__stub.disconnected || 0) + 1;
        window.__stub.disconnectedIds = window.__stub.disconnectedIds || [];
        window.__stub.disconnectedIds.push(id);
      },
    };
    window.__stub.lastClient = client;
    window.__stub.connectStream = stream;
    window.__stub.connectOpts = { model: o.model && o.model.__model, mirror: o.mirror, hasOnRemote: typeof o.onRemoteStream === "function" };
    const remote = new MediaStream(stream.getVideoTracks());
    window.__stub.remote = remote;
    window.__stub.remotes = window.__stub.remotes || {};
    window.__stub.remotes[id] = remote;
    if (typeof o.onRemoteStream === "function") o.onRemoteStream(remote);
    return client;
  } } };
}`;

const SYNTH = `
window.__makeSynth = (w, h) => {
  const c = document.createElement("canvas"); c.width = w; c.height = h;
  const g = c.getContext("2d");
  let t = 0;
  const paint = () => {
    t++;
    g.fillStyle = "#c01010"; g.fillRect(0, 0, c.width, c.height);          // outside any ROI: red
    if (c.width === 1920 && c.height === 1080) { g.fillStyle = "#10a030"; g.fillRect(556, 1, 808, 1078); } // ROI: green
    else { g.fillStyle = "#10a030"; g.fillRect(c.width * 0.3, 0, c.width * 0.4, c.height); }
    g.fillStyle = "#e8d5b5"; g.beginPath(); g.ellipse(c.width / 2, c.height * 0.2, c.height * 0.07, c.height * 0.09, 0, 0, 7); g.fill();
    g.fillStyle = "#ddd"; g.fillRect(c.width / 2 - c.height * 0.12, c.height * 0.28, c.height * 0.24, c.height * 0.5);
    g.fillStyle = "#fff"; g.fillRect((t * 7) % c.width, c.height - 12, 12, 12);   // keeps frames coming
  };
  paint();
  const timer = setInterval(paint, 40);
  const stream = c.captureStream(25);
  return { canvas: c, stream, stop: () => clearInterval(timer) };
};`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const box = async (page, sel) => page.$eval(sel, (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, r: r.right, b: r.bottom }; });
const intersects = (a, b) => a.x < b.r - 0.5 && b.x < a.r - 0.5 && a.y < b.b - 0.5 && b.y < a.b - 0.5;
async function cardOverlap(page) {
  return page.$$eval("#explore-list .explore-card:not(.placeholder)", (cs) => {
    const rects = cs.map((c, i) => {
      const r = c.getBoundingClientRect();
      const st = getComputedStyle(c);
      return { i, x: r.x, y: r.y, w: r.width, h: r.height, r: r.right, b: r.bottom, disp: st.display, vis: st.visibility };
    }).filter((r) => r.w > 1 && r.h > 1 && r.disp !== "none" && r.vis !== "hidden");
    const overlaps = [];
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i], b = rects[j];
        if (a.x < b.r - 0.5 && b.x < a.r - 0.5 && a.y < b.b - 0.5 && b.y < a.b - 0.5) overlaps.push([a.i, b.i, a, b]);
      }
    }
    return { n: rects.length, overlaps };
  });
}

const { chromium } = loadPlaywright();
const port = await freePort();
const server = spawn("python3", ["-m", "http.server", String(port), "--bind", "127.0.0.1"], { cwd: REPO, stdio: "ignore" });
const BASE = `http://127.0.0.1:${port}`;
for (let i = 0; i < 50; i++) { try { const r = await fetch(`${BASE}/preview-card/index.html`); if (r.ok) break; } catch { /* wait */ } await sleep(100); }
mkdirSync(SHOTS, { recursive: true });

const pinnedCore = execFileSync("git", ["show", `${PINNED_SHA}:app.js`], { cwd: REPO, encoding: "utf8", maxBuffer: 1 << 26 });
const chromePath = process.env.PLAYWRIGHT_CHROME || (existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : undefined);
const browser = await chromium.launch({
  headless: true,
  executablePath: chromePath,
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required", "--no-sandbox"],
});

async function newPage(query = "", { stubs = true, testCam = "" } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 2560 }, deviceScaleFactor: 1.5, permissions: ["camera"] });
  const page = await ctx.newPage();
  const errors = [];
  const usageHits = [];
  const mock = { token: { status: 200, body: { token: "test-token", usage_session_id: "test-session", heartbeat_interval_s: 15 } }, hbContinue: true, hbReason: "balance_empty", legacy: [] };
  page.on("console", (m) => { if (m.type() === "error") errors.push(`console.error: ${m.text()}`); });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  const cors = (route, extra = {}) => ({
    "access-control-allow-origin": route.request().headers().origin || "*",
    "access-control-allow-credentials": "true",
    "access-control-allow-headers": "content-type",
    ...extra,
  });
  // Test-only mocks (production preview code is unchanged): pinned core from git, SDK stub, live.medhug.ai API.
  await ctx.route(`https://cdn.jsdelivr.net/gh/jtsgai/medhug-cabin@${PINNED_SHA}/app.js`, (r) =>
    r.fulfill({ status: 200, contentType: "text/javascript", body: pinnedCore }));
  await ctx.route("https://esm.sh/@decartai/sdk", (r) => r.fulfill({ status: 200, contentType: "text/javascript", headers: { "access-control-allow-origin": "*" }, body: STUB_SDK }));
  await ctx.route("https://live.medhug.ai/**", async (r) => {
    const url = r.request().url();
    if (r.request().method() === "OPTIONS") return r.fulfill({ status: 204, headers: cors(r) });
    if (url.endsWith("/api/decart-token")) return r.fulfill({ status: mock.token.status, contentType: "application/json", headers: cors(r), body: JSON.stringify(mock.token.body) });
    // Heartbeat metering (contract). usageHits keeps every metering POST body.
    if (url.endsWith("/api/usage/heartbeat")) { usageHits.push(r.request().postData()); return r.fulfill({ status: 200, contentType: "application/json", headers: cors(r), body: JSON.stringify(mock.hbContinue ? { ok: true, continue: true } : { ok: true, continue: false, reason: mock.hbReason }) }); }
    if (url.endsWith("/api/usage")) { mock.legacy.push(r.request().postData()); return r.fulfill({ status: 204, headers: cors(r) }); }
    if (url.endsWith("/api/cabin-owner")) return r.fulfill({ status: 200, contentType: "application/json", headers: cors(r), body: JSON.stringify({ used_minutes: 0 }) });
    return r.fulfill({ status: 404, headers: cors(r) });
  });
  if (!stubs) await ctx.unroute("https://esm.sh/@decartai/sdk");
  await page.addInitScript(`
    window.__jtTestCam = ${JSON.stringify(testCam || "")};
    window.__counts = { gum: 0, capture: 0 };
    window.__gumConstraints = [];
    window.__gumStreams = [];
    const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    const enu = navigator.mediaDevices.enumerateDevices.bind(navigator.mediaDevices);
    navigator.mediaDevices.enumerateDevices = async () => {
      const real = await enu().catch(() => []);
      if (window.__jtTestCam === "obs") {
        return [{ deviceId: "obs-virtual", kind: "videoinput", label: "OBS Virtual Camera", groupId: "obs" }, ...real];
      }
      if (window.__jtTestCam === "c922") {
        return [{ deviceId: "c922-cam", kind: "videoinput", label: "HD Pro Webcam C922", groupId: "c922" }, ...real];
      }
      return real;
    };
    const _play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      const skip = this.id === "video-output" || this.id === "attract-video";
      if (!skip && window.__playDelays && window.__playDelays.length && this.srcObject) {
        const d = window.__playDelays.shift();
        (window.__playLog ||= []).push({ d, t: performance.now() | 0 });
        const self = this;
        if (window.__playMode === "hang") return new Promise((r) => setTimeout(r, d)).then(() => _play.call(self));
        const p = _play.call(self);
        return p.then((v) => new Promise((r) => setTimeout(() => r(v), d)), (e) => {
          (window.__playLog ||= []).push({ rejected: String(e && e.name), t: performance.now() | 0 });
          throw e;
        });
      }
      return _play.call(this);
    };
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      window.__counts.gum++;
      try { window.__gumConstraints.push(JSON.parse(JSON.stringify(constraints || {}))); } catch { window.__gumConstraints.push(constraints); }
      const gumIdx = window.__counts.gum - 1;
      const gumDelay = (window.__gumDelays && window.__gumDelays.length)
        ? Number(window.__gumDelays.shift())
        : (Number(window.__gumDelay) || 0);
      if (gumDelay) await new Promise((r) => setTimeout(r, gumDelay));
      const throwName = window.__gumThrows && window.__gumThrows[gumIdx];
      if (throwName) {
        const err = typeof DOMException === "function"
          ? new DOMException("Could not start video source", throwName)
          : Object.assign(new Error("Could not start video source"), { name: throwName });
        throw err;
      }
      const empty = window.__gumEmpty && (window.__gumEmpty[gumIdx] || window.__gumEmpty === true);
      if (empty) {
        const stream = new MediaStream();
        window.__gumStreams.push(stream);
        return stream;
      }
      const frameless = window.__gumFrameless && (window.__gumFrameless[gumIdx] || window.__gumFrameless === true);
      if (frameless) {
        const c = document.createElement("canvas");
        c.width = 640; c.height = 480;
        const stream = c.captureStream(0);
        window.__gumStreams.push(stream);
        return stream;
      }
      let stream;
      if (window.__jtTestCam === "obs") {
        const v = (constraints && constraints.video) || {};
        const w = v.width && (v.width.ideal || v.width);
        const h = v.height && (v.height.ideal || v.height);
        if (w === 1920 && h === 1080) {
          const s = window.__makeSynth(1920, 1080);
          window.__obsSynth = s;
          stream = s.stream;
          Object.defineProperty(stream.getVideoTracks()[0], "label", { value: "OBS Virtual Camera" });
        }
      }
      if (window.__jtTestCam === "c922") {
        // normal webcam that happens to deliver 1920x1080 (label is NOT OBS)
        const s = window.__makeSynth(1920, 1080);
        stream = s.stream;
        Object.defineProperty(stream.getVideoTracks()[0], "label", { value: "HD Pro Webcam C922" });
      }
      if (!stream) stream = await gum(constraints);
      window.__gumStreams.push(stream);
      return stream;
    };
    const cap = HTMLCanvasElement.prototype.captureStream;
    HTMLCanvasElement.prototype.captureStream = function (...a) { if (this.id === "vton-in-canvas") window.__counts.capture++; return cap.apply(this, a); };
  ` + SYNTH);
  await page.goto(`${BASE}/preview-card/${query}`, { waitUntil: "load" });
  await page.waitForFunction(() => document.querySelectorAll("#explore-list .explore-card").length > 0, null, { timeout: 15000 });
  return { ctx, page, errors, usageHits, mock };
}

let main;
try {
  main = await newPage();
  const { page, errors } = main;

  // ---- layout, 2x default
  section("layout: 标准 2× (default)");
  ok((await page.evaluate(() => document.documentElement.getAttribute("data-display-mode"))) === "2", "default data-display-mode is 2");
  ok((await page.evaluate(() => document.documentElement.style.getPropertyValue("--cabin-dpr"))) === "1.5", "--cabin-dpr written from devicePixelRatio (1.5)");
  ok((await page.evaluate(() => document.documentElement.getAttribute("data-dpr"))) === "1.5", "data-dpr=1.5 on <html>");
  let card = await box(page, "#tryon-card");
  ok(near(card.w, 960, 0.5) && near(card.h, 1706.67, 0.5), "2× card is 960×1706.67", JSON.stringify(card));
  ok(card.w < 1440 - 300, "2× card does not fill the 1440px width", `w=${card.w}`);
  ok(near(card.x, 32, 0.5) && near(card.y, 426.67, 0.5), "2× card at x=32, y=426.67", `x=${card.x} y=${card.y}`);
  let rail = await box(page, "#pc-rail-col");
  ok(near(rail.x, 1008, 0.5) && near(rail.w, 400, 0.5), "2× rail is 400px wide at x=1008 (right of card)", JSON.stringify(rail));
  ok(near(rail.h, card.h, 0.5) && near(rail.y, card.y, 0.5), "2× rail has the same height as the card", JSON.stringify(rail));
  ok(near(card.r + 16, rail.x, 0.5) && near(rail.r + 32, 1440, 0.5), "2× horizontal budget 32+960+16+400+32 = 1440");
  ok((await page.$eval("#video-output", (v) => getComputedStyle(v).objectFit)) === "contain", "2× #video-output object-fit: contain");
  ok((await page.$eval("#video-output", (v) => getComputedStyle(v).position)) !== "fixed", "#video-output is not position:fixed");
  const lp = await box(page, "#left-panel");
  ok(lp.x >= card.r, "#left-panel sits to the RIGHT of the card", `lp.x=${lp.x} card.r=${card.r}`);
  const cols = await page.$$eval("#explore-list .explore-card", (cs) => [...new Set(cs.map((c) => Math.round(c.getBoundingClientRect().x)))].length);
  ok(cols === 2, "garment grid has 2 columns", `cols=${cols}`);
  ok((await page.$$eval("#cat-tabs .cat-tab", (t) => t.length)) === 4, "category tabs rendered");
  ok((await page.$$eval("#explore-list img", (imgs) => imgs.every((i) => i.getAttribute("src").startsWith("../assets/")))), "thumb src use ../assets/");
  await page.waitForFunction(() => [...document.images].every((i) => !i.src || i.complete), null, { timeout: 15000 }).catch(() => {});
  const imgs = await page.evaluate(() => { const l = [...document.images].filter((i) => i.getAttribute("src")); return { n: l.filter((i) => i.naturalWidth > 0).length, broken: l.filter((i) => i.complete && i.naturalWidth === 0).map((i) => i.src) }; });
  ok(imgs.n > 0 && imgs.broken.length === 0, "images load (no broken asset paths; lazy ones may be pending)", JSON.stringify(imgs));
  const ctrl = await box(page, "#pc-controls");
  ok(!intersects(ctrl, card), "mode/preset controls do not overlap the card", JSON.stringify({ ctrl, card }));
  const overlap2 = await cardOverlap(page);
  ok(overlap2.n >= 4 && overlap2.overlaps.length === 0, "2× garment cards do not overlap", JSON.stringify(overlap2));
  ok(await page.evaluate(() => window.__jtPreviewPatchReport.every((p) => p.ok) && window.__jtPreviewPatchReport.length >= 15), "all loader patches matched the pinned core");
  const patchReport = await page.evaluate(() => window.__jtPreviewPatchReport);
  const exactCounts = {
    "config-import": 1, "token-inject": 1, "connect-input": 1, "disconnect-usage": 1,
    "skip-empty-key": 1, "end-usage": 1, "toast-reason": 1, "import-config": 0,
    "import-i18n": 1, "assets": 9, "catalog": 1, "layout": 1, "attract-paths": 1,
    "attract-playlist": 1, "applyLayoutVars-noop": 1, "showLocalPreview": 1,
    "attract-initial-mode": 1, "attract-flag": 1, "attract-noop": 1,
    "connect-begin": 1, "onRemoteStream-gen": 1, "connect-assign-gen": 1,
    "start-local-camera-req": 1, "start-camera-gen-guard": 1, "timeout-error-text": 1, "connect-catch-invalidate": 1, "race-succeed": 1,
    "confirm-try-guard": 1, "toggle-camera-off": 1,
    "restore-cam-user-off": 1, "hold-session-end": 1, "cam-force-off": 1, "hold-ms": 1, "cam-button-aria": 1,
  };
  for (const [name, count] of Object.entries(exactCounts)) {
    const entry = patchReport.find((p) => p.name === name);
    ok(entry && entry.ok && entry.count === count, `patch ${name} count === ${count}`, JSON.stringify(entry));
  }
  ok((await page.evaluate(() => document.querySelector(".cabin-stage").style.width)) === "", "applyLayoutVars is a no-op (.cabin-stage keeps no inline width)");
  ok(await page.evaluate(() => !document.querySelector('script[src*="force-cam"], link[href*="ui-over-video"]')), "DOM has no force-cam / ui-over-video");
  await page.screenshot({ path: path.join(SHOTS, "preview-2x.png") });

  // ---- synthetic input pipeline
  section("input pipeline with synthetic streams");
  await page.evaluate(async () => {
    window.__s1 = window.__makeSynth(1920, 1080);
    await window.jtPortraitIn(window.__s1.stream, { obsConfirmed: true });
  });
  const canvasSize = () => page.evaluate(() => { const c = window.__jtVton.getCanvas(); return [c.width, c.height]; });
  ok(JSON.stringify(await canvasSize()) === "[720,1280]", "offscreen vton canvas is 720×1280");
  await page.waitForFunction(() => window.__jtVtonStatus && window.__jtVtonStatus.videoWidth === 1920, null, { timeout: 8000 });
  let st = await page.evaluate(() => window.__jtVtonStatus);
  ok(st.status === "obs-contain" && st.reason === "preset-hit" && st.label === "预设已命中", "1920×1080 + ON -> 预设已命中", JSON.stringify(st));
  ok((await page.textContent("#obs-preset-status")) === "预设已命中", "UI badge shows 预设已命中");
  ok(st.fps === 20, "default fps is 20", String(st.fps));
  const px = (x, y) => page.evaluate(([x, y]) => { window.__jtVton.drawNow(); const d = window.__jtVton.getCanvas().getContext("2d").getImageData(x, y, 1, 1).data; return [d[0], d[1], d[2]]; }, [x, y]);
  let top = await px(360, 20), mid = await px(360, 1100), centre = await px(300, 700);
  ok(top[0] < 60 && top[1] < 90 && top[2] < 60, "OBS contain: top padding is dark (not source red / bright)", JSON.stringify(top));
  ok(mid[1] > 100 && mid[0] < 80, "OBS contain: ROI content (green) drawn inside the canvas", JSON.stringify(mid));
  ok(await page.evaluate(() => window.__jtVtonIn === window.__jtVton.getStream() && !!window.__jtVtonIn), "window.__jtVtonIn is the canvas stream");
  const trackInfo = () => page.evaluate(() => { const t = window.__jtVtonIn.getVideoTracks()[0]; const s = t.getSettings(); return { id: t.id, w: s.width, h: s.height, state: t.readyState }; });
  const t0 = await trackInfo();
  ok(t0.state === "live" && (t0.w === 720 || t0.w === undefined) && (t0.h === 1280 || t0.h === undefined), "canvas track settings 720×1280", JSON.stringify(t0));
  await page.evaluate(() => { const v = document.getElementById("video-output"); v.srcObject = window.__jtVtonIn; });
  await sleep(400);
  await page.screenshot({ path: path.join(SHOTS, "preview-2x-obs-contain.png") });

  // toggle OFF
  await page.click("#obs-preset-toggle");
  st = await page.evaluate(() => window.__jtVtonStatus);
  ok(st.reason === "preset-off" && st.status === "generic-cover", "toggle OFF -> generic cover / preset-off", JSON.stringify(st));
  ok((await page.textContent("#obs-preset-status")) === "预设已关闭", "UI badge shows 预设已关闭");
  top = await px(360, 20);
  ok(top[1] > 100 && top[0] < 80, "preset OFF: top row now source content (generic cover, no padding)", JSON.stringify(top));
  ok(near(st.src.sx, 656.25) && near(st.src.sw, 607.5), "preset OFF at 1920×1080 uses sx=656.25 sw=607.5", JSON.stringify(st.src));
  await page.click("#obs-preset-toggle");
  st = await page.evaluate(() => window.__jtVtonStatus);
  ok(st.reason === "preset-hit", "toggle ON again -> preset-hit");

  // same stream changes size (no re-feed): ROI must not stay cached
  await page.evaluate(() => { window.__s1.canvas.width = 1280; window.__s1.canvas.height = 720; });
  await page.waitForFunction(() => window.__jtVtonStatus.videoWidth === 1280, null, { timeout: 8000 }).catch(() => {});
  st = await page.evaluate(() => window.__jtVtonStatus);
  ok(st.videoWidth === 1280 && st.reason === "preset-miss" && st.status === "generic-cover", "track resized to 1280×720 -> 预设未命中 (ROI not cached)", JSON.stringify(st));
  ok((await page.textContent("#obs-preset-status")) === "预设未命中", "UI badge shows 预设未命中");
  ok(near(st.src.sx, 437.5) && near(st.src.sw, 405), "1280×720 live path: sx=437.5 sw=405", JSON.stringify(st.src));
  await page.evaluate(() => { window.__s1.canvas.width = 1920; window.__s1.canvas.height = 1080; });
  await page.waitForFunction(() => window.__jtVtonStatus.videoWidth === 1920, null, { timeout: 8000 }).catch(() => {});
  st = await page.evaluate(() => window.__jtVtonStatus);
  ok(st.reason === "preset-hit", "track back to 1920×1080 -> 预设已命中 again", JSON.stringify(st));
  await page.evaluate(async () => { window.__s1.stop(); window.__s2 = window.__makeSynth(720, 1280); await window.jtPortraitIn(window.__s2.stream, { obsConfirmed: true }); });
  await page.waitForFunction(() => window.__jtVtonStatus.videoWidth === 720, null, { timeout: 8000 });
  st = await page.evaluate(() => window.__jtVtonStatus);
  ok(st.reason === "preset-miss" && st.src.sx === 0 && st.src.sw === 720 && st.src.sh === 1280, "720×1280 source -> generic, full frame", JSON.stringify(st.src));
  const t1 = await trackInfo();
  ok(t1.id === t0.id, "canvas track is reused across jtPortraitIn calls (no new stream)");
  await page.evaluate(async () => { window.__s2.stop(); window.__s3 = window.__makeSynth(1920, 1080); await window.jtPortraitIn(window.__s3.stream, { obsConfirmed: true }); });
  await page.waitForFunction(() => window.__jtVtonStatus.videoWidth === 1920, null, { timeout: 8000 });

  // ---- display mode switching: CSS only
  section("display modes are CSS-only");
  const before = { ...(await trackInfo()), counts: await page.evaluate(() => ({ ...window.__counts })), canvas: await canvasSize() };
  await page.click('[data-mode-btn="1"]');
  card = await box(page, "#tryon-card"); rail = await box(page, "#pc-rail-col");
  ok(near(card.w, 480, 0.5) && near(card.h, 853.33, 0.5), "清晰 1× card is 480×853.33", JSON.stringify(card));
  ok(near(card.x, 80, 0.5) && near(card.y, 853.33, 0.5), "1× card at x=80,y=853.33");
  ok(near(rail.x, 600, 0.5) && near(rail.w, 800, 0.5), "1× rail 800px wide at x=600", JSON.stringify(rail));
  ok((await page.$eval("#video-output", (v) => getComputedStyle(v).objectFit)) === "contain", "1× #video-output object-fit: contain");
  ok((await page.getAttribute('[data-mode-btn="1"]', "aria-pressed")) === "true" && (await page.getAttribute('[data-mode-btn="2"]', "aria-pressed")) === "false", "1× button marked aria-pressed");
  await page.waitForFunction(() => [...document.querySelectorAll("#explore-list img")].every((i) => i.complete), null, { timeout: 8000 }).catch(() => {});
  await sleep(200);
  const overlap1 = await cardOverlap(page);
  ok(overlap1.n >= 4 && overlap1.overlaps.length === 0, "1× garment cards do not overlap", JSON.stringify(overlap1));
  await page.screenshot({ path: path.join(SHOTS, "preview-1x.png") });
  await page.click('[data-mode-btn="full"]');
  card = await box(page, "#tryon-card");
  ok(near(card.x, 0) && near(card.y, 0) && near(card.w, 1440, 0.5) && near(card.h, 2560, 0.5), "全屏对照 card covers the viewport 1440×2560", JSON.stringify(card));
  ok((await page.$eval("#video-output", (v) => getComputedStyle(v).objectFit)) === "cover", "全屏对照 #video-output object-fit: cover");
  ok(await page.evaluate(() => document.documentElement.classList.contains("is-fullscreen-compare")), "is-fullscreen-compare class set");
  const ctl = await box(page, "#pc-controls");
  ok(ctl.x >= 0 && ctl.r <= 1440 && ctl.y >= 0, "全屏对照 switcher stays reachable inside the viewport");
  const fRail = await box(page, "#pc-rail-col");
  ok(fRail.x >= 1440 - 160 && fRail.r <= 1440.5, "全屏对照 rail is a slim right-edge strip (≤160px)", JSON.stringify(fRail));
  const fRailCur = await page.evaluate(() => {
    const el = document.getElementById("rail-current");
    const rail = document.getElementById("pc-rail-col");
    if (!el) return null;
    const st = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const rr = rail ? rail.getBoundingClientRect() : null;
    const name = document.getElementById("rail-current-name");
    return {
      display: st.display, visibility: st.visibility, opacity: st.opacity, w: r.width, h: r.height, x: r.x, y: r.y, r: r.right, b: r.bottom,
      inRail: rr ? r.x >= rr.x - 1 && r.right <= rr.right + 1 : false,
      collapsed: document.getElementById("left-panel").classList.contains("collapsed"),
      nameFont: name ? getComputedStyle(name).fontSize : "",
      padding: st.padding,
    };
  });
  ok(fRailCur && fRailCur.display !== "none" && fRailCur.visibility !== "hidden" && Number(fRailCur.opacity) !== 0 && fRailCur.w > 0 && fRailCur.h > 0 && fRailCur.inRail && fRailCur.r <= 1440.5, "全屏对照 .rail-current is visible in the right rail", JSON.stringify(fRailCur));
  ok(fRailCur && !fRailCur.collapsed && fRailCur.nameFont === "22px", "fullscreen expanded rail keeps the regular (not compact) garment name", JSON.stringify(fRailCur));
  ok(await page.evaluate(() => { const b = document.getElementById("btn-cam-toggle").getBoundingClientRect(); return b.width > 0 && b.right <= innerWidth && b.bottom <= innerHeight; }), "全屏对照 camera button reachable");
  await page.screenshot({ path: path.join(SHOTS, "preview-full.png") });
  await page.click('[data-mode-btn="2"]');
  card = await box(page, "#tryon-card");
  ok(near(card.w, 960, 0.5) && near(card.h, 1706.67, 0.5), "back to 2×: 960×1706.67");
  const after = { ...(await trackInfo()), counts: await page.evaluate(() => ({ ...window.__counts })), canvas: await canvasSize() };
  ok(before.id === after.id && before.state === after.state, "mode switching kept the same canvas track", JSON.stringify({ before, after }));
  ok(JSON.stringify(before.canvas) === "[720,1280]" && JSON.stringify(after.canvas) === "[720,1280]", "canvas stays 720×1280 through 1×/全屏/2×");
  ok(before.counts.gum === after.counts.gum && before.counts.capture === after.counts.capture, "no getUserMedia / captureStream calls during mode switches", JSON.stringify({ b: before.counts, a: after.counts }));
  ok(after.counts.capture === 1, "captureStream was created exactly once", String(after.counts.capture));
  await page.evaluate(() => window.__s3.stop());

  // ---- camera gate + try-on flow with fake camera and stubbed Decart
  section("gated camera + try-on flow (fake device, stubbed Decart/live API)");
  const flow = await newPage();
  const fp = flow.page;
  ok(await fp.evaluate(() => window.__jtAllowCam === false && !window.__jtVtonIn), "camera gated before any click; no canvas stream yet");
  await fp.click("#explore-list .explore-card");
  ok(await fp.evaluate(() => !document.getElementById("product-modal").classList.contains("hidden")), "product modal opens on thumb tap");
  await fp.screenshot({ path: path.join(SHOTS, "preview-modal.png") });
  ok((await fp.textContent("#btn-modal-cancel")).length > 0 && (await fp.textContent("#btn-modal-shortlist")).length > 0 && (await fp.textContent("#btn-modal-try")).length > 0, "modal has 返回 / 加入备选 / 试穿");
  await fp.click("#btn-modal-try");
  await fp.waitForFunction(() => window.__stub && window.__stub.calls && window.__stub.calls.length > 0, null, { timeout: 20000 });
  const sres = await fp.evaluate(() => ({
    key: window.__stub.apiKey,
    sameStream: window.__stub.connectStream === window.__jtVtonIn,
    notRaw: window.__stub.connectStream !== window.__jtRawStream,
    opts: window.__stub.connectOpts,
    call: window.__stub.calls[0],
    outIsRemote: document.getElementById("video-output").srcObject === window.__stub.remote,
    outIsRaw: document.getElementById("video-output").srcObject === window.__jtRawStream,
    collapsed: document.getElementById("left-panel").classList.contains("collapsed"),
    gum: window.__counts.gum,
  }));
  ok(sres.key === "test-token", "Decart client created with the freshly fetched token");
  ok(sres.sameStream && sres.notRaw, "connect() received window.__jtVtonIn (the 720×1280 canvas stream), not the raw camera stream");
  ok(sres.opts.model === "lucy-vton-latest" && sres.opts.mirror === "auto" && sres.opts.hasOnRemote, "connect options: lucy-vton-latest, mirror auto, onRemoteStream", JSON.stringify(sres.opts));
  ok(sres.call.enhance === false && /^product_/.test(sres.call.image) && sres.call.prompt.length > 10, "set({prompt,image,enhance:false}) called", JSON.stringify(sres.call));
  ok(sres.outIsRemote && !sres.outIsRaw, "#video-output shows the remote stream, never the raw camera stream");
  ok(sres.collapsed && sres.gum >= 1, "rail collapsed after try-on; camera was requested only after the click");
  const flowCons = await fp.evaluate(() => { const last = (window.__gumConstraints || []).slice(-1)[0] || {}; return last.video || last; });
  ok(flowCons.width && flowCons.width.ideal === 720 && flowCons.height.ideal === 1280 && flowCons.aspectRatio && Math.abs(flowCons.aspectRatio.ideal - 9 / 16) < 1e-6, "non-OBS getUserMedia keeps 720×1280 and aspectRatio 9/16", JSON.stringify(flowCons));
  const camInfo = await fp.evaluate(() => { const t = window.__jtRawStream.getVideoTracks()[0].getSettings(); return { w: t.width, h: t.height, status: window.__jtVtonStatus }; });
  ok(camInfo.status.videoWidth === camInfo.w && camInfo.status.reason !== "preset-hit", `fake camera ${camInfo.w}×${camInfo.h} measured -> ${camInfo.status.label}, no OBS ROI`, JSON.stringify(camInfo.status));
  const sel = await fp.evaluate(() => {
    const out = document.getElementById("video-output");
    return { vw: out.videoWidth, vh: out.videoHeight, local: window.__jtVtonIn === window.__jtVton.getStream() };
  });
  ok(sel.vw === 720 && sel.vh === 1280, "#video-output decodes 720×1280", JSON.stringify(sel));

  // collapsed rail geometry
  await sleep(300);
  const ccard = await box(fp, "#tryon-card");
  const crail = await box(fp, "#left-panel");
  ok(!intersects(ccard, crail) && crail.x >= ccard.r - 0.5, "collapsed rail does not overlap the card (never a left-edge overlay on the face)", JSON.stringify({ ccard, crail }));
  ok(crail.w <= 200 && crail.r <= 1440 - 31, "collapsed rail is a slim column on the right", JSON.stringify(crail));
  const endVis = await fp.$eval("#btn-end", (b) => { const r = b.getBoundingClientRect(); return { disp: getComputedStyle(b).display, w: r.width, x: r.x, y: r.y, r: r.right, b: r.bottom }; });
  ok(endVis.disp !== "none" && endVis.w > 0 && !intersects({ x: endVis.x, y: endVis.y, r: endVis.r, b: endVis.b }, ccard), "结束 button visible during try-on, outside the card", JSON.stringify(endVis));
  const camBtn = await box(fp, "#btn-cam-toggle");
  ok(camBtn.w > 0 && !intersects(camBtn, ccard), "摄像头 button visible, outside the card");
  await fp.waitForFunction(() => document.getElementById("rail-current-name").textContent.trim() !== "—", null, { timeout: 5000 }).catch(() => {});
  ok((await fp.textContent("#rail-current-name")).trim() !== "—", "current garment name shown", JSON.stringify(await fp.evaluate(() => ({ status: document.getElementById("status").textContent, cls: document.getElementById("status").className, name: document.getElementById("rail-current-name").textContent }))));
  const railCur = await fp.evaluate(() => {
    const el = document.getElementById("rail-current");
    const st = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return { display: st.display, visibility: st.visibility, opacity: st.opacity, w: r.width, h: r.height, x: r.x, y: r.y, r: r.right, b: r.bottom };
  });
  ok(railCur.display !== "none" && railCur.visibility !== "hidden" && Number(railCur.opacity) !== 0 && railCur.w > 0 && railCur.h > 0, ".rail-current is visible during try-on (not just textContent)", JSON.stringify(railCur));
  ok(!intersects(railCur, ccard), ".rail-current does not overlap the try-on card", JSON.stringify({ railCur, ccard }));
  await fp.click('[data-mode-btn="full"]');
  const fullCur = await fp.evaluate(() => {
    const el = document.getElementById("rail-current");
    const rail = document.getElementById("pc-rail-col");
    const st = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const rr = rail.getBoundingClientRect();
    const nameEl = document.getElementById("rail-current-name");
    return {
      display: st.display, visibility: st.visibility, opacity: st.opacity, w: r.width, h: r.height, x: r.x, r: r.right, b: r.bottom,
      name: (nameEl || {}).textContent || "",
      inRail: r.x >= rr.x - 1 && r.right <= rr.right + 1 && r.bottom <= innerHeight + 1,
      collapsed: document.getElementById("left-panel").classList.contains("collapsed"),
      nameFont: nameEl ? getComputedStyle(nameEl).fontSize : "",
    };
  });
  ok(fullCur.display !== "none" && fullCur.visibility !== "hidden" && Number(fullCur.opacity) !== 0 && fullCur.w > 0 && fullCur.h > 0 && fullCur.inRail && fullCur.name.trim() !== "—", "全屏对照 try-on keeps current garment name visible in the rail", JSON.stringify(fullCur));
  ok(fullCur.collapsed && fullCur.nameFont === "12px", "fullscreen collapsed rail uses the compact garment name", JSON.stringify(fullCur));
  await fp.click('[data-mode-btn="2"]');
  await fp.screenshot({ path: path.join(SHOTS, "preview-2x-tryon.png") });

  // 15s emphasis and end
  const glowed = await fp.waitForFunction(() => document.getElementById("btn-end").classList.contains("glow") || document.getElementById("btn-end").classList.contains("boost"), null, { timeout: 20000 }).then(() => true).catch(() => false);
  ok(glowed, "结束 emphasis (glow/boost) appears after ~15s of live try-on");
  await fp.click("#btn-end");
  await fp.waitForFunction(() => !document.getElementById("end-overlay").classList.contains("hidden"));
  await sleep(500);
  ok(flow.usageHits.length >= 1 && /"feature":"tryon"/.test(flow.usageHits[0] || ""), "UsageClient start(tryon)…stop(tryon) reported a tryon usage on End", JSON.stringify(flow.usageHits));
  ok(await fp.evaluate(() => !document.getElementById("end-overlay").classList.contains("hidden")), "end overlay shown after 结束");
  await fp.screenshot({ path: path.join(SHOTS, "preview-end-overlay.png") });
  await flow.ctx.close();

  // ---- real cam-gate path for an OBS-labelled 1920×1080 device
  section("cam-gate OBS 1920×1080 constraints + track badge");
  const obsFlow = await newPage("?owner=0", { testCam: "obs" });
  const op = obsFlow.page;
  await op.click("#explore-list .explore-card");
  await op.click("#btn-modal-try");
  await op.waitForFunction(() => (window.__gumConstraints || []).length > 0, null, { timeout: 15000 });
  const obsCons = await op.evaluate(() => { const last = (window.__gumConstraints || []).slice(-1)[0] || {}; return last.video || last; });
  ok(obsCons.width && obsCons.width.ideal === 1920 && obsCons.height && obsCons.height.ideal === 1080, "OBS getUserMedia width.ideal 1920 and height.ideal 1080", JSON.stringify(obsCons));
  ok(obsCons.resizeMode === "none", "OBS getUserMedia resizeMode is none", JSON.stringify(obsCons));
  ok(obsCons.aspectRatio === undefined, "OBS getUserMedia has no aspectRatio 9/16", JSON.stringify(obsCons));
  await op.waitForFunction(() => window.__jtVtonStatus && window.__jtVtonStatus.reason === "preset-hit", null, { timeout: 10000 });
  const obsBadge = ((await op.textContent("#obs-preset-status")) || "") + " " + ((await op.textContent("#obs-preset-detail")) || "");
  ok(obsBadge.includes("预设已命中"), "OBS badge shows 预设已命中", obsBadge);
  ok(/track\s*1920\s*[×x]\s*1080/.test(obsBadge), "badge/detail shows track 1920×1080", obsBadge);
  await obsFlow.ctx.close();

  // ---- late connect after timeout is discarded; error is 连接超时 not 额度不足
  section("late connect cancelled + timeout vs credit");
  const late = await newPage("?owner=0");
  await late.page.evaluate(() => { window.__jtConnectTimeoutMs = 800; window.__stubConnectDelay = 2500; });
  await late.page.click("#explore-list .explore-card");
  await late.page.click("#btn-modal-try");
  await late.page.waitForFunction(() => {
    const r = document.getElementById("tryon-reason");
    return r && !r.classList.contains("hidden") && r.textContent.trim().length > 0;
  }, null, { timeout: 8000 });
  const reasonText = (await late.page.textContent("#tryon-reason")) || "";
  ok(/连接超时|Connection timed out/.test(reasonText) && !/额度不足|Insufficient credits/.test(reasonText), "timeout is reported as 连接超时, not 额度不足", reasonText);
  await sleep(2800);
  const lateState = await late.page.evaluate(() => ({
    started: window.__stub && window.__stub.connectStarted || 0,
    disconnected: window.__stub && window.__stub.disconnected || 0,
    outIsRemote: document.getElementById("video-output").srcObject === (window.__stub && window.__stub.remote),
    live: window.__jtTryonLive,
    connecting: window.__jtConn && window.__jtConn.connecting,
  }));
  ok(lateState.started >= 1 && lateState.disconnected >= 1, "late connect() was started and then disconnect()ed", JSON.stringify(lateState));
  ok(!lateState.outIsRemote && !lateState.live && !lateState.connecting, "late remote stream was not attached and try-on is not live", JSON.stringify(lateState));
  ok(late.usageHits.length === 0, "late connect did not start usage", JSON.stringify(late.usageHits));
  await late.ctx.close();

  // ---- camera off stops the try-on usage timer and clears stale vton status
  section("camera off stops UsageClient and clears vton status");
  const camPage = await newPage("?owner=0");
  const cp = camPage.page;
  await cp.click("#explore-list .explore-card");
  await cp.click("#btn-modal-try");
  await cp.waitForFunction(() => window.__jtTryonLive === true, null, { timeout: 20000 });
  const usageBefore = camPage.usageHits.length;
  await cp.click("#btn-cam-toggle");
  await sleep(500);
  ok(camPage.usageHits.length > usageBefore && camPage.usageHits.some((b) => /"feature":"tryon"/.test(b || "")), "camera off posts UsageClient.stop(tryon)", JSON.stringify(camPage.usageHits));
  ok(await cp.evaluate(() => window.__jtTryonLive === false), "camera off clears __jtTryonLive");
  const afterOff = await cp.evaluate(() => window.__jtVtonStatus);
  ok(!afterOff || afterOff.reason === "no-video" || afterOff.videoWidth === 0, "camera off status is 等待画面 / no-video, not a stale miss", JSON.stringify(afterOff));
  ok(((await cp.textContent("#obs-preset-status")) || "").includes("等待画面") || (afterOff && afterOff.reason === "no-video"), "badge shows 等待画面 after camera off");
  await camPage.ctx.close();

  // ---- P1-4(a): stale gen1 catch must not kill a live gen2
  section("stale gen1 catch does not kill live gen2");
  async function tryOnCard(page, index) {
    const cards = await page.$$("#explore-list .explore-card:not(.placeholder)");
    await cards[index].click();
    await page.click("#btn-modal-try");
  }
  async function assertGen2Survives(page, usageHits, label) {
    await page.waitForFunction(() => window.__jtTryonLive === true && window.__stub && window.__stub.connectStarted >= 2, null, { timeout: 15000 });
    const afterLive = await page.evaluate(() => ({
      live: window.__jtTryonLive,
      current: window.__jtConn.current,
      liveId: window.__stub.lastClient && window.__stub.lastClient.id,
    }));
    const liveId = afterLive.liveId;
    // Wait past gen1's 1800ms timeout AND its 2500ms delayed connect() resolution,
    // which may disconnect gen1 (expected) and overwrite stub.lastClient/remote.
    await new Promise((r) => setTimeout(r, 2800));
    const afterStale = await page.evaluate((liveId) => ({
      live: window.__jtTryonLive,
      current: window.__jtConn.current,
      connecting: window.__jtConn.connecting,
      started: window.__stub.connectStarted,
      disconnected: window.__stub.disconnected || 0,
      disconnectedIds: window.__stub.disconnectedIds || [],
      outIsGen2: document.getElementById("video-output").srcObject === (window.__stub.remotes && window.__stub.remotes[liveId]),
      status: (document.getElementById("status") && document.getElementById("status").textContent) || "",
      reason: (document.getElementById("tryon-reason") && !document.getElementById("tryon-reason").classList.contains("hidden") && document.getElementById("tryon-reason").textContent) || "",
    }), liveId);
    ok(afterStale.live === true && afterStale.current === afterLive.current, `${label}: gen2 remains live after gen1 timeout`, JSON.stringify({ afterLive, afterStale }));
    ok(!afterStale.disconnectedIds.includes(liveId), `${label}: gen2 client was not disconnected`, JSON.stringify({ liveId, afterStale }));
    ok(afterStale.outIsGen2, `${label}: #video-output still shows gen2 remote stream`, JSON.stringify({ liveId, afterStale }));
    ok(!/连接超时|额度不足/.test(afterStale.reason || "") && !/timeout/i.test(afterStale.status || ""), `${label}: no timeout error overwrites status`, JSON.stringify({ status: afterStale.status, reason: afterStale.reason }));
    const usageBeforeEnd = usageHits.length;
    await page.click("#btn-end");
    await page.waitForFunction(() => !document.getElementById("end-overlay").classList.contains("hidden"), null, { timeout: 8000 });
    await new Promise((r) => setTimeout(r, 400));
    ok(usageHits.length > usageBeforeEnd && usageHits.some((b) => /"feature":"tryon"/.test(b || "")), `${label}: UsageClient still tracks and stops on End`, JSON.stringify(usageHits));
  }

  const staleExpand = await newPage("?owner=0");
  await staleExpand.page.evaluate(() => { window.__jtConnectTimeoutMs = 1800; window.__stubConnectDelays = [2500, 80]; });
  await tryOnCard(staleExpand.page, 0);
  await staleExpand.page.waitForFunction(() => window.__stub && window.__stub.connectStarted >= 1 && window.__jtConn && window.__jtConn.connecting, null, { timeout: 10000 });
  await staleExpand.page.waitForSelector("#btn-expand-strip", { state: "visible", timeout: 8000 });
  await staleExpand.page.click("#btn-expand-strip");
  await staleExpand.page.waitForFunction(() => !document.getElementById("left-panel").classList.contains("collapsed"), null, { timeout: 8000 });
  await tryOnCard(staleExpand.page, 1);
  await assertGen2Survives(staleExpand.page, staleExpand.usageHits, "expand/换款");
  await staleExpand.ctx.close();

  const staleCam = await newPage("?owner=0");
  await staleCam.page.evaluate(() => { window.__jtConnectTimeoutMs = 1800; window.__stubConnectDelays = [2500, 80]; });
  await tryOnCard(staleCam.page, 0);
  await staleCam.page.waitForFunction(() => window.__stub && window.__stub.connectStarted >= 1 && window.__jtConn && window.__jtConn.connecting, null, { timeout: 10000 });
  await staleCam.page.click("#btn-cam-toggle"); // off
  await new Promise((r) => setTimeout(r, 200));
  await staleCam.page.click("#btn-cam-toggle"); // on
  await new Promise((r) => setTimeout(r, 400));
  const camCollapsed = await staleCam.page.evaluate(() => document.getElementById("left-panel").classList.contains("collapsed"));
  if (camCollapsed) {
    await staleCam.page.click("#btn-expand-strip");
    await staleCam.page.waitForFunction(() => !document.getElementById("left-panel").classList.contains("collapsed"), null, { timeout: 8000 });
  }
  await tryOnCard(staleCam.page, 1);
  await assertGen2Survives(staleCam.page, staleCam.usageHits, "camera off/on");
  await staleCam.ctx.close();

  // ---- P1-4(b): camera off while getUserMedia is pending
  section("camera off during pending getUserMedia aborts stream and Decart connect");
  const gumOff = await newPage("?owner=0");
  await gumOff.page.evaluate(() => { window.__gumDelay = 1500; });
  await tryOnCard(gumOff.page, 0);
  await gumOff.page.waitForFunction(() => (window.__counts && window.__counts.gum >= 1), null, { timeout: 8000 });
  await gumOff.page.click("#btn-cam-toggle");
  await new Promise((r) => setTimeout(r, 2000)); // let delayed gum resolve
  const gumState = await gumOff.page.evaluate(() => {
    const raw = window.__jtRawStream;
    const tracks = raw && raw.getTracks ? raw.getTracks() : [];
    const overlay = document.getElementById("camera-off-stage");
    const ost = overlay && getComputedStyle(overlay);
    const after = overlay ? getComputedStyle(overlay, "::after").content : "";
    return {
      rawNull: !raw,
      trackStates: tracks.map((t) => t.readyState),
      src: document.getElementById("video-output") && document.getElementById("video-output").srcObject,
      overlayHidden: !overlay || overlay.classList.contains("hidden") || (ost && ost.display === "none"),
      overlayText: after,
      connectStarted: (window.__stub && window.__stub.connectStarted) || 0,
      connecting: !!(window.__jtConn && window.__jtConn.connecting),
      bodyConnecting: document.body.classList.contains("is-connecting"),
      live: window.__jtTryonLive,
      status: (document.getElementById("status") && document.getElementById("status").textContent) || "",
    };
  });
  ok(gumState.rawNull || gumState.trackStates.every((st) => st === "ended"), "pending-gum cam-off: no live raw tracks", JSON.stringify(gumState));
  ok(gumState.src == null && !gumState.overlayHidden && /摄像头已关闭/.test(gumState.overlayText || ""), "pending-gum cam-off: video is empty and 摄像头已关闭 overlay stays", JSON.stringify(gumState));
  ok(gumState.connectStarted === 0, "pending-gum cam-off: Decart connect() was never invoked", JSON.stringify(gumState));
  ok(!gumState.connecting && !gumState.bodyConnecting && !gumState.live, "pending-gum cam-off: UI is not stuck in Connecting", JSON.stringify(gumState));
  await gumOff.ctx.close();

  // ---- P1-5: late gum must not wipe a newer preview or leak tracks
  section("P1-5 concurrent getUserMedia (B2 / B3 / B6 / reopen)");
  const liveGum = (page) => page.evaluate(() => {
    const tracks = (window.__gumStreams || []).flatMap((s) => (s && s.getTracks ? s.getTracks() : []));
    return {
      live: tracks.filter((t) => t.readyState === "live").length,
      ended: tracks.filter((t) => t.readyState === "ended").length,
      total: tracks.length,
      states: tracks.map((t) => t.readyState),
    };
  });
  const previewState = (page) => page.evaluate(() => {
    const status = document.getElementById("status");
    const overlay = document.getElementById("camera-off-stage");
    const ost = overlay && getComputedStyle(overlay);
    const after = overlay ? getComputedStyle(overlay, "::after").content : "";
    const badge = ((document.getElementById("obs-preset-status") || {}).textContent || "");
    const reason = window.__jtVtonStatus && window.__jtVtonStatus.reason;
    const canvas = document.getElementById("vton-in-canvas");
    let mean = -1;
    if (canvas && canvas.width) {
      try {
        const c = canvas.getContext("2d");
        const d = c.getImageData(0, 0, Math.min(40, canvas.width), Math.min(40, canvas.height)).data;
        let s = 0, n = 0;
        for (let i = 0; i < d.length; i += 16) { s += d[i] + d[i + 1] + d[i + 2]; n += 3; }
        mean = n ? s / n : -1;
      } catch { mean = -2; }
    }
    const stText = (status && status.textContent) || "";
    const stHidden = !status || status.classList.contains("hidden") || !stText.trim();
    return {
      vton: !!window.__jtVtonIn,
      reason,
      badge,
      mean,
      overlayHidden: !overlay || overlay.classList.contains("hidden") || (ost && ost.display === "none"),
      overlayText: after,
      statusText: stText,
      statusIdle: stHidden || !/Live|Connecting|连接中/i.test(stText),
    };
  });
  const openCamera = async (page) => {
    // cameraEnabled starts true, so the first click turns the camera off.
    const alreadyOn = await page.evaluate(() => !!(window.__jtRawStream && window.__jtRawStream.getTracks && window.__jtRawStream.getTracks().some((t) => t.readyState === "live")));
    if (alreadyOn) return;
    const offStage = await page.evaluate(() => {
      const e = document.getElementById("camera-off-stage");
      return e && !e.classList.contains("hidden");
    });
    if (!offStage) await page.click("#btn-cam-toggle"); // turn off first
    await new Promise((r) => setTimeout(r, 80));
    await page.click("#btn-cam-toggle"); // on
  };

  // B2: gum2 resolves first, then late gum1 must not wipe it (try-on starts gum1)
  const b2 = await newPage("?owner=0");
  await b2.page.evaluate(() => { window.__gumDelays = [3000, 300]; window.__jtConnectTimeoutMs = 20000; });
  await tryOnCard(b2.page, 0);
  await b2.page.waitForFunction(() => window.__counts && window.__counts.gum >= 1, null, { timeout: 8000 });
  await b2.page.click("#btn-cam-toggle"); // off
  const b2off = await previewState(b2.page);
  ok(b2off.statusIdle, "B2: #status resets after camera off during connect", JSON.stringify(b2off));
  await new Promise((r) => setTimeout(r, 80));
  await b2.page.click("#btn-cam-toggle"); // on = gum2
  await new Promise((r) => setTimeout(r, 800));
  const b2mid = { ...(await liveGum(b2.page)), ...(await previewState(b2.page)) };
  ok(b2mid.live === 1, "B2 after gum2: exactly 1 live track", JSON.stringify(b2mid));
  ok(b2mid.vton && b2mid.reason !== "no-video" && b2mid.mean > 20 && b2mid.overlayHidden, "B2 after gum2: preview shows the latest stream", JSON.stringify(b2mid));
  await new Promise((r) => setTimeout(r, 2800)); // gum1 arrives late
  const b2late = { ...(await liveGum(b2.page)), ...(await previewState(b2.page)) };
  ok(b2late.live === 1, "B2 after late gum1: still exactly 1 live track", JSON.stringify(b2late));
  ok(b2late.vton && b2late.reason !== "no-video" && !/等待画面/.test(b2late.badge || "") && b2late.mean > 20 && b2late.overlayHidden, "B2 after late gum1: preview was not wiped", JSON.stringify(b2late));
  const b2col = await b2.page.evaluate(() => document.getElementById("left-panel").classList.contains("collapsed"));
  if (b2col) {
    await b2.page.click("#btn-expand-strip");
    await b2.page.waitForFunction(() => !document.getElementById("left-panel").classList.contains("collapsed"), null, { timeout: 8000 });
  }
  await tryOnCard(b2.page, 1);
  await b2.page.waitForFunction(() => window.__jtTryonLive === true, null, { timeout: 15000 });
  ok((await liveGum(b2.page)).live === 1, "B2 during try-on: exactly 1 live track");
  await b2.page.click("#btn-end");
  await b2.page.waitForFunction(() => !document.getElementById("end-overlay").classList.contains("hidden"), null, { timeout: 8000 });
  await new Promise((r) => setTimeout(r, 400));
  ok((await liveGum(b2.page)).live === 0, "B2 after End: 0 live tracks", JSON.stringify(await liveGum(b2.page)));
  await b2.ctx.close();

  // B3: gum1 returns first (must be stopped); gum2 is the survivor
  const b3 = await newPage("?owner=0");
  await b3.page.evaluate(() => { window.__gumDelays = [1200, 2500]; });
  await tryOnCard(b3.page, 0);
  await b3.page.waitForFunction(() => window.__counts && window.__counts.gum >= 1, null, { timeout: 8000 });
  await b3.page.click("#btn-cam-toggle");
  await new Promise((r) => setTimeout(r, 80));
  await b3.page.click("#btn-cam-toggle");
  await new Promise((r) => setTimeout(r, 1600)); // gum1 should have been stopped
  const b3mid = await liveGum(b3.page);
  ok(b3mid.live <= 1, "B3 after early gum1: no extra live track", JSON.stringify(b3mid));
  await new Promise((r) => setTimeout(r, 1600)); // gum2 arrives
  const b3late = { ...(await liveGum(b3.page)), ...(await previewState(b3.page)) };
  ok(b3late.live === 1, "B3 after gum2: exactly 1 live track", JSON.stringify(b3late));
  ok(b3late.vton && b3late.reason !== "no-video" && b3late.mean > 20, "B3: preview shows gum2", JSON.stringify(b3late));
  const b3col = await b3.page.evaluate(() => document.getElementById("left-panel").classList.contains("collapsed"));
  if (b3col) {
    await b3.page.click("#btn-expand-strip");
    await b3.page.waitForFunction(() => !document.getElementById("left-panel").classList.contains("collapsed"), null, { timeout: 8000 });
  }
  await tryOnCard(b3.page, 1);
  await b3.page.waitForFunction(() => window.__jtTryonLive === true, null, { timeout: 15000 });
  ok((await liveGum(b3.page)).live === 1, "B3 during try-on: exactly 1 live track");
  await b3.page.click("#btn-end");
  await b3.page.waitForFunction(() => !document.getElementById("end-overlay").classList.contains("hidden"), null, { timeout: 8000 });
  await new Promise((r) => setTimeout(r, 400));
  ok((await liveGum(b3.page)).live === 0, "B3 after End: 0 live tracks", JSON.stringify(await liveGum(b3.page)));
  await b3.ctx.close();

  // B6: camera-only toggle (no try-on connect) with gum2 first
  const b6 = await newPage("?owner=0");
  await openCamera(b6.page); // this may consume a click but no delay yet — turn off if we opened
  // Ensure we start from off, then set delays and open
  await b6.page.evaluate(() => { window.__gumDelays = [2000, 200]; window.__counts.gum = 0; window.__gumStreams = []; });
  const b6offAlready = await b6.page.evaluate(() => {
    const e = document.getElementById("camera-off-stage");
    return e && !e.classList.contains("hidden");
  });
  if (!b6offAlready) await b6.page.click("#btn-cam-toggle");
  await new Promise((r) => setTimeout(r, 80));
  await b6.page.click("#btn-cam-toggle"); // gum1 2.0s
  await b6.page.waitForFunction(() => window.__counts && window.__counts.gum >= 1, null, { timeout: 8000 });
  await b6.page.click("#btn-cam-toggle"); // off
  const b6offSt = await previewState(b6.page);
  ok(b6offSt.statusIdle, "B6: #status resets after camera off", JSON.stringify(b6offSt));
  await new Promise((r) => setTimeout(r, 80));
  await b6.page.click("#btn-cam-toggle"); // gum2 0.2s
  await new Promise((r) => setTimeout(r, 700));
  const b6mid = { ...(await liveGum(b6.page)), ...(await previewState(b6.page)) };
  ok(b6mid.live === 1, "B6 after gum2: exactly 1 live track", JSON.stringify(b6mid));
  ok(b6mid.vton && b6mid.reason !== "no-video" && b6mid.mean > 20, "B6 after gum2: preview is live", JSON.stringify(b6mid));
  await new Promise((r) => setTimeout(r, 2000));
  const b6late = { ...(await liveGum(b6.page)), ...(await previewState(b6.page)) };
  ok(b6late.live === 1, "B6 after late gum1: still exactly 1 live track", JSON.stringify(b6late));
  ok(b6late.vton && b6late.reason !== "no-video" && !/等待画面/.test(b6late.badge || "") && b6late.mean > 20 && b6late.overlayHidden, "B6 after late gum1: preview was not wiped", JSON.stringify(b6late));
  await tryOnCard(b6.page, 0);
  await b6.page.waitForFunction(() => window.__jtTryonLive === true, null, { timeout: 15000 });
  ok((await liveGum(b6.page)).live === 1, "B6 during try-on: exactly 1 live track (no leak)", JSON.stringify(await liveGum(b6.page)));
  await b6.page.click("#btn-end");
  await b6.page.waitForFunction(() => !document.getElementById("end-overlay").classList.contains("hidden"), null, { timeout: 8000 });
  await new Promise((r) => setTimeout(r, 400));
  ok((await liveGum(b6.page)).live === 0, "B6 after End: 0 live tracks", JSON.stringify(await liveGum(b6.page)));
  await b6.ctx.close();

  // off → wait for pending gum → reopen
  const re = await newPage("?owner=0");
  await re.page.evaluate(() => { window.__gumDelay = 1200; });
  await tryOnCard(re.page, 0);
  await re.page.waitForFunction(() => window.__counts && window.__counts.gum >= 1, null, { timeout: 8000 });
  await re.page.click("#btn-cam-toggle");
  await new Promise((r) => setTimeout(r, 1600));
  ok((await liveGum(re.page)).live === 0, "reopen: 0 live tracks while camera stays off", JSON.stringify(await liveGum(re.page)));
  const reOff = await previewState(re.page);
  ok(reOff.statusIdle && !reOff.overlayHidden, "reopen: status reset and 摄像头已关闭 overlay stays", JSON.stringify(reOff));
  await re.page.evaluate(() => { window.__gumDelay = 0; });
  await re.page.click("#btn-cam-toggle");
  await new Promise((r) => setTimeout(r, 800));
  const reOn = { ...(await liveGum(re.page)), ...(await previewState(re.page)) };
  ok(reOn.live === 1, "reopen: exactly 1 live track after turning camera on again", JSON.stringify(reOn));
  ok(reOn.vton && reOn.reason !== "no-video" && reOn.mean > 20 && reOn.overlayHidden, "reopen: preview restored", JSON.stringify(reOn));
  await re.page.click("#btn-cam-toggle");
  await new Promise((r) => setTimeout(r, 400));
  ok((await liveGum(re.page)).live === 0, "reopen: 0 live tracks after camera off", JSON.stringify(await liveGum(re.page)));
  await re.ctx.close();

  // ---- P2-A / P2-B / garment-off hint / ?usage=0 (rereview3 V7/V9/V10)
  section("P2-A: camera off or End during pending play() does not revive the canvas");
  const playSnap = (page) => page.evaluate(() => {
    const tracks = (window.__gumStreams || []).flatMap((s) => (s && s.getTracks ? s.getTracks() : []));
    const canvasTracks = window.__jtVtonIn && window.__jtVtonIn.getVideoTracks ? window.__jtVtonIn.getVideoTracks() : [];
    const overlay = document.getElementById("camera-off-stage");
    const ost = overlay && getComputedStyle(overlay);
    const after = overlay ? getComputedStyle(overlay, "::after").content : "";
    const reasonEl = document.getElementById("tryon-reason");
    return {
      live: tracks.filter((t) => t.readyState === "live").length,
      vton: !!window.__jtVtonIn,
      vtonLive: canvasTracks.filter((t) => t.readyState === "live").length,
      drawing: !!(window.__jtVton && window.__jtVton.isDrawing && window.__jtVton.isDrawing()),
      settings: window.__jtCamSettings,
      playLog: window.__playLog || [],
      overlayHidden: !overlay || overlay.classList.contains("hidden") || (ost && ost.display === "none"),
      overlayText: after,
      endOverlay: !document.getElementById("end-overlay").classList.contains("hidden"),
      reason: reasonEl && !reasonEl.classList.contains("hidden") ? reasonEl.textContent : "",
      hint: window.__jtCamOffHint || "",
      gum: (window.__counts && window.__counts.gum) || 0,
      liveFlag: !!window.__jtTryonLive,
      connectStarted: (window.__stub && window.__stub.connectStarted) || 0,
    };
  });

  // V7: turn camera off while fromStream is awaiting a slow play()
  const v7 = await newPage("?owner=0");
  await openCamera(v7.page);
  await v7.page.waitForFunction(() => !!window.__jtVtonIn, null, { timeout: 8000 });
  const v7offAlready = await v7.page.evaluate(() => {
    const e = document.getElementById("camera-off-stage");
    return e && !e.classList.contains("hidden");
  });
  if (!v7offAlready) await v7.page.click("#btn-cam-toggle");
  await sleep(200);
  await v7.page.evaluate(() => { window.__playDelays = [1500]; window.__playMode = "real"; window.__playLog = []; });
  await v7.page.click("#btn-cam-toggle"); // on, play() delayed
  await v7.page.waitForFunction(() => window.__playLog && window.__playLog.length >= 1, null, { timeout: 8000 });
  await v7.page.click("#btn-cam-toggle"); // off during play()
  await sleep(2000);
  const v7s = await playSnap(v7.page);
  ok(v7s.live === 0, "V7: 0 live camera tracks after off during play()", JSON.stringify(v7s));
  ok(!v7s.vton && v7s.vtonLive === 0 && !v7s.drawing, "V7: stale play() did not reset __jtVtonIn or start RAF", JSON.stringify(v7s));
  ok(!v7s.overlayHidden && /摄像头已关闭/.test(v7s.overlayText || ""), "V7: 摄像头已关闭 overlay stays", JSON.stringify(v7s));
  await v7.ctx.close();

  // V9: End while fromStream is awaiting a slow play()
  const v9 = await newPage("?owner=0");
  await tryOnCard(v9.page, 0);
  await v9.page.waitForFunction(() => window.__jtTryonLive === true, null, { timeout: 15000 });
  await v9.page.click("#btn-cam-toggle"); // off
  await sleep(400);
  await v9.page.evaluate(() => { window.__playDelays = [1500]; window.__playMode = "real"; window.__playLog = []; });
  await v9.page.click("#btn-cam-toggle"); // on, play() delayed
  await v9.page.waitForFunction(() => window.__playLog && window.__playLog.length >= 1, null, { timeout: 8000 });
  await v9.page.evaluate(() => document.getElementById("btn-end").click());
  await sleep(2000);
  const v9s = await playSnap(v9.page);
  ok(v9s.endOverlay, "V9: end overlay shown when End is pressed during play()", JSON.stringify(v9s));
  ok(v9s.live === 0, "V9: 0 live camera tracks after End during play()", JSON.stringify(v9s));
  ok(!v9s.vton && v9s.vtonLive === 0 && !v9s.drawing, "V9: stale play() did not revive __jtVtonIn or RAF", JSON.stringify(v9s));
  await v9.ctx.close();

  section("P2-B: current getUserMedia NotReadableError clears preview and shows 摄像头被占用");
  const v10 = await newPage("?owner=0");
  await tryOnCard(v10.page, 0);
  await v10.page.waitForFunction(() => window.__jtTryonLive === true, null, { timeout: 15000 });
  await v10.page.click("#btn-cam-toggle"); // off
  await sleep(400);
  await v10.page.evaluate(() => {
    window.__playDelays = [1500];
    window.__playMode = "real";
    window.__playLog = [];
    window.__gumThrows = { [(window.__counts && window.__counts.gum || 0) + 1]: "NotReadableError" };
    window.__gumDelays = [0, 300];
  });
  await v10.page.click("#btn-cam-toggle"); // gum N, play() delayed
  await v10.page.waitForFunction(() => window.__playLog && window.__playLog.length >= 1, null, { timeout: 8000 });
  // Second gum (latest) is rejected while the first play() is still pending (V10).
  const v10col = await v10.page.evaluate(() => document.getElementById("left-panel").classList.contains("collapsed"));
  if (v10col) {
    await v10.page.click("#explore-list .explore-card:not(.placeholder)");
  } else {
    await tryOnCard(v10.page, 1);
  }
  await sleep(2500);
  const v10s = await playSnap(v10.page);
  ok(v10s.live === 0, "V10: 0 live camera tracks after latest gum is rejected", JSON.stringify(v10s));
  ok(!v10s.vton && !v10s.settings && !v10s.drawing, "V10: settings and portrait were cleared", JSON.stringify(v10s));
  ok(/摄像头被占用|Camera is in use/.test(v10s.reason || "") && !/摄像头未允许|Camera permission denied/.test(v10s.reason || ""), "V10: shows 摄像头被占用, not 摄像头未允许", JSON.stringify(v10s));
  ok(!v10s.liveFlag, "V10: did not stay in a live try-on", JSON.stringify(v10s));
  await v10.ctx.close();

  section("garment click with camera off does not open the camera");
  const offHint = await newPage("?owner=0");
  await openCamera(offHint.page);
  await offHint.page.waitForFunction(() => !!window.__jtRawStream, null, { timeout: 8000 });
  const offAlready = await offHint.page.evaluate(() => {
    const e = document.getElementById("camera-off-stage");
    return e && !e.classList.contains("hidden");
  });
  if (!offAlready) await offHint.page.click("#btn-cam-toggle");
  await sleep(200);
  const gumBefore = await offHint.page.evaluate(() => (window.__counts && window.__counts.gum) || 0);
  await offHint.page.evaluate(() => { window.__jtCamOffHint = ""; });
  // Expanded card may only open the modal; 试穿 must not start gum.
  const cards = await offHint.page.$$("#explore-list .explore-card:not(.placeholder)");
  await cards[0].click();
  const modalOpen = await offHint.page.evaluate(() => {
    const m = document.getElementById("product-modal");
    return !!(m && !m.classList.contains("hidden"));
  });
  if (modalOpen) await offHint.page.click("#btn-modal-try");
  await sleep(800);
  const hint1 = await playSnap(offHint.page);
  ok(hint1.gum === gumBefore, "camera-off 试穿 does not call getUserMedia", JSON.stringify({ gumBefore, ...hint1 }));
  ok(/请先打开摄像头|Turn the camera on first/.test(hint1.reason || hint1.hint || ""), "camera-off 试穿 shows 请先打开摄像头", JSON.stringify(hint1));
  ok(hint1.live === 0 && !hint1.overlayHidden, "camera stays off after 试穿 hint", JSON.stringify(hint1));
  // Close the modal so it does not intercept the camera toggle, then exercise the collapsed-card path.
  await offHint.page.evaluate(() => document.getElementById("btn-modal-cancel")?.click());
  await offHint.page.waitForFunction(() => {
    const m = document.getElementById("product-modal");
    return !m || m.classList.contains("hidden");
  }, null, { timeout: 5000 });
  await offHint.page.click("#btn-cam-toggle"); // on
  await offHint.page.waitForFunction(() => !!(window.__jtRawStream && window.__jtRawStream.getTracks && window.__jtRawStream.getTracks().some((t) => t.readyState === "live")), null, { timeout: 8000 });
  await tryOnCard(offHint.page, 0);
  await offHint.page.waitForFunction(() => window.__jtTryonLive === true || document.getElementById("left-panel").classList.contains("collapsed"), null, { timeout: 15000 });
  await offHint.page.click("#btn-cam-toggle"); // off
  await sleep(200);
  const gumMid = await offHint.page.evaluate(() => (window.__counts && window.__counts.gum) || 0);
  await offHint.page.evaluate(() => { window.__jtCamOffHint = ""; });
  await offHint.page.click("#explore-list .explore-card:not(.placeholder)");
  await sleep(800);
  const hint2 = await playSnap(offHint.page);
  ok(hint2.gum === gumMid, "camera-off collapsed card does not call getUserMedia", JSON.stringify({ gumMid, ...hint2 }));
  ok(/请先打开摄像头|Turn the camera on first/.test(hint2.reason || hint2.hint || ""), "camera-off collapsed card shows 请先打开摄像头", JSON.stringify(hint2));
  ok(hint2.live === 0, "camera-off collapsed card leaves 0 live tracks", JSON.stringify(hint2));
  await offHint.ctx.close();

  section("token gate 402/403 + heartbeat continue:false (server decides billing)");
  async function gatePage(status, error) {
    const g = await newPage("?owner=0");
    g.mock.token = { status, body: { error } };
    await tryOnCard(g.page, 0);
    await g.page.waitForFunction(() => { const r = document.getElementById("tryon-reason"); return r && !r.classList.contains("hidden") && r.textContent.trim(); }, null, { timeout: 15000 });
    const txt = await g.page.textContent("#tryon-reason");
    const live = await g.page.evaluate(() => window.__jtTryonLive);
    return { g, txt, live };
  }
  const g402 = await gatePage(402, "balance_empty");
  ok(/额度已用完|Credits ran out/.test(g402.txt) && !/连接失败|服务暂时不可用|Connection failed|unavailable/.test(g402.txt) && g402.live === false, "token 402 balance_empty -> clear credit message, no try-on", g402.txt);
  await sleep(300);
  ok(g402.g.usageHits.length === 0, "token 402: no heartbeat started");
  await g402.g.ctx.close();
  const g403 = await gatePage(403, "cabin_disabled");
  ok(/停用|disabled/.test(g403.txt) && !/连接失败|Connection failed/.test(g403.txt) && g403.live === false, "token 403 cabin_disabled -> clear disabled message, no try-on", g403.txt);
  await g403.g.ctx.close();

  const hbp = await newPage("?owner=0");
  await tryOnCard(hbp.page, 0);
  await hbp.page.waitForFunction(() => window.__jtTryonLive === true, null, { timeout: 15000 });
  const hbState = await hbp.page.evaluate(() => window.__jtHb.state());
  ok(hbState.active && hbState.sessionId === "test-session" && hbState.intervalS === 15, "try-on connect uses usage_session_id / heartbeat_interval_s from the token response", JSON.stringify(hbState));
  await hbp.page.evaluate(() => window.__jtHb.tick());
  await sleep(300);
  ok(hbp.usageHits.length === 1 && JSON.parse(hbp.usageHits[0]).seq === 0 && JSON.parse(hbp.usageHits[0]).session_id === "test-session", "heartbeat POST sent with session id, seq 0", JSON.stringify(hbp.usageHits));
  ok(hbp.mock.legacy.length === 0, "legacy /api/usage (60 s capped) is never used by preview-card");
  hbp.mock.hbContinue = false; hbp.mock.hbReason = "balance_empty";
  await hbp.page.evaluate(() => window.__jtHb.tick());
  await hbp.page.waitForFunction(() => window.__jtTryonLive === false, null, { timeout: 8000 }).catch(() => {});
  await sleep(500);
  const hbTxt = await hbp.page.textContent("#tryon-reason");
  ok(await hbp.page.evaluate(() => window.__jtTryonLive === false && window.__jtHb.state().active === false), "heartbeat continue:false stops the try-on");
  ok(/额度已用完|Credits ran out/.test(hbTxt || ""), "continue:false shows the balance message", hbTxt);
  ok(hbp.usageHits.length === 2, "no final beat after continue:false (server already ended it)", String(hbp.usageHits.length));
  await hbp.ctx.close();
  const u0 = await newPage("?usage=0&owner=0"); // legacy param must now be inert
  await tryOnCard(u0.page, 0);
  await u0.page.waitForFunction(() => window.__jtTryonLive === true, null, { timeout: 15000 });
  await u0.page.click("#btn-end");
  await u0.page.waitForFunction(() => !document.getElementById("end-overlay").classList.contains("hidden"), null, { timeout: 8000 });
  await sleep(400);
  ok(u0.usageHits.length >= 1 && /"final":true/.test(u0.usageHits.join()), "?usage=0 is inert: metering still reports (final heartbeat on End)", JSON.stringify(u0.usageHits));
  await u0.ctx.close();

  // OBS confirmation: 1080p non-OBS webcam must get the generic crop
  section("1920x1080 non-OBS webcam -> generic crop; OBS Virtual Camera label -> ROI");
  const w1080 = await newPage("?owner=0", { testCam: "c922" });
  await tryOnCard(w1080.page, 0);
  await w1080.page.waitForFunction(() => window.__jtVtonStatus && window.__jtVtonStatus.videoWidth === 1920, null, { timeout: 15000 });
  const w1080st = await w1080.page.evaluate(() => window.__jtVtonStatus);
  ok(w1080st.status === "generic-cover" && w1080st.reason === "not-obs" && w1080st.obsConfirmed === false && w1080st.src.sw === 607.5, "C922 1920x1080 + preset ON -> generic crop (not-obs)", JSON.stringify(w1080st));
  const w1080b = ((await w1080.page.textContent("#obs-preset-status")) || "") + " " + ((await w1080.page.textContent("#obs-preset-detail")) || "");
  ok(/非 OBS/.test(w1080b), "badge shows non-OBS source", w1080b);
  await w1080.ctx.close();

  // ---- P1-6 / P2-C / P2-D / P2-E (rereview4 F3c / E4 / E1 / E1b)
  section("P1-6: session end clears camera-off flag for the next visitor");
  const camBtnState = (page) => page.evaluate(() => {
    const b = document.getElementById("btn-cam-toggle");
    const overlay = document.getElementById("camera-off-stage");
    const ost = overlay && getComputedStyle(overlay);
    return {
      userOff: !!window.__jtCamUserOff,
      isOff: !!(b && b.classList.contains("is-off")),
      pressed: b ? b.getAttribute("aria-pressed") : null,
      checked: b ? b.getAttribute("aria-checked") : null,
      overlayHidden: !overlay || overlay.classList.contains("hidden") || (ost && ost.display === "none"),
    };
  });

  const f3c = await newPage("?owner=0");
  await tryOnCard(f3c.page, 0);
  await f3c.page.waitForFunction(() => window.__jtTryonLive === true, null, { timeout: 15000 });
  await f3c.page.click("#btn-cam-toggle"); // off
  await sleep(400);
  const f3cOff = await camBtnState(f3c.page);
  ok(f3cOff.userOff && f3cOff.isOff && f3cOff.pressed === "false" && !f3cOff.overlayHidden, "F3c: camera button looks off after the visitor turns it off", JSON.stringify(f3cOff));
  await f3c.page.click("#btn-end");
  await f3c.page.waitForFunction(() => !document.getElementById("end-overlay").classList.contains("hidden"), null, { timeout: 8000 });
  await f3c.page.click("#btn-end-close"); // 完成
  await sleep(1500);
  const f3cIdle = { ...(await camBtnState(f3c.page)), ...(await liveGum(f3c.page)) };
  ok(!f3cIdle.userOff, "F3c after 完成: __jtCamUserOff is cleared", JSON.stringify(f3cIdle));
  ok(!f3cIdle.isOff && f3cIdle.pressed === "true" && f3cIdle.overlayHidden, "F3c after 完成: camera button matches camera-on", JSON.stringify(f3cIdle));
  const f3cModal = await f3c.page.evaluate(() => {
    const m = document.getElementById("product-modal");
    return !!(m && !m.classList.contains("hidden"));
  });
  if (f3cModal) await f3c.page.evaluate(() => document.getElementById("product-modal")?.classList.add("hidden"));
  await tryOnCard(f3c.page, 1);
  await f3c.page.waitForFunction(() => window.__jtTryonLive === true, null, { timeout: 15000 });
  const f3cNext = { ...(await liveGum(f3c.page)), ...(await playSnap(f3c.page)), ...(await camBtnState(f3c.page)) };
  ok(f3cNext.live === 1 && f3cNext.liveFlag, "F3c: next visitor 试穿 starts with 1 live track", JSON.stringify(f3cNext));
  ok(!/请先打开摄像头|Turn the camera on first/.test(f3cNext.reason || f3cNext.hint || ""), "F3c: next visitor was not blocked by the camera-off hint", JSON.stringify(f3cNext));
  await f3c.ctx.close();

  const autoEnd = await newPage("?owner=0");
  await autoEnd.page.evaluate(() => { window.__jtHoldMs = 400; });
  await tryOnCard(autoEnd.page, 0);
  await autoEnd.page.waitForFunction(() => window.__jtTryonLive === true, null, { timeout: 15000 });
  await autoEnd.page.click("#btn-cam-toggle"); // off
  await sleep(400);
  await autoEnd.page.click("#btn-end");
  await autoEnd.page.waitForFunction(() => !document.getElementById("end-overlay").classList.contains("hidden"), null, { timeout: 8000 });
  await sleep(1200); // hold elapsed; restoreLocalCamera should have run
  const autoIdle = await camBtnState(autoEnd.page);
  ok(!autoIdle.userOff, "auto-finish: __jtCamUserOff is cleared without clicking 完成", JSON.stringify(autoIdle));
  ok(!autoIdle.isOff && autoIdle.pressed === "true", "auto-finish: camera button matches camera-on", JSON.stringify(autoIdle));
  await autoEnd.page.evaluate(() => document.getElementById("end-overlay")?.classList.add("hidden"));
  await tryOnCard(autoEnd.page, 1);
  await autoEnd.page.waitForFunction(() => window.__jtTryonLive === true, null, { timeout: 15000 });
  const autoNext = { ...(await liveGum(autoEnd.page)), ...(await playSnap(autoEnd.page)) };
  ok(autoNext.live === 1 && autoNext.liveFlag, "auto-finish: next visitor 试穿 starts with 1 live track", JSON.stringify(autoNext));
  await autoEnd.ctx.close();

  section("P2-C: leftover __jtLastCamError does not mislabel later connect failures (E4)");
  const e4 = await newPage("?owner=0");
  await e4.page.evaluate(() => { window.__gumThrows = { 0: "NotReadableError" }; });
  await tryOnCard(e4.page, 0);
  await sleep(1200);
  const e4busy = await playSnap(e4.page);
  ok(/摄像头被占用|Camera is in use/.test(e4busy.reason || ""), "E4: first failure is 摄像头被占用", JSON.stringify(e4busy));
  await e4.page.evaluate(() => {
    window.__gumThrows = {};
    window.__connectThrow = "boom 500";
    window.__stubConnectDelay = 200;
  });
  await tryOnCard(e4.page, 1);
  await sleep(1500);
  const e4fail = await playSnap(e4.page);
  ok(/连接失败|Connection failed/.test(e4fail.reason || "") && !/摄像头被占用|Camera is in use/.test(e4fail.reason || ""), "E4: later connect failure is not 摄像头被占用", JSON.stringify(e4fail));
  await e4.page.evaluate(() => {
    window.__connectThrow = "";
    window.__jtConnectTimeoutMs = 600;
    window.__stubConnectDelay = 2500;
  });
  const e4col = await e4.page.evaluate(() => document.getElementById("left-panel").classList.contains("collapsed"));
  if (e4col) {
    await e4.page.click("#btn-expand-strip");
    await e4.page.waitForFunction(() => !document.getElementById("left-panel").classList.contains("collapsed"), null, { timeout: 8000 });
  }
  await tryOnCard(e4.page, 0);
  await e4.page.waitForFunction(() => {
    const r = document.getElementById("tryon-reason");
    const t = (r && r.textContent) || "";
    return r && !r.classList.contains("hidden") && /超时|timed out/i.test(t);
  }, null, { timeout: 8000 });
  const e4to = await playSnap(e4.page);
  ok(/连接超时|Connection timed out/.test(e4to.reason || "") && !/摄像头被占用|Camera is in use/.test(e4to.reason || ""), "E4: later timeout is 连接超时, not 摄像头被占用", JSON.stringify(e4to));
  await e4.ctx.close();

  section("P2-D: empty or frameless camera times out instead of hanging in Connecting (E1 / E1b)");
  const e1 = await newPage("?owner=0");
  await e1.page.evaluate(() => { window.__gumEmpty = { 0: 1 }; });
  await tryOnCard(e1.page, 0);
  await sleep(1500);
  const e1s = await playSnap(e1.page);
  const e1conn = await e1.page.evaluate(() => ({ connecting: !!(window.__jtConn && window.__jtConn.connecting), body: document.body.classList.contains("is-connecting") }));
  ok(/摄像头无画面|No camera picture/.test(e1s.reason || ""), "E1: empty stream shows 摄像头无画面", JSON.stringify({ ...e1s, ...e1conn }));
  ok(!e1conn.connecting && !e1conn.body && !e1s.liveFlag, "E1: is not stuck in Connecting", JSON.stringify(e1conn));
  ok(e1s.live === 0, "E1: 0 live tracks", JSON.stringify(e1s));
  await e1.ctx.close();

  const e1b = await newPage("?owner=0");
  await e1b.page.evaluate(() => {
    window.__gumFrameless = { 0: 1 };
    window.__playDelays = [20000];
    window.__playMode = "hang";
    window.__jtPortraitTimeoutMs = 1200;
  });
  await tryOnCard(e1b.page, 0);
  await sleep(2500);
  const e1bs = await playSnap(e1b.page);
  const e1bconn = await e1b.page.evaluate(() => ({ connecting: !!(window.__jtConn && window.__jtConn.connecting), body: document.body.classList.contains("is-connecting") }));
  ok(/摄像头无画面|No camera picture/.test(e1bs.reason || ""), "E1b: frameless track shows 摄像头无画面", JSON.stringify({ ...e1bs, ...e1bconn }));
  ok(!e1bconn.connecting && !e1bconn.body && !e1bs.liveFlag, "E1b: is not stuck in Connecting", JSON.stringify(e1bconn));
  ok(e1bs.live === 0 && !e1bs.vton && !e1bs.drawing, "E1b: preview was reset after the portrait timeout", JSON.stringify(e1bs));
  await e1b.ctx.close();

  const staleTo = await newPage("?owner=0");
  await staleTo.page.evaluate(() => { window.__jtPortraitTimeoutMs = 2000; window.__playDelays = [8000]; window.__playMode = "hang"; window.__playLog = []; });
  await openCamera(staleTo.page);
  await staleTo.page.waitForFunction(() => window.__playLog && window.__playLog.length >= 1, null, { timeout: 8000 });
  const staleOff = await staleTo.page.evaluate(() => {
    const e = document.getElementById("camera-off-stage");
    return e && !e.classList.contains("hidden");
  });
  if (!staleOff) await staleTo.page.click("#btn-cam-toggle");
  await sleep(80);
  await staleTo.page.evaluate(() => { window.__playDelays = []; window.__playMode = "real"; });
  await staleTo.page.click("#btn-cam-toggle"); // gum2 succeeds
  await sleep(800);
  const staleMid = { ...(await liveGum(staleTo.page)), ...(await previewState(staleTo.page)) };
  ok(staleMid.live >= 1 && staleMid.vton && staleMid.mean > 20 && staleMid.overlayHidden, "stale-timeout mid: latest preview is live", JSON.stringify(staleMid));
  await sleep(2500); // gum1 portrait timeout should be stale
  const lateTo = { ...(await liveGum(staleTo.page)), ...(await previewState(staleTo.page)) };
  ok(lateTo.live === 1, "stale-timeout: still exactly 1 live track after the late timeout", JSON.stringify(lateTo));
  ok(lateTo.vton && lateTo.reason !== "no-video" && lateTo.mean > 20 && lateTo.overlayHidden, "stale-timeout: late portrait timeout did not wipe the newer preview", JSON.stringify(lateTo));
  await staleTo.ctx.close();

  section("P2-E: blocked 试穿 closes the modal; English UI shows the English hint");
  const p2e = await newPage("?owner=0");
  await openCamera(p2e.page);
  await p2e.page.waitForFunction(() => !!window.__jtRawStream, null, { timeout: 8000 });
  const p2eOff = await p2e.page.evaluate(() => {
    const e = document.getElementById("camera-off-stage");
    return e && !e.classList.contains("hidden");
  });
  if (!p2eOff) await p2e.page.click("#btn-cam-toggle");
  await sleep(200);
  // Default cabin layout language is English; keep it and assert the English copy.
  const lang = await p2e.page.evaluate(() => localStorage.getItem("jt_lang") || "zh");
  if (lang !== "en") {
    await p2e.page.click("#btn-lang");
    await sleep(200);
  }
  const cardsE = await p2e.page.$$("#explore-list .explore-card:not(.placeholder)");
  await cardsE[0].click();
  await p2e.page.waitForFunction(() => {
    const m = document.getElementById("product-modal");
    return m && !m.classList.contains("hidden");
  }, null, { timeout: 5000 });
  await p2e.page.click("#btn-modal-try");
  await sleep(500);
  const p2eUi = await p2e.page.evaluate(() => {
    const modal = document.getElementById("product-modal");
    const reason = document.getElementById("tryon-reason");
    const rr = reason ? reason.getBoundingClientRect() : null;
    const top = rr ? document.elementFromPoint(rr.left + rr.width / 2, rr.top + Math.min(8, rr.height / 2)) : null;
    const langNow = localStorage.getItem("jt_lang") || "zh";
    return {
      modalHidden: !modal || modal.classList.contains("hidden"),
      reasonText: reason && !reason.classList.contains("hidden") ? reason.textContent : "",
      reasonVisible: !!(reason && !reason.classList.contains("hidden") && rr && rr.width > 0 && rr.height > 0),
      topId: top && (top.id || (top.closest && (top.closest("#tryon-reason") || {}).id) || top.tagName),
      topIsModal: !!(top && top.closest && top.closest("#product-modal")),
      lang: langNow,
      hint: window.__jtCamOffHint || "",
    };
  });
  ok(p2eUi.modalHidden, "P2-E: product modal closes after blocked 试穿", JSON.stringify(p2eUi));
  ok(p2eUi.reasonVisible && !p2eUi.topIsModal, "P2-E: hint is visible and not under the modal", JSON.stringify(p2eUi));
  ok(/Turn the camera on first/.test(p2eUi.reasonText || p2eUi.hint || "") && p2eUi.lang === "en", "P2-E: English UI shows the English camera-off hint", JSON.stringify(p2eUi));
  await p2e.ctx.close();


  section("P1-7: expand / 换衣 keep the camera off; CAM_AFTER_SESSION on|keep (G5 / G7 / G2)");
  const p17 = await newPage("?owner=0");
  await tryOnCard(p17.page, 0);
  await p17.page.waitForFunction(() => window.__jtTryonLive === true, null, { timeout: 15000 });
  await p17.page.click("#btn-cam-toggle"); // off
  await sleep(400);
  const p17Off = { ...(await camBtnState(p17.page)), ...(await liveGum(p17.page)) };
  ok(p17Off.userOff && p17Off.live === 0, "P1-7: camera is off before expand", JSON.stringify(p17Off));
  const p17Collapsed = await p17.page.evaluate(() => document.getElementById("left-panel").classList.contains("collapsed"));
  if (p17Collapsed) {
    await p17.page.click("#btn-expand-strip");
    await p17.page.waitForFunction(() => !document.getElementById("left-panel").classList.contains("collapsed"), null, { timeout: 8000 });
  }
  await sleep(800);
  const p17Exp = { ...(await camBtnState(p17.page)), ...(await liveGum(p17.page)), policy: await p17.page.evaluate(() => window.__jtCamGate && window.__jtCamGate.camAfterSession()) };
  ok(p17Exp.live === 0 && p17Exp.userOff, "P1-7 G5: off → 全部款式 keeps live=0 and __jtCamUserOff", JSON.stringify(p17Exp));
  ok(p17Exp.isOff && p17Exp.pressed === "false", "P1-7 G5: camera button stays off after expand", JSON.stringify(p17Exp));
  ok(p17Exp.policy === "on", "P1-7: default CAM_AFTER_SESSION is on", JSON.stringify(p17Exp));
  // 试穿 should still be blocked
  const p17Hint = await p17.page.evaluate(async () => {
    const cards = [...document.querySelectorAll("#explore-list .explore-card:not(.placeholder)")];
    if (cards[1]) cards[1].click();
    await new Promise((r) => setTimeout(r, 200));
    const tryBtn = document.getElementById("btn-modal-try");
    if (tryBtn) tryBtn.click();
    await new Promise((r) => setTimeout(r, 300));
    const reason = document.getElementById("tryon-reason");
    return {
      text: (reason && !reason.classList.contains("hidden") && reason.textContent) || window.__jtCamOffHint || "",
      liveFlag: !!window.__jtTryonLive,
    };
  });
  ok(/请先打开摄像头|Turn the camera on first/.test(p17Hint.text || "") && !p17Hint.liveFlag, "P1-7 G5: 试穿 after expand is still blocked", JSON.stringify(p17Hint));
  await p17.ctx.close();

  const p17ch = await newPage("?owner=0");
  await tryOnCard(p17ch.page, 0);
  await p17ch.page.waitForFunction(() => window.__jtTryonLive === true, null, { timeout: 15000 });
  await p17ch.page.click("#btn-cam-toggle"); // off
  await sleep(400);
  await p17ch.page.evaluate(() => document.getElementById("btn-change")?.click());
  await sleep(800);
  const p17Change = { ...(await camBtnState(p17ch.page)), ...(await liveGum(p17ch.page)) };
  ok(p17Change.live === 0 && p17Change.userOff, "P1-7: off → 换衣 keeps live=0 and the flag", JSON.stringify(p17Change));
  await p17ch.ctx.close();

  // 'keep': after session end camera stays off; next visitor turns it on, then 试穿 works.
  const keep = await newPage("?owner=0&camAfterSession=keep");
  const keepPolicy = await keep.page.evaluate(() => window.__jtCamGate && window.__jtCamGate.camAfterSession());
  ok(keepPolicy === "keep", "P1-7 keep: URL ?camAfterSession=keep is applied", String(keepPolicy));
  await tryOnCard(keep.page, 0);
  await keep.page.waitForFunction(() => window.__jtTryonLive === true, null, { timeout: 15000 });
  await keep.page.click("#btn-cam-toggle"); // off
  await sleep(400);
  await keep.page.click("#btn-end");
  await keep.page.waitForFunction(() => !document.getElementById("end-overlay").classList.contains("hidden"), null, { timeout: 8000 });
  await keep.page.click("#btn-end-close");
  await sleep(1500);
  const keepIdle = { ...(await camBtnState(keep.page)), ...(await liveGum(keep.page)) };
  ok(keepIdle.userOff && keepIdle.live === 0, "P1-7 keep: after 完成 camera stays off", JSON.stringify(keepIdle));
  ok(keepIdle.isOff && keepIdle.pressed === "false", "P1-7 keep: button matches camera-off after session end", JSON.stringify(keepIdle));
  const keepBlocked = await keep.page.evaluate(async () => {
    const cards = [...document.querySelectorAll("#explore-list .explore-card:not(.placeholder)")];
    if (cards[1]) cards[1].click();
    await new Promise((r) => setTimeout(r, 200));
    document.getElementById("btn-modal-try")?.click();
    await new Promise((r) => setTimeout(r, 300));
    const reason = document.getElementById("tryon-reason");
    return (reason && !reason.classList.contains("hidden") && reason.textContent) || window.__jtCamOffHint || "";
  });
  ok(/请先打开摄像头|Turn the camera on first/.test(keepBlocked || ""), "P1-7 keep: next 试穿 is blocked until the camera is turned on", keepBlocked);
  await keep.page.click("#btn-cam-toggle"); // on
  await keep.page.waitForFunction(() => window.__jtRawStream && window.__jtRawStream.getTracks().some((t) => t.readyState === "live"), null, { timeout: 8000 });
  const keepOn = { ...(await camBtnState(keep.page)), ...(await liveGum(keep.page)) };
  ok(!keepOn.userOff && keepOn.live === 1 && keepOn.pressed === "true", "P1-7 keep: one press turns the camera on", JSON.stringify(keepOn));
  await tryOnCard(keep.page, 1);
  await keep.page.waitForFunction(() => window.__jtTryonLive === true, null, { timeout: 15000 });
  const keepNext = { ...(await liveGum(keep.page)), ...(await camBtnState(keep.page)) };
  ok(keepNext.live === 1 && keepNext.pressed === "true", "P1-7 keep: 试穿 after turning the camera on has 1 live track", JSON.stringify(keepNext));
  await keep.ctx.close();

  section("P2-G: failed camera request shows the button off; one press reopens");
  const p2g = await newPage("?owner=0");
  await p2g.page.evaluate(() => { window.__gumThrows = { 0: "NotReadableError" }; });
  await tryOnCard(p2g.page, 0);
  await sleep(1200);
  const p2gFail = { ...(await camBtnState(p2g.page)), ...(await liveGum(p2g.page)), ...(await playSnap(p2g.page)) };
  ok(/摄像头被占用|Camera is in use/.test(p2gFail.reason || ""), "P2-G: failure reason is 摄像头被占用", JSON.stringify(p2gFail));
  ok(p2gFail.live === 0 && p2gFail.isOff && p2gFail.pressed === "false", "P2-G: after failure the button shows off", JSON.stringify(p2gFail));
  await p2g.page.evaluate(() => { window.__gumThrows = {}; });
  await p2g.page.click("#btn-cam-toggle"); // one press should reopen
  await p2g.page.waitForFunction(() => window.__jtRawStream && window.__jtRawStream.getTracks().some((t) => t.readyState === "live"), null, { timeout: 8000 });
  const p2gOn = { ...(await camBtnState(p2g.page)), ...(await liveGum(p2g.page)) };
  ok(p2gOn.live === 1 && !p2gOn.isOff && p2gOn.pressed === "true", "P2-G: one press after failure reopens the camera", JSON.stringify(p2gOn));
  await p2g.ctx.close();

  section("P2-H: camera off during a pending portrait stops the stream immediately");
  const p2h = await newPage("?owner=0");
  await p2h.page.evaluate(() => {
    window.__playDelays = [20000];
    window.__playMode = "hang";
    window.__playLog = [];
    window.__jtPortraitTimeoutMs = 8000;
  });
  await openCamera(p2h.page);
  await p2h.page.waitForFunction(() => window.__playLog && window.__playLog.length >= 1, null, { timeout: 8000 });
  const p2hMid = await liveGum(p2h.page);
  ok(p2hMid.live >= 1, "P2-H: stream is live while portrait is pending", JSON.stringify(p2hMid));
  const p2hOffStage = await p2h.page.evaluate(() => {
    const e = document.getElementById("camera-off-stage");
    return e && !e.classList.contains("hidden");
  });
  if (p2hOffStage) throw new Error("P2-H: overlay already shown before off click");
  await p2h.page.click("#btn-cam-toggle"); // off
  await sleep(80);
  const p2hOff = { ...(await liveGum(p2h.page)), ...(await camBtnState(p2h.page)) };
  ok(p2hOff.live === 0, "P2-H: live tracks are 0 immediately after off (not after the portrait timeout)", JSON.stringify(p2hOff));
  ok(p2hOff.isOff && p2hOff.pressed === "false", "P2-H: button shows off immediately", JSON.stringify(p2hOff));
  await p2h.ctx.close();

  section("P2-F: portrait timeout default 6000ms; camTimeoutMs override and clamps");
  const p2f = await newPage("?owner=0");
  const p2fVals = await p2f.page.evaluate(() => {
    const r = window.__jtCamGate.resolvePortraitTimeout;
    return {
      defaultMs: r("", undefined),
      override: r("?camTimeoutMs=8000", undefined),
      clampLow: r("?camTimeoutMs=500", undefined),
      clampHigh: r("?camTimeoutMs=20000", undefined),
      invalid: r("?camTimeoutMs=abc", undefined),
      empty: r("?camTimeoutMs=", undefined),
      hook: r("?camTimeoutMs=8000", 1200),
    };
  });
  ok(p2fVals.defaultMs === 6000, "P2-F: default portrait timeout is 6000ms", JSON.stringify(p2fVals));
  ok(p2fVals.override === 8000, "P2-F: camTimeoutMs=8000 is honored", JSON.stringify(p2fVals));
  ok(p2fVals.clampLow === 2000, "P2-F: camTimeoutMs=500 clamps to 2000", JSON.stringify(p2fVals));
  ok(p2fVals.clampHigh === 15000, "P2-F: camTimeoutMs=20000 clamps to 15000", JSON.stringify(p2fVals));
  ok(p2fVals.invalid === 6000 && p2fVals.empty === 6000, "P2-F: invalid or empty camTimeoutMs uses the default", JSON.stringify(p2fVals));
  ok(p2fVals.hook === 1200, "P2-F: __jtPortraitTimeoutMs test hook still wins", JSON.stringify(p2fVals));
  await p2f.ctx.close();
  const p2fUrl = await newPage("?owner=0&camTimeoutMs=8000");
  const p2fUrlMs = await p2fUrl.page.evaluate(() => window.__jtCamGate.resolvePortraitTimeout(location.search, window.__jtPortraitTimeoutMs));
  ok(p2fUrlMs === 8000, "P2-F: loading with ?camTimeoutMs=8000 resolves to 8000", String(p2fUrlMs));
  await p2fUrl.ctx.close();

  // ---- console cleanliness (main page + flow page)
  section("console");
  const allErrors = [...errors, ...flow.errors, ...obsFlow.errors, ...late.errors, ...camPage.errors, ...staleExpand.errors, ...staleCam.errors, ...gumOff.errors, ...b2.errors, ...b3.errors, ...b6.errors, ...re.errors, ...v7.errors, ...v9.errors, ...v10.errors, ...offHint.errors, ...u0.errors, ...w1080.errors, ...hbp.errors, ...f3c.errors, ...autoEnd.errors, ...e4.errors, ...e1.errors, ...e1b.errors, ...staleTo.errors, ...p2e.errors, ...p17.errors, ...p17ch.errors, ...keep.errors, ...p2g.errors, ...p2h.errors, ...p2f.errors, ...p2fUrl.errors];
  const unexpected = allErrors.filter((e) => !/live\.medhug\.ai|esm\.sh|Failed to load resource.*(net::ERR|404)/.test(e));
  ok(unexpected.length === 0, "zero console errors / pageerrors (expected mocked-network noise filtered)", unexpected.slice(0, 5).join(" | "));
  if (allErrors.length) console.log(`  (filtered ${allErrors.length - unexpected.length} expected network errors)`);
  await main.ctx.close();
} catch (e) {
  failures++;
  console.log(`FAIL  harness exception -> ${e.stack || e}`);
} finally {
  await browser.close().catch(() => {});
  server.kill();
}
console.log(`\nscreenshots: ${SHOTS}`);
finish();

function finish() {
  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}
