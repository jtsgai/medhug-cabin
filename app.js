// Root TRY ON loader: fetches the SAME pinned core (jsDelivr @424f015, NOT changed) and patches it in memory.
// Metering: shared /usage-heartbeat.js (contract v2, POST https://live.medhug.ai/api/usage). See METERING.md.
import { installBrowser as installHeartbeat, fetchHeartbeatToken, tokenText } from "./usage-heartbeat.js?v=m3";
const origin = location.origin + location.pathname.replace(/[^/]+$/, "");
const APP_SRC = "https://cdn.jsdelivr.net/gh/jtsgai/medhug-cabin@424f015159b7b2cca6cacb471eaf6aae439bc1ab/app.js";
const isEn = () => { try { return (localStorage.getItem("jt_lang") || "zh") === "en"; } catch (_) { return false; } };

function reasonFromError(err) {
  const raw = String(err && err.message || err || "").toLowerCase();
  // Server gates on the token request (clear zh/en messages).
  for (const code of ["balance_empty", "cabin_disabled", "session_active"]) if (raw.includes(code)) return tokenText(code, isEn());
  if (raw.includes("notallowed") || raw.includes("permission") || raw.includes("no camera")) return "摄像头未允许";
  if (raw.includes("402") || raw.includes("credit") || raw.includes("insufficient") || raw.includes("额度")) return "额度不足";
  if (raw.includes("timeout") || raw.includes("network") || raw.includes("failed to fetch")) return "连接超时";
  if (raw.includes("服务暂时不可用")) return "服务暂时不可用";
  return "连接失败";
}
window.__jtTryonReasonFrom = reasonFromError;
installHeartbeat(window);
// Token request: {feature:"tryon", metering:"heartbeat"}; stores the issued usage session for the heartbeat start.
window.__jtFreshDecartToken = () => fetchHeartbeatToken(window);
// Connect epoch: every end/cancel (camera off, disconnect, failed connect) bumps it. A connect that was started under an
// older epoch and resolves late (camera toggled off mid-connect, 30 s race timeout) is disconnected and never metered.
// __jtEndLucy (defined by the disconnectApi patch) = what the core's own toggleCamera-off does: cancel + disconnect Lucy, nothing else.
// Cancel also drops the unused usage session id so a later start can never reuse a stale one; the old session id is never resumed.
window.__jtConnEpoch = 0;
window.__jtCancelTryon = () => { window.__jtConnEpoch++; try { window.__jtHb?.setPending(null); } catch (_) { /* ignore */ } return window.__jtHb?.stop(); };

// Verifiable patches: every patch is counted. A miss is console.error'd and listed in window.__jtTryonPatchReport.
// Function replacers on purpose (String.replace would interpret "$" in a replacement string).
// critical = metering/billing patches: a miss aborts loading (never run an unbilled try-on silently).
const report = [];
window.__jtTryonPatchReport = report;
function patch(code, name, from, to, { expectedCount = 1, critical = false } = {}) {
  const count = code.split(from).length - 1;
  const ok = count === expectedCount;
  report.push({ name, count, expected: expectedCount, ok, critical });
  if (!ok) {
    console.error(`[TRYON] patch "${name}" did not match the pinned core (count=${count}, expected ${expectedCount})`);
    if (critical) throw new Error(`TRYON critical patch "${name}" missed (count=${count})`);
    if (count === 0) return code;
  }
  return code.split(from).join(to);
}

const raw = await fetch(APP_SRC).then((r) => {
  if (!r.ok) throw new Error("cannot load app core");
  return r.text();
});

let code = raw;
code = patch(code, "config-import", 'import{DECART_API_KEY}from"./config.js";', 'const DECART_API_KEY="fresh";');
code = patch(code, "token-inject",
  'const e=models.realtime("lucy-vton-latest"),n=createDecartClient({apiKey:DECART_API_KEY})',
  'const e=models.realtime("lucy-vton-latest"),__jtEp=window.__jtConnEpoch,__jtTok=await window.__jtFreshDecartToken(),n=createDecartClient({apiKey:__jtTok})', { critical: true });
code = patch(code, "connect-input", "n.realtime.connect(localStream,{", "n.realtime.connect((window.__jtVtonIn||localStream),{");
code = patch(code, "import-config", 'from"./config.js"', `from"${origin}config.js"`, { expectedCount: 0 });
code = patch(code, "import-i18n", 'from"./i18n.js"', `from"${origin}i18n.js"`);
// Metering start: right after realtime.connect() resolved, before applyGarment (seq 0, 0 s). The token (and its usage
// session) was fetched in token-inject above.
code = patch(code, "metering-start",
  "realtimeClient=a,apiConnected=!0,boostEndLater(),await applyGarment(t)",
  "window.__jtConnEpoch!==__jtEp?(a.disconnect?.(),window.__jtCancelTryon()):(realtimeClient=a,apiConnected=!0,window.__jtHb?.start(),boostEndLater(),await applyGarment(t))", { critical: true });
// Metering end (final beat): session end, disconnect, camera off, failed connect after start.
code = patch(code, "metering-disconnect", "function disconnectApi(){", "window.__jtEndLucy=()=>{window.__jtCancelTryon();if(realtimeClient){try{realtimeClient.disconnect()}catch(t){}realtimeClient=null}apiConnected=!1};function disconnectApi(){window.__jtCancelTryon();", { critical: true });
code = patch(code, "metering-end-session", "function endSession(){", "window.__jtEndTryon=()=>endSession();function endSession(){window.__jtHb?.stop();", { critical: true });
code = patch(code, "metering-camera-off", "async function toggleCamera(){if(cameraEnabled){cameraEnabled=!1,", "async function toggleCamera(){if(cameraEnabled){window.__jtCancelTryon(),cameraEnabled=!1,", { critical: true });
code = patch(code, "metering-connect-failed", '}catch(t){if(console.warn("[JT] API connect failed",t)', '}catch(t){if(window.__jtCancelTryon(),console.warn("[JT] API connect failed",t)', { critical: true });
code = patch(code, "toast-reason",
  'toast(String(t&&t.message||t||"API连接失败").slice(0,80))',
  'window.__jtTryonReason?.(window.__jtTryonReasonFrom?.(t)||"连接失败")');
// (The former "skip-empty-key" patch never matched - the check is the tail of a comma expression in the pinned
// core - and is harmless because DECART_API_KEY is "fresh"; it was removed instead of kept as dead code.)

await import(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
