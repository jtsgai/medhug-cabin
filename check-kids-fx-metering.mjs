#!/usr/bin/env node
// Checks for KIDS (/kids/) and FX (/fx/) on the shared heartbeat metering (contract v3 section 3) incl. the
// backward-compatible fallback to the legacy window.UsageClient when the token has no usage_session_id.
//   node check-kids-fx-metering.mjs               # unit + static + headless Chrome (live.medhug.ai + Decart SDK mocked)
//   node check-kids-fx-metering.mjs --no-browser  # unit + static only
// Env: PLAYWRIGHT_MODULE=<path to playwright pkg>, PLAYWRIGHT_CHROME=<chrome executable>.
// Only fake "test-token" fixtures; no real network.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createFeatureMetering, requestHeartbeatToken, tokenText, stopText, tokenErrorCode,
} from "./usage-heartbeat.js";

const REPO = path.dirname(fileURLToPath(import.meta.url));
const NO_BROWSER = process.argv.includes("--no-browser");
let failures = 0, passes = 0;
function ok(cond, name, detail = "") {
  if (cond) { passes++; console.log(`PASS  ${name}`); } else { failures++; console.log(`FAIL  ${name}${detail ? "  -> " + detail : ""}`); }
}
const section = (t) => console.log(`\n== ${t} ==`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (...a) => execFileSync("git", a, { cwd: REPO, encoding: "utf8", maxBuffer: 1 << 26 }).trim();
const read = (f) => readFileSync(path.join(REPO, f), "utf8");

// ------------------------------------------------------------------ 1. unit (Node, fetch/window faked)
section("shared module: KIDS/FX token + per-run mode decision (Node)");
const jsonRes = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
{
  const calls = [];
  const fetchImpl = (feat, status, body) => async (u, o) => { calls.push({ u, o, feat }); return jsonRes(status, body); };
  for (const f of ["kids", "fx"]) {
    calls.length = 0;
    const r = await requestHeartbeatToken(f, fetchImpl(f, 200, { token: "test-token", usage_session_id: "sid-" + f, heartbeat_interval_s: 20 }));
    const c = calls[0];
    ok(c.u === "https://live.medhug.ai/api/decart-token" && c.o.method === "POST" && c.o.credentials === "include" && JSON.stringify(JSON.parse(c.o.body)) === JSON.stringify({ feature: f, metering: "heartbeat" }), `${f}: token request is POST {feature:"${f}", metering:"heartbeat"} with credentials`, c.o.body);
    ok(r.token === "test-token" && r.sessionId === "sid-" + f && r.intervalS === 20, `${f}: token response parsed (session id + interval)`);
    const old = await requestHeartbeatToken(f, fetchImpl(f, 200, { token: "test-token" }));
    ok(old.token === "test-token" && old.sessionId === null, `${f}: old server {token} only -> sessionId null`);
    for (const [st, err, code] of [[402, "balance_empty", "balance_empty"], [403, "cabin_disabled", "cabin_disabled"], [409, "session_active", "session_active"], [409, "metering_required", "metering_required"]]) {
      let e = null; try { await requestHeartbeatToken(f, fetchImpl(f, st, { error: err })); } catch (x) { e = x; }
      ok(e && e.message === code, `${f}: token ${st} ${err} -> Error("${code}")`, e && e.message);
    }
    let e2 = null; try { await requestHeartbeatToken(f, fetchImpl(f, 500, null)); } catch (x) { e2 = x; }
    ok(e2 && e2.message === "服务暂时不可用", `${f}: other token failure -> generic unavailable`);
  }
  ok(tokenErrorCode(409, { error: "metering_required" }) === "metering_required", "tokenErrorCode knows metering_required");
  for (const f of ["kids", "fx"]) for (const en of [false, true]) {
    for (const c of ["balance_empty", "cabin_disabled", "session_active", "metering_required"]) ok(tokenText(c, en, f).length > 5, `token text ${f} ${en ? "en" : "zh"} ${c}`);
    for (const r of ["balance_empty", "cabin_disabled", "session_closed"]) ok(stopText(r, en, f).length > 5, `stop text ${f} ${en ? "en" : "zh"} ${r}`);
  }
  ok(/Credits/.test(stopText("balance_empty", true, "kids")) && /额度/.test(stopText("balance_empty", false, "fx")) && !/try-on|试衣已/.test(stopText("balance_empty", true, "kids") + stopText("balance_empty", false, "fx")), "KIDS/FX stop texts are feature-specific (not try-on wording)");
  ok(stopText("balance_empty", true) === "Credits ran out - try-on ended. Please ask staff to top up" && tokenText("session_active", false) === "试衣舱正在使用中，请稍后再试", "TRY ON texts unchanged (default feature)");
}
{
  // per-run decision with a fake window; /api/usage + token requests recorded through a fake fetch
  const hits = [], legacy = [];
  const realFetch = globalThis.fetch;
  let tokenBody = { token: "test-token", usage_session_id: "sid-k", heartbeat_interval_s: 15 };
  globalThis.fetch = async (u, o) => {
    if (String(u).endsWith("/api/decart-token")) return jsonRes(200, tokenBody);
    hits.push(JSON.parse(o.body)); return jsonRes(200, { ok: true, continue: true });
  };
  const listeners = {};
  const win = { addEventListener: (n, f) => { listeners[n] = f; }, UsageClient: { start: (f) => legacy.push("start:" + f), stop: (f) => legacy.push("stop:" + f) } };
  const stops = [];
  const m = createFeatureMetering(win, { feature: "kids", onStop: (r, msg) => stops.push([r, msg]) });
  ok(await m.token() === "test-token" && m.mode() === "session", "session mode when usage_session_id is present");
  m.beforeConnect();
  ok(legacy.length === 0, "session mode: legacy UsageClient.start is never called");
  m.afterConnect(); await win.__jtHb.settled();
  ok(hits.length === 1 && hits[0].seq === 0 && hits[0].seconds === 0 && hits[0].final === false && hits[0].feature === "kids" && hits[0].session_id === "sid-k", "session mode: seq 0 sent at afterConnect", JSON.stringify(hits));
  await m.stop(); 
  ok(hits.length === 2 && hits[1].final === true && legacy.length === 0 && m.mode() === null, "session mode: stop sends the final beat, never legacy stop");
  await m.stop();
  ok(hits.length === 2, "stop is idempotent");
  hits.length = 0;
  tokenBody = { token: "test-token" }; // old server, same page, next run
  ok(await m.token() === "test-token" && m.mode() === "legacy", "next run without usage_session_id -> legacy (decided per run)");
  m.beforeConnect(); m.afterConnect(); await win.__jtHb.settled();
  ok(legacy.join() === "start:kids" && hits.length === 0, "legacy mode: UsageClient.start(kids) before connect, no session beats after connect");
  await m.stop();
  ok(legacy.join() === "start:kids,stop:kids" && hits.length === 0 && win.__jtHb.state().active === false, "legacy mode: UsageClient.stop(kids) once, no session beats at all");
  globalThis.fetch = realFetch;
}

// ------------------------------------------------------------------ 2. static
section("static checks (KIDS/FX wiring, untouched files)");
{
  const kids = read("kids/app.js"), fx = read("fx/app.js"), shared = read("usage-heartbeat.js");
  for (const [name, src, feat] of [["kids/app.js", kids, "kids"], ["fx/app.js", fx, "fx"]]) {
    ok(src.includes('from "../usage-heartbeat.js?v=m3"') && src.includes(`feature: "${feat}"`) && src.includes("createFeatureMetering"), `${name} uses the shared heartbeat module with feature "${feat}"`);
    ok(!/UsageClient/.test(src.replace(/\/\/.*$/gm, "")), `${name} does not call UsageClient directly (only through the per-run fallback)`);
    ok(src.includes("metering.beforeConnect()") && src.includes("metering.afterConnect()") && src.includes("metering.stop("), `${name}: beforeConnect / afterConnect / stop wired`);
    ok(/addEventListener\("beforeunload"[^\n]*metering\.stop\(\{ viaBeacon: true \}\)/.test(src), `${name}: beforeunload sends the final via beacon`);
    const iConn = src.indexOf("realtime.connect("), iAfter = src.indexOf("metering.afterConnect()"), iBefore = src.indexOf("metering.beforeConnect()");
    ok(iBefore > 0 && iBefore < iConn && iAfter > iConn, `${name}: legacy start before connect (as today), session seq 0 after connect resolves`);
  }
  const k = kids; const iRace = k.indexOf("await Promise.race([connectPromise"), iAf = k.indexOf("metering.afterConnect()"), iSet = k.indexOf("realtimeClient.set(", iAf);
  ok(iRace > 0 && iAf > iRace && iAf < iSet, "kids/app.js: seq 0 right after connect resolves, before the first set()");
  const f = fx; const iConnFx = f.indexOf("realtimeClient = await client.realtime.connect"), iAfFx = f.indexOf("metering.afterConnect()");
  ok(iConnFx > 0 && iAfFx > iConnFx && iAfFx < f.indexOf("sessionActive = true"), "fx/app.js: seq 0 right after connect resolves");
  for (const p of ["kids/index.html", "fx/index.html"]) ok(read(p).includes('<script src="../usage-client.js"></script>'), `${p} still loads ../usage-client.js (legacy fallback)`);
  ok(!/searchParams|location\.search|URLSearchParams/.test(shared + kids + fx), "no URL param can switch metering off");
  ok(!/sk-[A-Za-z0-9]{16,}|eyJ[A-Za-z0-9_-]{20,}|Bearer\s+[A-Za-z0-9._-]{16,}/.test(shared + kids + fx + read("check-kids-fx-metering.mjs")), "no key/token-looking strings");
  let diff = "";
  try { diff = (git("diff", "--name-only", "origin/main", "--", "stage", "talk", "usage-client.js") + git("ls-files", "--others", "--exclude-standard", "--", "stage", "talk", "usage-client.js")).split("\n").filter((n) => n && n !== "stage/index.html" && n !== "stage/earth-choices/index.html").join("\n"); } catch (e) { diff = `git error: ${e.message}`; }
  ok(diff === "", "stage runtime files, talk/ and usage-client.js are unchanged vs origin/main", diff);
  const allowed = ["usage-heartbeat.js", "kids/app.js", "kids/index.html", "fx/app.js", "fx/index.html"];
  const names = git("diff", "--name-only", "origin/main", "--", "kids", "fx").split("\n").filter(Boolean);
  ok(names.every((n) => allowed.includes(n)), "kids/ and fx/: only app.js / index.html differ from origin/main", names.join(", "));
}
if (NO_BROWSER) finish();

// ------------------------------------------------------------------ 3. browser
section("KIDS + FX in headless Chrome (live.medhug.ai and Decart SDK mocked; real usage-client.js loaded)");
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
  window.__stub = window.__stub || { disconnected: 0 };
  window.__stub.apiKey = opts && opts.apiKey;
  return { realtime: { connect: async (stream, o) => {
    window.__events.push("connect-start");
    await new Promise((r) => setTimeout(r, 50));
    window.__events.push("connected");
    const client = {
      set: async () => { window.__events.push("set"); await new Promise((r) => setTimeout(r, 100)); },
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
for (let i = 0; i < 50; i++) { try { const r = await fetch(`${BASE}/kids/index.html`); if (r.ok) break; } catch { /* wait */ } await sleep(100); }
const chromePath = process.env.PLAYWRIGHT_CHROME || (existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : undefined);
const browser = await chromium.launch({
  headless: true, executablePath: chromePath,
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required", "--no-sandbox"],
});

const SESSION_TOKEN = { status: 200, body: { token: "test-token", usage_session_id: "test-session", heartbeat_interval_s: 15 } };
const OLD_TOKEN = { status: 200, body: { token: "test-token" } }; // what the CURRENT production server returns
const UI = {
  kids: { url: "/kids/index.html", ready: "#col-left .char-card", start: async (p) => { await p.locator(".char-card").first().click(); await p.locator("#btn-logo-start").click(); },
    stop: async (p) => { await p.locator("#btn-stop").click(); }, up: "#btn-stop:not(.hidden)", msg: "#toast" },
  fx: { url: "/fx/index.html", ready: ".fx-btn", start: async (p) => { await p.locator(".fx-btn").first().click(); },
    stop: async (p) => { await p.locator("#btn-reset").click(); }, up: "#btn-reset:not(.hidden)", msg: "#toast" },
};
async function openPage(feat, { lang = null } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 900, height: 1400 }, permissions: ["camera"] });
  const page = await ctx.newPage();
  const errors = [], hits = [], tokenReqs = [];
  const mock = { token: SESSION_TOKEN, usage: [], usageDefault: { status: 200, body: { ok: true, continue: true } } };
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  const cors = (route) => ({ "access-control-allow-origin": route.request().headers().origin || "*", "access-control-allow-credentials": "true", "access-control-allow-headers": "content-type" });
  await ctx.route("https://esm.sh/@decartai/sdk", (r) => r.fulfill({ status: 200, contentType: "text/javascript", headers: { "access-control-allow-origin": "*" }, body: STUB_SDK }));
  await ctx.route("https://live.medhug.ai/**", async (r) => {
    const url = r.request().url();
    if (r.request().method() === "OPTIONS") return r.fulfill({ status: 204, headers: cors(r) });
    if (url.endsWith("/api/decart-token")) { tokenReqs.push(r.request().postData()); return r.fulfill({ status: mock.token.status, contentType: "application/json", headers: cors(r), body: JSON.stringify(mock.token.body) }); }
    if (url.endsWith("/api/usage")) {
      const body = JSON.parse(r.request().postData() || "{}");
      hits.push(body);
      const res = mock.usage.length ? mock.usage.shift() : mock.usageDefault;
      return r.fulfill({ status: res.status, contentType: "application/json", headers: cors(r), body: JSON.stringify(res.body) });
    }
    if (url.endsWith("/api/cabin-login")) return r.fulfill({ status: 200, contentType: "application/json", headers: cors(r), body: JSON.stringify({ authenticated: true }) });
    if (url.endsWith("/api/cabin-owner")) return r.fulfill({ status: 200, contentType: "application/json", headers: cors(r), body: JSON.stringify({ used_minutes: 0 }) });
    return r.fulfill({ status: 404, headers: cors(r) });
  });
  await page.addInitScript(`
    ${lang ? `try { localStorage.setItem("jt_lang", ${JSON.stringify(lang)}); } catch (_) {}` : ""}
    window.__events = [];
    window.__jtSkew = 0; window.__jtHbNow = () => Date.now() + window.__jtSkew; // test clock for the heartbeat
    const _fetch = window.fetch.bind(window);
    window.fetch = (u, o) => { try { if (String(u).endsWith("/api/usage")) { const b = JSON.parse(o.body); window.__events.push(b.session_id ? "usage:" + b.seq : "legacy"); } } catch (_) {} return _fetch(u, o); };
  `);
  await page.goto(BASE + UI[feat].url, { waitUntil: "load" });
  await page.waitForSelector(UI[feat].ready, { timeout: 20000 });
  return { ctx, page, errors, hits, tokenReqs, mock, feat };
}
const waitUp = (t) => t.page.waitForFunction(() => window.__events.includes("set"), null, { timeout: 20000 }).then(() => sleep(250));
const tick = (t, ms) => t.page.evaluate((d) => { window.__jtSkew += d; return window.__jtHb.tick(); }, ms);
const hbActive = (t) => t.page.evaluate(() => window.__jtHb.state().active);
const toastText = (t) => t.page.locator("#toast").textContent();
const allErrors = [];
const sessionHits = (t) => t.hits.filter((h) => h.session_id);
const legacyHits = (t) => t.hits.filter((h) => !h.session_id);

async function runSession(feat) {
  const L = `${feat}:`;
  const t = await openPage(feat);
  await UI[feat].start(t.page);
  await waitUp(t);
  ok(t.tokenReqs.length === 1 && JSON.stringify(JSON.parse(t.tokenReqs[0])) === JSON.stringify({ feature: feat, metering: "heartbeat" }), `${L} token request body is {feature:"${feat}", metering:"heartbeat"}`, String(t.tokenReqs[0]));
  ok(await t.page.evaluate(() => window.__stub.apiKey === "test-token"), `${L} issued token is handed to the SDK`);
  const ev = await t.page.evaluate(() => window.__events);
  const ic = ev.indexOf("connected"), iu = ev.indexOf("usage:0"), is = ev.indexOf("set");
  ok(ic >= 0 && iu > ic && is > iu, `${L} seq 0 is sent right after connect() resolves, before the first set()`, ev.join(" > "));
  ok(JSON.stringify(t.hits[0]) === JSON.stringify({ feature: feat, session_id: "test-session", seq: 0, seconds: 0, final: false }), `${L} seq 0 body {feature,session_id,seq:0,seconds:0,final:false}`, JSON.stringify(t.hits[0]));
  ok(!ev.includes("legacy"), `${L} legacy UsageClient does not report when usage_session_id is present`);
  // beats past 60 s: 75 s in one go (60 + 15), then 3 x 15 s
  await tick(t, 75000);
  for (let i = 0; i < 3; i++) await tick(t, 15000);
  await sleep(300);
  const secs = t.hits.slice(1).map((h) => h.seconds), seqs = t.hits.map((h) => h.seq);
  ok(secs.join() === "60,15,15,15,15" && seqs.join() === "0,1,2,3,4,5", `${L} heartbeats continue past 60 s: 60,15,15,15,15; seq strictly sequential`, `${secs.join()} / ${seqs.join()}`);
  ok(t.hits.every((h) => h.session_id === "test-session" && h.feature === feat && h.final === false && h.seconds <= 60), `${L} every beat has the issued session id, the right feature, final:false and <= 60 s`);
  // same-seq retry: the next beat gets a 500 -> resent with the SAME seq/body, then the new time under a new seq
  t.mock.usage.push({ status: 500, body: { error: "boom" } });
  const n0 = t.hits.length;
  await tick(t, 15000); await tick(t, 15000);
  await sleep(300);
  const r = t.hits.slice(n0);
  ok(r.length === 3 && JSON.stringify(r[0]) === JSON.stringify(r[1]) && r[0].seq === 6 && r[0].seconds === 15 && r[2].seq === 7 && r[2].seconds === 15, `${L} failed beat is resent with the same seq + body, new time goes in the next seq`, JSON.stringify(r));
  // final on stop
  const before = t.hits.length;
  await t.page.evaluate(() => { window.__jtSkew += 4000; });
  await UI[feat].stop(t.page);
  await t.page.waitForFunction(() => window.__events.includes("disconnect"), null, { timeout: 8000 });
  await sleep(500);
  const fin = t.hits.slice(before);
  ok(fin.length === 1 && fin[0].final === true && fin[0].seconds >= 4 && fin[0].seconds <= 9 && fin[0].seq === 8, `${L} stop sends exactly one final:true beat with the remaining seconds`, JSON.stringify(fin));
  ok(!(await hbActive(t)) && legacyHits(t).length === 0, `${L} heartbeat stopped after stop; no legacy report for this run`);
  await tick(t, 30000); await sleep(200);
  ok(t.hits.length === before + 1, `${L} no beats after stop`);
  allErrors.push(...t.errors);
  await t.ctx.close();

  // pagehide -> final via sendBeacon (text/plain); beforeunload also finalizes (the later pagehide is then a no-op)
  const pg = await openPage(feat);
  await UI[feat].start(pg.page); await waitUp(pg);
  const bc = await pg.page.evaluate(async () => {
    const out = []; window.__jtSkew += 12000;
    navigator.sendBeacon = (u, b) => { out.push({ u, type: b.type, p: b.text() }); return true; };
    window.dispatchEvent(new Event("pagehide"));
    window.dispatchEvent(new Event("pagehide"));
    return Promise.all(out.map(async (b) => ({ u: b.u, type: b.type, body: JSON.parse(await b.p) })));
  });
  ok(bc.length === 1 && bc[0].u.endsWith("/api/usage") && /^text\/plain/.test(bc[0].type) && bc[0].body.final === true && bc[0].body.seconds >= 12 && bc[0].body.seconds <= 16 && bc[0].body.session_id === "test-session" && bc[0].body.feature === feat, `${L} pagehide sends the final beat via sendBeacon (text/plain), once`, JSON.stringify(bc));
  allErrors.push(...pg.errors);
  await pg.ctx.close();
  const bu = await openPage(feat);
  await UI[feat].start(bu.page); await waitUp(bu);
  const buBc = await bu.page.evaluate(async () => {
    const out = []; window.__jtSkew += 9000;
    navigator.sendBeacon = (u, b) => { out.push({ p: b.text() }); return true; };
    window.dispatchEvent(new Event("beforeunload"));
    return Promise.all(out.map(async (b) => JSON.parse(await b.p)));
  });
  ok(buBc.length === 1 && buBc[0].final === true && buBc[0].session_id === "test-session", `${L} beforeunload sends the final beat`, JSON.stringify(buBc));
  allErrors.push(...bu.errors);
  await bu.ctx.close();

  // server stops: continue:false / 402 / non-retryable 409 (sequence_gap) / 400
  for (const [label, res, re] of [
    ["continue:false balance_empty", { status: 200, body: { ok: true, continue: false, reason: "balance_empty" } }, /Credits ran out/],
    ["continue:false cabin_disabled", { status: 200, body: { ok: true, continue: false, reason: "cabin_disabled" } }, /disabled/],
    ["402 balance_empty", { status: 402, body: { error: "balance_empty" } }, /Credits ran out/],
    ["409 sequence_gap", { status: 409, body: { error: "sequence_gap" } }, /session has ended/],
    ["400 bad_request", { status: 400, body: { error: "bad_request" } }, /session has ended/],
  ]) {
    const s = await openPage(feat);
    await UI[feat].start(s.page); await waitUp(s);
    s.mock.usage.push(res);
    await tick(s, 15000);
    await s.page.waitForFunction(() => window.__events.includes("disconnect"), null, { timeout: 8000 });
    await sleep(300);
    const n = s.hits.length;
    await tick(s, 15000); await sleep(200);
    const txt = await toastText(s);
    ok(re.test(txt) && !(await hbActive(s)) && s.hits.length === n && !s.hits.some((h) => h.final) && legacyHits(s).length === 0, `${L} ${label} stops the transform with a clear message; no more beats, no final, no legacy`, `${txt} / hits=${s.hits.length}`);
    allErrors.push(...s.errors);
    await s.ctx.close();
  }

  // token refusals: clear message, no transform, no metering
  for (const [lang, status, err, re] of [
    [null, 402, "balance_empty", /Credits ran out/], [null, 403, "cabin_disabled", /disabled/], [null, 409, "session_active", /already running/], [null, 409, "metering_required", /reload/],
    ["zh", 402, "balance_empty", /额度已用完/], ["zh", 403, "cabin_disabled", /停用/], ["zh", 409, "session_active", /使用中/], ["zh", 409, "metering_required", /刷新/],
  ]) {
    const g = await openPage(feat, { lang });
    g.mock.token = { status, body: { error: err } };
    await UI[feat].start(g.page);
    await g.page.waitForFunction(() => { const t = document.getElementById("toast"); return t && !t.classList.contains("hidden") && t.textContent.trim(); }, null, { timeout: 8000 });
    await sleep(300);
    const txt = await toastText(g);
    ok(re.test(txt) && g.hits.length === 0 && await g.page.evaluate(() => !window.__events.includes("connect-start")), `${L} token ${status} ${err} (${lang || "en"}) -> clear message, no connect, no metering`, txt);
    allErrors.push(...g.errors);
    await g.ctx.close();
  }
}

async function runLegacy(feat) {
  const L = `${feat} legacy:`;
  const t = await openPage(feat);
  t.mock.token = OLD_TOKEN;
  await UI[feat].start(t.page); await waitUp(t);
  ok(t.tokenReqs.length === 1 && JSON.parse(t.tokenReqs[0]).feature === feat, `${L} token still requested with the marker; old server answers {token} only`);
  ok(await t.page.evaluate(() => window.__stub.apiKey === "test-token"), `${L} transform works with the plain token`);
  await tick(t, 75000); await tick(t, 15000); await sleep(300);
  ok(t.hits.length === 0 && !(await hbActive(t)), `${L} no session beats and no usage request while running (UsageClient reports on stop, as today)`, JSON.stringify(t.hits));
  await sleep(1200);
  await UI[feat].stop(t.page);
  await t.page.waitForFunction(() => window.__events.includes("disconnect"), null, { timeout: 8000 });
  await sleep(500);
  ok(t.hits.length === 1 && t.hits[0].feature === feat && !("session_id" in t.hits[0]) && !("seq" in t.hits[0]) && Number.isInteger(t.hits[0].seconds) && t.hits[0].seconds >= 2 && t.hits[0].seconds <= 20, `${L} exactly one legacy report {feature, seconds} on stop`, JSON.stringify(t.hits));
  // next run on the SAME page, server now issues sessions: session only, legacy silent
  t.mock.token = SESSION_TOKEN; t.hits.length = 0; await t.page.evaluate(() => { window.__events.length = 0; });
  await UI[feat].start(t.page); await waitUp(t);
  await UI[feat].stop(t.page);
  await t.page.waitForFunction(() => window.__events.includes("disconnect"), null, { timeout: 8000 });
  await sleep(500);
  ok(t.hits.length === 2 && t.hits.every((h) => h.session_id === "test-session") && t.hits[0].seq === 0 && t.hits[1].final === true, `${L} the next run with usage_session_id is session-only (decision is per run); no double reporting`, JSON.stringify(t.hits));
  // and back to legacy
  t.mock.token = OLD_TOKEN; t.hits.length = 0;
  await UI[feat].start(t.page); await waitUp(t); await sleep(1100);
  await UI[feat].stop(t.page);
  await sleep(600);
  ok(t.hits.length === 1 && !t.hits[0].session_id, `${L} and a later run without usage_session_id is legacy again`, JSON.stringify(t.hits));
  allErrors.push(...t.errors);
  await t.ctx.close();
}

try {
  for (const feat of ["kids", "fx"]) {
    await runSession(feat);
    await runLegacy(feat);
  }
  const unexpected = allErrors.filter((e) => !/live\.medhug\.ai|esm\.sh|Failed to load resource|\[kids\]|status of (400|402|403|404|409|500)/.test(e));
  ok(unexpected.length === 0, "zero unexpected console errors / pageerrors", unexpected.slice(0, 5).join(" | "));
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
