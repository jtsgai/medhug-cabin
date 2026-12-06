#!/usr/bin/env node
// Checks for the ROOT TRY ON metering (contract v2) and the shared /usage-heartbeat.js module.
//   node check-tryon-metering.mjs               # unit + static + headless Chrome (root page, live.medhug.ai mocked)
//   node check-tryon-metering.mjs --no-browser  # unit + static only
// Env: PLAYWRIGHT_MODULE=<path to playwright pkg>, PLAYWRIGHT_CHROME=<chrome executable>.
// Only fake "test-token" fixtures; the network (jsDelivr core from git, esm.sh SDK, live.medhug.ai) is mocked.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createHeartbeat, parseTokenResponse, tokenErrorCode, tokenText, stopText, STOP_409, MAX_BEAT_S,
} from "./usage-heartbeat.js";

const REPO = path.dirname(fileURLToPath(import.meta.url));
const PINNED_SHA = "424f015159b7b2cca6cacb471eaf6aae439bc1ab";
const NO_BROWSER = process.argv.includes("--no-browser");
let failures = 0, passes = 0;
function ok(cond, name, detail = "") {
  if (cond) { passes++; console.log(`PASS  ${name}`); } else { failures++; console.log(`FAIL  ${name}${detail ? "  -> " + detail : ""}`); }
}
const section = (t) => console.log(`\n== ${t} ==`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (...a) => execFileSync("git", a, { cwd: REPO, encoding: "utf8", maxBuffer: 1 << 26 }).trim();

// ------------------------------------------------------------------ 1. shared module (Node, no DOM)
section("shared usage-heartbeat.js (Node, no DOM)");
const OKRES = { ok: true, status: 200, json: { ok: true, continue: true } };
function mk(over = {}) {
  const o = { sent: [], clock: { t: 1_000_000 }, timers: [], responses: [], beacons: [], stops: [] };
  o.hb = createHeartbeat({
    now: () => o.clock.t,
    setTimer: (fn, ms) => { o.timers.push({ fn, ms }); return o.timers.length; },
    clearTimer: () => {},
    send: async (body) => {
      o.sent.push(JSON.parse(JSON.stringify(body)));
      const r = o.responses.shift();
      if (r === "fail") throw new Error("net");
      return r || OKRES;
    },
    beacon: (body) => { o.beacons.push(body); return true; },
    onStop: (r) => o.stops.push(r),
    ...over,
  });
  return o;
}
const summary = (sent) => sent.map((b) => `${b.seq}:${b.seconds}:${b.final}`).join();
{
  const t = mk(); t.hb.start({ sessionId: "s-1", intervalS: 15 });
  ok(t.sent.length === 1 && t.sent[0].seq === 0 && t.sent[0].seconds === 0 && t.sent[0].final === false && t.sent[0].session_id === "s-1" && t.sent[0].feature === "tryon", "seq 0 with 0 s, final:false is sent synchronously at start()", JSON.stringify(t.sent));
  ok(t.timers[0].ms === 15000, "heartbeat interval from the server (15 s) arms the timer");
  await t.hb.settled();
  t.clock.t += 15000; await t.hb.tick();
  t.clock.t += 15000; await t.hb.tick();
  t.clock.t += 7000; await t.hb.stop();
  ok(summary(t.sent) === "0:0:false,1:15:false,2:15:false,3:7:true", "seq 0,1,2 then final:true; final:false is always explicit", summary(t.sent));
  ok(t.sent.every((b) => typeof b.final === "boolean"), "every body carries an explicit boolean final");
  ok(!t.hb.isActive() && (await t.hb.stop()) === null && t.sent.length === 4, "stop is idempotent (no second final)");
}
{ // failure => same seq, same body, never renumbered
  const t = mk(); t.responses.push("fail"); t.hb.start({ sessionId: "s-2", intervalS: 15 });
  await t.hb.settled();
  t.clock.t += 15000; await t.hb.tick(); // resends seq 0 (accepted), then seq 1 with the 15 s
  ok(summary(t.sent) === "0:0:false,0:0:false,1:15:false", "failed seq 0 is resent with the same seq/body before anything new", summary(t.sent));
  t.responses.push("fail");
  t.clock.t += 15000; await t.hb.tick(); // seq 2 (15 s) fails
  t.clock.t += 15000; await t.hb.tick(); // resend seq 2 identical, then seq 3 (15 s)
  const s = t.sent.slice(3);
  ok(JSON.stringify(s[0]) === JSON.stringify(s[1]) && s[0].seq === 2 && s[0].seconds === 15 && s[2].seq === 3 && s[2].seconds === 15, "failed beat resent identically (same seq, same seconds), new time goes in the next seq", JSON.stringify(s));
  t.responses.push({ ok: false, status: 500, json: null });
  t.clock.t += 15000; await t.hb.tick(); // 500 => treated as failure
  t.clock.t += 3000; await t.hb.stop(); // resend seq 4 same body, then final seq 5
  const f = t.sent.slice(-2);
  ok(f[0].seq === 4 && f[0].seconds === 15 && f[0].final === false && f[1].seq === 5 && f[1].final === true && f[1].seconds === 3, "HTTP 500 is retried like a network failure; final follows the resend", JSON.stringify(f));
}
{ // long outage: accrued time is split into sequential beats of <= 60 s
  const t = mk(); t.hb.start({ sessionId: "s-3", intervalS: 15 }); await t.hb.settled();
  t.clock.t += 150_000; await t.hb.tick();
  const secs = t.sent.slice(1).map((b) => b.seconds);
  ok(secs.join() === "60,60,30" && t.sent.slice(1).map((b) => b.seq).join() === "1,2,3" && secs.every((x) => x <= MAX_BEAT_S), "150 s accrued -> sequential beats 60,60,30 (each <= 60, seq 1,2,3)", JSON.stringify(t.sent));
  t.clock.t += 130_000; await t.hb.stop();
  const fin = t.sent.slice(4);
  ok(fin.map((b) => `${b.seconds}:${b.final}`).join() === "60:false,60:false,10:true", "130 s at End -> 60,60 then final 10 s", JSON.stringify(fin));
}
{ // beat split must not renumber when a middle chunk fails
  const t = mk(); t.hb.start({ sessionId: "s-3b", intervalS: 15 }); await t.hb.settled();
  t.responses.push(OKRES, "fail");
  t.clock.t += 150_000; await t.hb.tick(); // seq1 60 ok, seq2 60 fails -> stop flushing
  t.clock.t += 15_000; await t.hb.tick(); // resend seq2 (60), then seq3 = 30+15 = 45
  ok(summary(t.sent.slice(1)) === "1:60:false,2:60:false,2:60:false,3:45:false", "split chunk failure: same seq resent, remainder follows", summary(t.sent));
}
{ // whole seconds + carry, final rounds up
  const t = mk(); t.hb.start({ sessionId: "s-4", intervalS: 15 }); await t.hb.settled();
  for (let i = 0; i < 4; i++) { t.clock.t += 15400; await t.hb.tick(); } // 61.6 s
  t.clock.t += 300; await t.hb.stop(); // 61.9 s
  const secs = t.sent.slice(1).map((b) => b.seconds);
  ok(secs.every(Number.isInteger) && secs.join() === "15,15,16,15,1" && secs.reduce((a, b) => a + b, 0) === 62, "integer seconds, fraction carried to the next beat, final rounds up (61.9 s -> 62 s)", secs.join());
}
{ // server stop conditions
  const cases = [
    ["continue:false", { ok: true, status: 200, json: { continue: false, reason: "cabin_disabled" } }, "cabin_disabled"],
    ["continue:false (no reason)", { ok: true, status: 200, json: { continue: false } }, "balance_empty"],
    ["402", { ok: false, status: 402, json: { error: "balance_empty" } }, "balance_empty"],
    ...STOP_409.map((c) => [`409 ${c}`, { ok: false, status: 409, json: { error: c } }, c]),
  ];
  for (const [name, res, reason] of cases) {
    const t = mk(); t.hb.start({ sessionId: "s-5", intervalS: 15 }); await t.hb.settled();
    t.responses.push(res);
    t.clock.t += 15000; await t.hb.tick();
    const n = t.sent.length;
    t.clock.t += 15000; await t.hb.tick(); await t.hb.stop();
    ok(t.stops.join() === reason && !t.hb.isActive() && t.sent.length === n, `${name} stops try-on (${reason}); no further beats, no final`, JSON.stringify({ stops: t.stops, n, sent: t.sent.length }));
  }
  const t = mk(); t.hb.start({ sessionId: "s-5b", intervalS: 15 }); await t.hb.settled();
  t.responses.push({ ok: false, status: 409, json: { error: "sequence_gap" } });
  t.clock.t += 15000; await t.hb.tick();
  ok(t.stops.join() === "sequence_gap" && !t.hb.isActive(), "409 sequence_gap stops (resending cannot heal a gap)", JSON.stringify(t.stops));
  for (const [st, err, want] of [[400, "invalid usage", "invalid usage"], [401, "unauthorized", "unauthorized"], [404, undefined, "session_ended"]]) {
    const x = mk(); x.hb.start({ sessionId: `s-5x${st}`, intervalS: 15 }); await x.hb.settled();
    x.responses.push({ ok: false, status: st, json: err ? { error: err } : null });
    x.clock.t += 15000; await x.hb.tick();
    ok(x.stops.join() === want && !x.hb.isActive(), `HTTP ${st} stops instead of retrying forever`, JSON.stringify(x.stops));
  }
  const r429 = mk(); r429.hb.start({ sessionId: "s-5r", intervalS: 15 }); await r429.hb.settled();
  r429.responses.push({ ok: false, status: 429, json: { error: "too_many_attempts" } });
  r429.clock.t += 15000; await r429.hb.tick(); const seqA = r429.sent.at(-1).seq;
  r429.clock.t += 15000; await r429.hb.tick();
  const last3 = r429.sent.slice(-3).map((b) => b.seq);
  ok(r429.stops.length === 0 && r429.hb.isActive() && last3[0] === seqA && last3[1] === seqA && last3[2] === seqA + 1, "HTTP 429 is retried with the same seq, then new time follows", JSON.stringify(last3));
  const s0 = mk(); s0.responses.push({ ok: true, status: 200, json: { continue: false, reason: "cabin_disabled" } });
  s0.hb.start({ sessionId: "s-5c", intervalS: 15 }); await s0.hb.settled();
  ok(s0.stops.join() === "cabin_disabled" && s0.sent.length === 1, "continue:false on seq 0 also stops (cabin disabled right after connect)");
  const u = mk(); u.hb.start({ sessionId: "s-5d", intervalS: 15 }); await u.hb.settled();
  u.responses.push({ ok: true, status: 200, json: { continue: false, reason: "balance_empty" } });
  u.clock.t += 5000; await u.hb.stop();
  ok(u.stops.length === 0 && u.sent.at(-1).final === true, "End with continue:false on the final beat: no stop message after the user ended");
}
{ // pagehide beacon
  const t = mk(); t.hb.start({ sessionId: "s-6", intervalS: 15 }); await t.hb.settled();
  t.clock.t += 20000; await t.hb.stop({ viaBeacon: true });
  ok(t.beacons.length === 1 && t.beacons[0].final === true && t.beacons[0].seconds === 20 && t.beacons[0].seq === 1 && t.sent.length === 1, "pagehide: final beat goes through sendBeacon (no fetch)", JSON.stringify(t.beacons));
  const w = mk(); w.responses.push("fail"); w.hb.start({ sessionId: "s-6b", intervalS: 15 }); await w.hb.settled();
  w.clock.t += 130_000; await w.hb.stop({ viaBeacon: true });
  ok(summary(w.beacons) === "0:0:false,1:60:false,2:60:false,3:10:true", "pagehide with an unacked seq 0 and 130 s owed: same-seq resend + split + final", summary(w.beacons));
}
{ // concurrency / long run
  let release; const gate = new Promise((r) => { release = r; });
  const t = mk({ send: async (b) => { await gate; return OKRES; } });
  t.hb.start({ sessionId: "s-7", intervalS: 15 });
  t.clock.t += 15000; const a = t.hb.tick(); const b = t.hb.tick();
  release(); await a; await b; await t.hb.settled();
  t.clock.t += 15000; await t.hb.tick();
  ok(t.hb.state().seq === 2, "overlapping ticks do not double-send");
  const l = mk(); l.hb.start({ sessionId: "s-8", intervalS: 15 }); await l.hb.settled();
  for (let i = 0; i < 200; i++) { l.clock.t += 15000; await l.hb.tick(); }
  ok(l.sent.reduce((a, b) => a + b.seconds, 0) === 3000 && l.sent.every((b) => b.seconds <= 60), "50 min session: total 3000 s, every beat <= 60");
  const n = mk(); const id = n.hb.start({}); await n.hb.settled();
  ok(id === null && !n.hb.isActive() && n.sent.length === 0, "no server-issued session id (old server) -> no session beats at all (avoids legacy one-minute rows)");
}
{
  const pr = parseTokenResponse({ token: "test-token", usage_session_id: "abc", heartbeat_interval_s: 10 });
  ok(pr.token === "test-token" && pr.sessionId === "abc" && pr.intervalS === 10, "parseTokenResponse reads usage_session_id / heartbeat_interval_s");
  ok(tokenErrorCode(402, { error: "balance_empty" }) === "balance_empty" && tokenErrorCode(403, { error: "cabin_disabled" }) === "cabin_disabled" && tokenErrorCode(409, { error: "session_active" }) === "session_active" && tokenErrorCode(403, { error: "forbidden" }) === "" && tokenErrorCode(500, null) === "", "tokenErrorCode: 402 / 403 cabin_disabled / 409 session_active; plain 403 is not 'disabled'");
  for (const en of [false, true]) for (const c of ["balance_empty", "cabin_disabled", "session_active"]) ok(tokenText(c, en).length > 5, `token message exists: ${c} ${en ? "en" : "zh"}`);
  ok(/额度/.test(tokenText("balance_empty", false)) && /停用/.test(tokenText("cabin_disabled", false)) && /使用中/.test(tokenText("session_active", false)) && /Credits/.test(tokenText("balance_empty", true)) && /disabled/.test(tokenText("cabin_disabled", true)) && /already running/.test(tokenText("session_active", true)), "token messages are in the right language");
  ok(/额度/.test(stopText("balance_empty", false)) && /停用/.test(stopText("cabin_disabled", false)) && /ended/.test(stopText("session_closed", true)), "stop texts (continue:false / 409)");
}

// ------------------------------------------------------------------ 2. static
section("static checks (root files)");
{
  const app = readFileSync(path.join(REPO, "app.js"), "utf8");
  const shared = readFileSync(path.join(REPO, "usage-heartbeat.js"), "utf8");
  ok(!/UsageClient/.test(app), "root app.js no longer calls the dead UsageClient.stop(\"tryon\")");
  ok(app.includes('from "./usage-heartbeat.js?v=m3"') && app.includes("fetchHeartbeatToken") && app.includes("installHeartbeat(window)"), "root app.js uses the shared heartbeat module");
  ok(app.includes(`@${PINNED_SHA}/app.js`), "root app.js still loads the pinned core @424f015 (jsDelivr pin unchanged)");
  ok(!/searchParams|location\.search|URLSearchParams|usage=0/.test(shared + app), "no URL param / flag can switch metering off");
  ok(!/sk-[A-Za-z0-9]{16,}|eyJ[A-Za-z0-9_-]{20,}|Bearer\s+[A-Za-z0-9._-]{16,}/.test(shared + app + readFileSync(fileURLToPath(import.meta.url), "utf8")), "no key/token-looking strings in the touched root files");
  ok(app.includes("__jtTryonPatchReport") && app.includes("console.error"), "root app.js reports patch misses (console.error + window.__jtTryonPatchReport)");
  // every patch string must exist in the pinned core exactly once (unit-level check, no browser)
  const core = git("show", `${PINNED_SHA}:app.js`);
  const needles = [
    "realtimeClient=a,apiConnected=!0,boostEndLater(),await applyGarment(t)", "function disconnectApi(){", "function endSession(){",
    "async function toggleCamera(){if(cameraEnabled){cameraEnabled=!1,", '}catch(t){if(console.warn("[JT] API connect failed",t)',
  ];
  ok(needles.every((n) => core.split(n).length === 2), "metering patch anchors each occur exactly once in the pinned core");
  ok(app.indexOf("window.__jtHb?.start(),boostEndLater(),await applyGarment") > 0, "metering starts after connect resolves and BEFORE applyGarment");
}
{
  const scoped = ["stage", "talk", "usage-client.js"];
  let diff = "";
  try { diff = (git("diff", "--name-only", "origin/main", "--", ...scoped) + git("ls-files", "--others", "--exclude-standard", "--", ...scoped)).split("\n").filter((n) => n && n !== "stage/index.html" && n !== "stage/earth-choices/index.html").join("\n"); } catch (e) { diff = `git error: ${e.message}`; }
  ok(diff === "", "stage runtime files, talk/ and usage-client.js are unchanged vs origin/main", diff);
  const all = git("diff", "--name-only", "origin/main").split("\n").filter(Boolean);
  const root = all.filter((n) => !n.startsWith("preview-card/") && !n.startsWith("game/") && !n.startsWith(".github/"));
  ok(root.every((n) => ["app.js", "cam-switch.js", "index.html", "home.html", "phone.html", "usage-heartbeat.js", "check-tryon-metering.mjs", "check-kids-fx-metering.mjs", "METERING.md", "kids/app.js", "kids/index.html", "fx/app.js", "fx/index.html", "stage/index.html", "stage/earth-choices/index.html"].includes(n)), "root files changed vs origin/main are only the listed ones", root.join(", "));
  ok(all.filter((n) => n.startsWith("game/")).every((n) => ["game/index.html", "game/earth-choices/index.html"].includes(n)), "game/ contains only the new hub and Earth Choices route");
}
if (NO_BROWSER) finish();

// ------------------------------------------------------------------ 3. browser: ROOT TRY ON
section("root TRY ON in headless Chrome (live.medhug.ai mocked)");
function loadPlaywright() {
  const cands = [process.env.PLAYWRIGHT_MODULE, "playwright"];
  try { cands.push(path.join(execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(), "playwright")); } catch { /* ignore */ }
  cands.push(path.join(os.homedir(), ".local/lib/node_modules/playwright"));
  const req = createRequire(import.meta.url);
  for (const c of cands.filter(Boolean)) { try { return req(c); } catch { /* next */ } }
  throw new Error("playwright module not found (set PLAYWRIGHT_MODULE)");
}
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
  s.on("error", reject);
});
const STUB_SDK = `
export const models = { realtime: (name) => ({ __model: name }) };
export function createDecartClient(opts) {
  window.__stub = window.__stub || { calls: [], disconnected: 0 };
  window.__stub.apiKey = opts && opts.apiKey;
  return { realtime: { connect: async (stream, o) => {
    window.__events.push("connect-start");
    await new Promise((r) => setTimeout(r, window.__connDelay || 50));
    window.__events.push("connected");
    const client = {
      set: async (a) => { window.__events.push("applyGarment"); await new Promise((r) => setTimeout(r, 400)); },
      disconnect: () => { window.__stub.disconnected++; window.__events.push("disconnect"); },
    };
    if (typeof o.onRemoteStream === "function") o.onRemoteStream(new MediaStream(stream.getVideoTracks()));
    return client;
  } } };
}`;
const { chromium } = loadPlaywright();
const port = await freePort();
const server = spawn("python3", ["-m", "http.server", String(port), "--bind", "127.0.0.1"], { cwd: REPO, stdio: "ignore" });
const BASE = `http://127.0.0.1:${port}`;
for (let i = 0; i < 50; i++) { try { const r = await fetch(`${BASE}/index.html`); if (r.ok) break; } catch { /* wait */ } await sleep(100); }
const pinnedCore = git("show", `${PINNED_SHA}:app.js`);
const chromePath = process.env.PLAYWRIGHT_CHROME || (existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : undefined);
const browser = await chromium.launch({
  headless: true, executablePath: chromePath,
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required", "--no-sandbox"],
});

async function rootPage({ lang = "zh", mutateCore = null, waitCards = true } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 }, permissions: ["camera"] });
  const page = await ctx.newPage();
  const errors = [];
  const hits = [], tokenReqs = [];
  const mock = { token: { status: 200, body: { token: "test-token", usage_session_id: "test-session", heartbeat_interval_s: 15 } }, usage: { status: 200, body: { ok: true, continue: true } }, legacyHits: [] };
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  const cors = (route) => ({ "access-control-allow-origin": route.request().headers().origin || "*", "access-control-allow-credentials": "true", "access-control-allow-headers": "content-type" });
  await ctx.route(`https://cdn.jsdelivr.net/gh/jtsgai/medhug-cabin@${PINNED_SHA}/app.js`, (r) =>
    r.fulfill({ status: 200, contentType: "text/javascript", body: mutateCore ? mutateCore(pinnedCore) : pinnedCore }));
  await ctx.route("https://esm.sh/@decartai/sdk", (r) => r.fulfill({ status: 200, contentType: "text/javascript", headers: { "access-control-allow-origin": "*" }, body: STUB_SDK }));
  await ctx.route("https://live.medhug.ai/**", async (r) => {
    const url = r.request().url();
    if (r.request().method() === "OPTIONS") return r.fulfill({ status: 204, headers: cors(r) });
    if (url.endsWith("/api/decart-token")) { tokenReqs.push(r.request().postData()); return r.fulfill({ status: mock.token.status, contentType: "application/json", headers: cors(r), body: JSON.stringify(mock.token.body) }); }
    if (url.endsWith("/api/usage")) {
      hits.push(JSON.parse(r.request().postData() || "{}"));
      return r.fulfill({ status: mock.usage.status, contentType: "application/json", headers: cors(r), body: JSON.stringify(mock.usage.body) });
    }
    if (url.endsWith("/api/cabin-login")) return r.fulfill({ status: 200, contentType: "application/json", headers: cors(r), body: JSON.stringify({ authenticated: true }) }); // root gate.js
    if (url.endsWith("/api/cabin-owner")) return r.fulfill({ status: 200, contentType: "application/json", headers: cors(r), body: JSON.stringify({ used_minutes: 0 }) });
    return r.fulfill({ status: 404, headers: cors(r) });
  });
  await page.addInitScript(`
    ${lang ? `try { localStorage.setItem("jt_lang", ${JSON.stringify(lang)}); } catch (_) {}` : ""}
    window.__events = [];
    window.__jtSkew = 0; window.__jtHbNow = () => Date.now() + window.__jtSkew; // test clock for the heartbeat
    const _fetch = window.fetch.bind(window);
    window.fetch = (u, o) => { try { if (String(u).endsWith("/api/usage")) window.__events.push("usage:" + JSON.parse(o.body).seq); } catch (_) {} return _fetch(u, o); };
  `);
  await page.goto(`${BASE}/index.html`, { waitUntil: "load" });
  if (waitCards) await page.waitForFunction(() => document.querySelectorAll("#explore-list .explore-card").length > 0, null, { timeout: 20000 });
  else await sleep(1500);
  return { ctx, page, errors, hits, tokenReqs, mock };
}
async function setLang(page, lang) { await page.evaluate((l) => localStorage.setItem("jt_lang", l), lang); } // core applies layout.json default_lang on load
async function tryOn(page) {
  // Locator re-resolves if the list re-renders (an element handle can go stale -> flaky "not attached").
  await page.locator("#explore-list .explore-card:not(.placeholder)").first().click();
  await page.click("#btn-modal-try");
}
const reasonText = async (page) => {
  await page.waitForFunction(() => { const r = document.getElementById("tryon-reason"); return r && !r.classList.contains("hidden") && r.textContent.trim(); }, null, { timeout: 15000 });
  return page.textContent("#tryon-reason");
};
const allErrors = [];
try {
  // ---- patch report
  const a = await rootPage();
  const rep = await a.page.evaluate(() => window.__jtTryonPatchReport);
  ok(Array.isArray(rep) && rep.length >= 10 && rep.every((r) => r.ok), "root: every patch matched the pinned core (window.__jtTryonPatchReport)", JSON.stringify((rep || []).filter((r) => !r.ok)));
  ok(rep.filter((r) => r.critical).length >= 6, "root: metering patches are marked critical");

  // ---- flow: token request, seq 0 right after connect, heartbeats > 60 s, final on End
  await tryOn(a.page);
  await a.page.waitForFunction(() => window.__events.includes("applyGarment"), null, { timeout: 20000 });
  await sleep(300);
  ok(a.tokenReqs.length === 1 && JSON.stringify(JSON.parse(a.tokenReqs[0])) === JSON.stringify({ feature: "tryon", metering: "heartbeat" }), "root: token request JSON is {feature:tryon, metering:heartbeat}", String(a.tokenReqs[0]));
  const ev = await a.page.evaluate(() => window.__events);
  const ic = ev.indexOf("connected"), iu = ev.indexOf("usage:0"), ia = ev.indexOf("applyGarment");
  ok(ic >= 0 && iu > ic && ia > iu, "root: seq 0 is sent right after connect() resolves, before applyGarment", ev.join(" > "));
  ok(a.hits.length >= 1 && JSON.stringify(a.hits[0]) === JSON.stringify({ feature: "tryon", session_id: "test-session", seq: 0, seconds: 0, final: false }), "root: seq 0 body {feature,session_id,seq:0,seconds:0,final:false}", JSON.stringify(a.hits[0]));
  ok(await a.page.evaluate(() => window.__stub.apiKey === "test-token"), "root: the issued token is what the SDK client gets");
  // 75 s of (skewed) time in one go, then 4 x 15 s: beats stay <= 60 and continue past 60 s total
  await a.page.evaluate(() => { window.__jtSkew += 75000; return window.__jtHb.tick(); });
  for (let i = 0; i < 3; i++) await a.page.evaluate(() => { window.__jtSkew += 15000; return window.__jtHb.tick(); });
  await sleep(300);
  const secs = a.hits.slice(1).map((h) => h.seconds), seqs = a.hits.map((h) => h.seq);
  ok(secs.join() === "60,15,15,15,15" && seqs.join() === "0,1,2,3,4,5" || (secs.reduce((x, y) => x + y, 0) >= 120 && secs.every((s) => s <= 60) && seqs.every((s, i) => s === i)), "root: heartbeats continue past 60 s; each beat <= 60 s; seq strictly sequential", `${secs.join()} / ${seqs.join()}`);
  ok(a.hits.every((h) => h.session_id === "test-session" && h.feature === "tryon" && h.final === false), "root: every heartbeat carries the issued session id, feature tryon, final:false");
  const before = a.hits.length;
  await a.page.evaluate(() => { window.__jtSkew += 4000; });
  await a.page.evaluate(() => document.getElementById("btn-end").click()); // handler is bound even while the button is CSS-hidden
  await a.page.waitForFunction(() => !document.getElementById("end-overlay").classList.contains("hidden"), null, { timeout: 8000 });
  await sleep(500);
  const fin = a.hits.slice(before);
  ok(fin.length === 1 && fin[0].final === true && fin[0].seconds >= 4 && fin[0].seconds <= 8 && fin[0].seq === before, "root: End sends exactly one final:true beat with the remaining seconds", JSON.stringify(fin));
  ok(await a.page.evaluate(() => window.__jtHb.state().active === false), "root: heartbeat is stopped after End");
  await a.page.evaluate(() => { window.__jtSkew += 30000; return window.__jtHb.tick(); });
  await sleep(200);
  ok(a.hits.length === before + 1, "root: no beats after End");
  allErrors.push(...a.errors);
  await a.ctx.close();

  // ---- pagehide -> final via sendBeacon (text/plain)
  const pg = await rootPage();
  await tryOn(pg.page);
  await pg.page.waitForFunction(() => window.__events.includes("applyGarment"), null, { timeout: 20000 });
  await pg.page.evaluate(() => {
    window.__beacons = []; window.__jtSkew += 12000;
    navigator.sendBeacon = (u, b) => { window.__beacons.push({ u, type: b.type, p: b.text() }); return true; };
    window.dispatchEvent(new Event("pagehide"));
  });
  await sleep(300);
  const bc = await pg.page.evaluate(() => Promise.all(window.__beacons.map(async (b) => ({ u: b.u, type: b.type, body: JSON.parse(await b.p) }))));
  ok(bc.length === 1 && bc[0].u.endsWith("/api/usage") && /^text\/plain/.test(bc[0].type) && bc[0].body.final === true && bc[0].body.seconds >= 12 && bc[0].body.seconds <= 16 && bc[0].body.session_id === "test-session", "root: pagehide sends the final beat with sendBeacon (text/plain)", JSON.stringify(bc));
  allErrors.push(...pg.errors);
  await pg.ctx.close();

  // ---- continue:false stops try-on with a message
  const cf = await rootPage();
  await setLang(cf.page, "zh");
  await tryOn(cf.page);
  await cf.page.waitForFunction(() => window.__events.includes("applyGarment"), null, { timeout: 20000 });
  cf.mock.usage.body = { ok: true, continue: false, reason: "balance_empty" };
  await cf.page.evaluate(() => { window.__jtSkew += 15000; return window.__jtHb.tick(); });
  await sleep(600);
  const cfTxt = await cf.page.textContent("#tryon-reason").catch(() => "");
  ok(await cf.page.evaluate(() => window.__jtHb.state().active === false) && /额度已用完/.test(cfTxt) && !cf.hits.some((h) => h.final), "root: continue:false ends try-on with a balance message, no final beat", cfTxt);
  allErrors.push(...cf.errors);
  await cf.ctx.close();
  for (const [status, err] of [[402, "balance_empty"], [409, "session_closed"]]) {
    const s = await rootPage();
    await tryOn(s.page);
    await s.page.waitForFunction(() => window.__events.includes("applyGarment"), null, { timeout: 20000 });
    s.mock.usage = { status, body: { error: err } };
    await s.page.evaluate(() => { window.__jtSkew += 15000; return window.__jtHb.tick(); });
    await sleep(600);
    const n = s.hits.length;
    await s.page.evaluate(() => { window.__jtSkew += 15000; return window.__jtHb.tick(); });
    await sleep(200);
    ok(await s.page.evaluate(() => window.__jtHb.state().active === false) && s.hits.length === n && !s.hits.some((h) => h.final), `root: beat answered ${status} ${err} stops the try-on (no more beats)`);
    allErrors.push(...s.errors);
    await s.ctx.close();
  }

  // ---- token refusals: clear zh + en messages, no try-on, no metering
  for (const [lang, status, err, re] of [
    ["zh", 402, "balance_empty", /额度已用完/], ["en", 402, "balance_empty", /Credits ran out/],
    ["zh", 403, "cabin_disabled", /停用/], ["en", 403, "cabin_disabled", /disabled/],
    ["zh", 409, "session_active", /使用中/], ["en", 409, "session_active", /already running/],
  ]) {
    const g = await rootPage({ lang });
    g.mock.token = { status, body: { error: err } };
    await setLang(g.page, lang);
    await tryOn(g.page);
    const txt = await reasonText(g.page);
    await sleep(300);
    ok(re.test(txt) && !/连接失败|Connection failed|服务暂时不可用/.test(txt) && g.hits.length === 0 && await g.page.evaluate(() => !window.__events.includes("connected")), `root: token ${status} ${err} (${lang}) -> clear message, no try-on, no metering`, txt);
    allErrors.push(...g.errors);
    await g.ctx.close();
  }

  // ---- a missed patch is loud: console.error + report entry; critical patch aborts
  const miss = await rootPage({ waitCards: false, mutateCore: (c) => c.replace('from"./i18n.js"', 'from"./i18n-x.js"') });
  const mrep = await miss.page.evaluate(() => window.__jtTryonPatchReport);
  ok(mrep.some((r) => r.name === "import-i18n" && !r.ok) && miss.errors.some((e) => /patch "import-i18n" did not match/.test(e)), "root: a non-critical patch miss is console.error'd and listed in __jtTryonPatchReport");
  await miss.ctx.close();
  const crit = await browser.newContext();
  {
    const cp = await crit.newPage();
    const errs = [];
    cp.on("pageerror", (e) => errs.push(e.message)); cp.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
    await crit.route(`https://cdn.jsdelivr.net/gh/jtsgai/medhug-cabin@${PINNED_SHA}/app.js`, (r) => r.fulfill({ status: 200, contentType: "text/javascript", body: pinnedCore.replace("function endSession(){", "function endSession2(){") }));
    await crit.route("https://esm.sh/**", (r) => r.fulfill({ status: 200, contentType: "text/javascript", headers: { "access-control-allow-origin": "*" }, body: STUB_SDK }));
    await crit.route("https://live.medhug.ai/**", (r) => r.fulfill({ status: r.request().url().endsWith("/api/cabin-login") ? 200 : 404, contentType: "application/json", headers: { "access-control-allow-origin": r.request().headers().origin || "*", "access-control-allow-credentials": "true" }, body: JSON.stringify({ authenticated: true }) }));
    await cp.goto(`${BASE}/index.html`, { waitUntil: "load" });
    await sleep(1500);
    ok(errs.some((e) => /critical patch "metering-end-session" missed/.test(e)) && await cp.evaluate(() => window.__jtTryonPatchReport.some((r) => r.name === "metering-end-session" && !r.ok)), "root: a missed metering patch fails loudly instead of running an unbilled try-on", errs.join(" | "));
  }
  await crit.close();

  // ---- camera toggle (#btn-cam-toggle, cam-switch.js -> core toggleCamera) and the hidden device switch
  const clickEl = (page, id) => page.evaluate((i) => document.getElementById(i).click(), id);
  const live = async (t) => { await tryOn(t.page); await t.page.waitForFunction(() => window.__events.includes("applyGarment"), null, { timeout: 20000 }); await sleep(200); };
  const finals = (t) => t.hits.filter((h) => h.final);
  {
    const t = await rootPage();
    await live(t);
    ok(t.hits.length === 1 && t.hits[0].seq === 0 && await t.page.evaluate(() => window.__stub.disconnected === 0 && window.__jtHb.state().active), "toggle: session is live before camera OFF (seq 0 sent, not disconnected)");
    await t.page.evaluate(() => { window.__jtSkew += 9000; });
    await clickEl(t.page, "btn-cam-toggle");
    await sleep(600);
    ok(await t.page.evaluate(() => window.__stub.disconnected === 1), "toggle OFF: Lucy realtime is disconnected (exactly once)");
    ok(finals(t).length === 1 && finals(t)[0].seq === 1 && finals(t)[0].seconds >= 9 && finals(t)[0].session_id === "test-session" && await t.page.evaluate(() => !window.__jtHb.state().active), "toggle OFF: exactly ONE final:true beat (seq 1, remaining seconds), heartbeat inactive", JSON.stringify(t.hits));
    const n = t.hits.length;
    await t.page.evaluate(() => { window.__jtSkew += 60000; return window.__jtHb.tick(); });
    await sleep(200);
    ok(t.hits.length === n, "toggle OFF: no further beats");
    // camera ON again: no billing, no token, no beats until a new session is started through the normal flow
    await clickEl(t.page, "btn-cam-toggle");
    await sleep(800);
    await t.page.evaluate(() => { window.__jtSkew += 60000; return window.__jtHb.tick(); });
    await sleep(200);
    ok(t.hits.length === n && t.tokenReqs.length === 1 && await t.page.evaluate(() => !window.__jtHb.state().active && window.__stub.disconnected === 1), "toggle ON again: no beats, no new token, no session (nothing resumes on the old id)");
    // double toggle / other end paths after OFF: still one final
    await clickEl(t.page, "btn-cam-toggle"); await clickEl(t.page, "btn-cam-toggle"); await clickEl(t.page, "btn-cam-toggle"); // off, on, off
    await t.page.evaluate(() => { document.getElementById("btn-end").click(); document.getElementById("btn-end-close").click(); window.__jtHb.stop(); window.__jtHb.stop(); });
    await sleep(600);
    ok(finals(t).length === 1 && t.hits.length === n && await t.page.evaluate(() => window.__stub.disconnected === 1), "double toggle / End / repeated stop after OFF: still exactly one final, one disconnect", JSON.stringify(t.hits.slice(n)));
    // new session through the normal flow: new token -> new usage_session_id -> seq 0
    t.mock.token.body = { token: "test-token", usage_session_id: "test-session-2", heartbeat_interval_s: 15 };
    await clickEl(t.page, "btn-cam-toggle"); // ON
    await sleep(800);
    await t.page.evaluate(() => { window.__events.length = 0; });
    await tryOn(t.page);
    await t.page.waitForFunction(() => window.__events.includes("applyGarment"), null, { timeout: 20000 });
    await sleep(300);
    const fresh = t.hits.slice(n);
    ok(t.tokenReqs.length === 2 && fresh.length === 1 && fresh[0].session_id === "test-session-2" && fresh[0].seq === 0 && fresh[0].final === false, "new session after camera ON: new token, new usage_session_id, seq 0", JSON.stringify(fresh));
    await t.page.evaluate(() => { window.__jtSkew += 15000; return window.__jtHb.tick(); });
    await sleep(300);
    ok(t.hits.slice(n + 1).every((h) => h.session_id === "test-session-2") && !t.hits.slice(n).some((h) => h.session_id === "test-session"), "new session: beats only on the new id, never the old one");
    // hidden #btn-cam-switch (device switch) while live: ends the session (one final), never two sessions
    // #btn-cam-switch does not exist in index.html or the core today (device switch unreachable); inject one to prove the guard
    await t.page.evaluate(() => { const b = document.createElement("button"); b.id = "btn-cam-switch"; document.body.appendChild(b); });
    await sleep(900);
    await clickEl(t.page, "btn-cam-switch");
    await sleep(600);
    const f2 = finals(t);
    ok(f2.length === 2 && f2[1].session_id === "test-session-2" && await t.page.evaluate(() => window.__stub.disconnected === 2 && !window.__jtHb.state().active), "device switch while live: Lucy disconnected + one final on the current session");
    allErrors.push(...t.errors);
    await t.ctx.close();
  }
  { // camera OFF while the connection is still being established: late connect is dropped and never metered
    const t = await rootPage();
    await t.page.evaluate(() => { window.__connDelay = 1500; });
    await tryOn(t.page);
    await t.page.waitForFunction(() => window.__events.includes("connect-start"), null, { timeout: 20000 });
    await clickEl(t.page, "btn-cam-toggle");
    await sleep(2500);
    ok(t.hits.length === 0 && await t.page.evaluate(() => window.__stub.disconnected === 1 && !window.__jtHb.state().active), "toggle OFF during connect: late connect is disconnected and never metered (no beats at all)", JSON.stringify(t.hits));
    allErrors.push(...t.errors);
    await t.ctx.close();
  }
  { // legacy/current production server: token without usage_session_id
    const t = await rootPage();
    t.mock.token.body = { token: "test-token" };
    await live(t);
    await clickEl(t.page, "btn-cam-toggle");
    await sleep(600);
    await clickEl(t.page, "btn-cam-toggle");
    await sleep(800);
    ok(t.hits.length === 0 && await t.page.evaluate(() => window.__stub.disconnected === 1 && !window.__jtHb.state().active), "legacy server (no usage_session_id): toggle OFF/ON works, Lucy disconnected, no beats at all", JSON.stringify(t.hits));
    allErrors.push(...t.errors);
    await t.ctx.close();
  }

  // ---- console cleanliness
  const unexpected = allErrors.filter((e) => !/live\.medhug\.ai|esm\.sh|Failed to load resource|\[TRYON\]|status of (402|403|404|409)/.test(e));
  ok(unexpected.length === 0, "root: zero unexpected console errors / pageerrors", unexpected.slice(0, 5).join(" | "));
} catch (e) {
  failures++;
  console.log(`FAIL  harness exception -> ${e.stack || e}`);
} finally {
  await browser.close().catch(() => {});
  server.kill();
}
finish();

function finish() {
  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}
