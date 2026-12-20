// Smoke + behavioral tests for the Garmin Connect Personal MCP server.
// Mock HTTP server reproduces the token exchange and endpoint shapes from
// garmin/connect-personal-api-python and the Personal API OpenAPI spec.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(here, "..", "server", "index.mjs");
const results = [];
function check(name, cond, detail = "") {
  results.push({ name, pass: !!cond, detail });
  console.log((cond ? "PASS" : "FAIL") + "  " + name + (cond || !detail ? "" : "  -> " + detail));
}

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const makeJwt = (expSec) => b64({ alg: "none" }) + "." + b64({ exp: expSec, sub: "test" }) + ".sig";

// ---------- mock Garmin ----------
const KEY = "test-personal-key";
const state = { tokenCalls: [], dataCalls: [], tokenStatus: 200, dataStatusOnce: null, tokenTtlSec: 24 * 3600 };
function zipOf(name, content) {
  // Build a minimal stored ZIP.
  const data = Buffer.from(content);
  const crc = zlib.crc32 ? zlib.crc32(data) : 0;
  const n = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc >>> 0, 14);
  local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(n.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc >>> 0, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(n.length, 28); central.writeUInt32LE(0, 42);
  const cdOffset = local.length + n.length + data.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length + n.length, 12); eocd.writeUInt32LE(cdOffset, 16);
  return Buffer.concat([local, n, data, central, n, eocd]);
}

const mock = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;
  if (req.method === "POST" && p === "/personalapitoken-service/personal-api/personal-api-key/token") {
    state.tokenCalls.push({ auth: req.headers.authorization, accept: req.headers.accept });
    if (state.tokenStatus !== 200 || req.headers.authorization !== "ApiKey " + KEY) {
      res.writeHead(state.tokenStatus !== 200 ? state.tokenStatus : 401); res.end("unauthorized"); return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(makeJwt(Math.floor(Date.now() / 1000) + state.tokenTtlSec) + "\n");
    return;
  }
  state.dataCalls.push({ path: p, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization, accept: req.headers.accept });
  if (!/^Bearer /.test(req.headers.authorization || "")) { res.writeHead(401); res.end(); return; }
  if (state.dataStatusOnce) { const s = state.dataStatusOnce; state.dataStatusOnce = null; res.writeHead(s, s === 429 ? { "retry-after": "30" } : {}); res.end("mock error"); return; }
  const json = (o, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  let m;
  if ((m = p.match(/^\/hrv-service\/hrv\/daily\/([\d-]+)\/([\d-]+)$/))) {
    return json({ userProfilePk: 1, hrvSummaries: [
      { calendarDate: m[1], weeklyAvg: 52, lastNightAvg: 55, lastNight5MinHigh: 80, status: "BALANCED", feedbackPhrase: "NONE", baseline: { lowUpper: 40, balancedLow: 45, balancedUpper: 65, markerValue: 0.5 } },
      { calendarDate: m[2], weeklyAvg: 51, lastNightAvg: 48, lastNight5MinHigh: 70, status: "UNBALANCED", baseline: { lowUpper: 40, balancedLow: 45, balancedUpper: 65, markerValue: 0.3 } },
    ] });
  }
  if ((m = p.match(/^\/hrv-service\/hrv\/([\d-]+)$/))) {
    if (m[1] === "2026-01-01") { res.writeHead(204); res.end(); return; }
    return json({ userProfilePk: 1, hrvSummary: { calendarDate: m[1], weeklyAvg: 52, lastNightAvg: 55, lastNight5MinHigh: 80, status: "BALANCED", baseline: { lowUpper: 40, balancedLow: 45, balancedUpper: 65, markerValue: 0.5 } },
      hrvReadings: [{ hrvValue: 50, readingTimeGMT: "2026-12-18T06:00:00.0", readingTimeLocal: "2026-12-18T00:00:00.0" }, { hrvValue: 61, readingTimeGMT: "2026-12-18T06:05:00.0", readingTimeLocal: "2026-12-18T00:05:00.0" }],
      sleepStartTimestampLocal: "2026-12-17T22:30:00.0", sleepEndTimestampLocal: "2026-12-18T06:10:00.0" });
  }
  if (p === "/sleep-service/sleep/dailySleep") {
    return json({ calendarDate: url.searchParams.get("date"), sleepTimeSeconds: 27000, deepSleepSeconds: 5400, lightSleepSeconds: 14400, remSleepSeconds: 6000, awakeSleepSeconds: 1200,
      sleepStartTimestampGMT: 1797560000000, sleepEndTimestampGMT: 1797587000000, avgSleepStress: 18, averageSpO2Value: 96, avgHeartRate: 52,
      sleepScores: { overall: { value: 82, qualifierKey: "GOOD" }, deepPercentage: { value: 75, qualifierKey: "GOOD" } }, sleepNeed: { actual: 480 } });
  }
  if (p === "/sleep-service/sleep/dailySleepSummariesByDate") {
    return json([{ calendarDate: url.searchParams.get("startDate"), sleepTimeSeconds: 25200, sleepScores: { overall: { value: 70, qualifierKey: "FAIR" } } },
      { calendarDate: url.searchParams.get("endDate"), sleepTimeSeconds: 28800, sleepScores: { overall: { value: 88, qualifierKey: "GOOD" } } }]);
  }
  if (p === "/wellness-service/wellness/bodyBattery/reports/daily") {
    return json([{ date: url.searchParams.get("startDate"), charged: 60, drained: 45, startTimestampLocal: "x", endTimestampLocal: "y",
      bodyBatteryValueDescriptorDTOList: [{ bodyBatteryValueDescriptorIndex: 0, bodyBatteryValueDescriptorKey: "timestamp" }, { bodyBatteryValueDescriptorIndex: 1, bodyBatteryValueDescriptorKey: "bodyBatteryLevel" }],
      bodyBatteryValuesArray: [[1, 30], [2, 85], [3, 62]],
      bodyBatteryActivityEvent: [{ eventType: "SLEEP", bodyBatteryImpact: 55, eventStartTimeGmt: "2026-12-18T04:30:00.0" }] }]);
  }
  if (p === "/usersummary-service/v2/dailysummaries") {
    return json({ data: [{ calendarDate: url.searchParams.get("startDate"), movement: { steps: { value: 9000, goal: 8000, distanceInMeters: 7000 } },
      calories: { burnedTotal: 2500, burnedActive: 700 }, heartRate: { restingValue: 50, minValue: 44, maxValue: 160 }, stress: { avgLevel: 30, maxLevel: 80, qualifier: "balanced" },
      bodyBattery: { minValue: 20, maxValue: 90, chargedValue: 60, drainedValue: 50 }, intensityMinutes: { moderate: 20, vigorous: 30, goal: 150 }, respiration: { avgValue: 14 }, pulseOx: { avgValue: 97 }, hydration: { consumedInFractionalMl: 1500 } }] });
  }
  if ((m = p.match(/^\/usersummary-service\/stats\/stress\/daily\/([\d-]+)\/([\d-]+)$/))) {
    return json([{ calendarDate: m[1], values: { overallStressLevel: 28, highStressDuration: 1200, restStressDuration: 20000 } }]);
  }
  if (p === "/activitylist-service/activities/search/activities") {
    const limit = Number(url.searchParams.get("limit"));
    return json(Array.from({ length: limit }, (_, i) => ({ activityId: 1000 + i, activityName: "Pool swim", activityType: { typeId: 4, typeKey: "lap_swimming", parentTypeId: 26 },
      startTimeLocal: "2026-12-18 06:05:00", distance: 2000, duration: 2400, averageSpeed: 0.8333, averageHR: 130, maxHR: 150, calories: 500, isPR: false })));
  }
  if ((m = p.match(/^\/activity-service\/activity\/(\d+)$/))) {
    return json({ activityId: Number(m[1]), activityName: "Pool swim", activityTypeDTO: { typeKey: "lap_swimming" }, summaryDTO: { startTimeLocal: "2026-12-18T06:05:00.0", distance: 2000, duration: 2400, averageSpeed: 0.8333, averageHR: 130, maxHR: 150, calories: 500 }, splitSummaries: [{}, {}] });
  }
  if ((m = p.match(/^\/download-service\/files\/activity\/(\d+)$/))) {
    const z = zipOf(m[1] + "_ACTIVITY.fit", "FITDATA");
    res.writeHead(200, { "content-type": "application/x-zip-compressed" }); res.end(z); return;
  }
  if (p === "/activity-service/activity/activityTypes/simple") return json([{ key: "running", parent: null }, { key: "trail_running", parent: "running" }]);
  if (p === "/wellness-service/wellness/dailyHeartRate") return json({ calendarDate: { localDate: url.searchParams.get("date") }, restingHeartRate: 49, minHeartRate: 43, maxHeartRate: 150, lastSevenDaysAvgRestingHeartRate: 50,
    heartRateValueDescriptors: [{ index: 0, key: "timestamp" }, { index: 1, key: "heartrate" }], heartRateValues: [[1, 55], [2, null]] });
  if (p === "/userprofile-service/userprofile/settings") return json({ displayName: "luis", timeZone: "America/Costa_Rica", measurementSystem: "metric" });
  res.writeHead(404); res.end("no route " + p);
});

await new Promise((r) => mock.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + mock.address().port;

// ---------- MCP client ----------
function startServer(extraEnv) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "garmin-home-"));
  const child = spawn(process.execPath, [SERVER], {
    env: { PATH: process.env.PATH, HOME: home, ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const pending = new Map();
  let nextId = 1;
  const stdoutLines = [];
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      stdoutLines.push(line);
      const msg = JSON.parse(line);
      if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    }
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n");
  const rpc = (method, params) => new Promise((resolve) => { const id = nextId++; pending.set(id, resolve); send({ jsonrpc: "2.0", id, method, params }); });
  const notify = (method) => send({ jsonrpc: "2.0", method });
  const call = async (name, args = {}) => {
    const r = await rpc("tools/call", { name, arguments: args });
    const text = r.result?.content?.[0]?.text;
    let data = null; try { data = JSON.parse(text); } catch {}
    return { isError: !!r.result?.isError, text, data, rpcError: r.error };
  };
  const stop = () => new Promise((r) => { child.on("exit", r); child.stdin.end(); });
  return { rpc, notify, call, stop, stdoutLines, get stderr() { return stderr; } };
}

// ---------- 1. no key ----------
{
  const c = startServer({});
  const init = await c.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  check("initialize returns protocol + serverInfo", init.result?.protocolVersion === "2025-06-18" && init.result?.serverInfo?.name === "garmin-connect-personal", JSON.stringify(init));
  c.notify("notifications/initialized");
  const ping = await c.rpc("ping");
  check("ping", ping.result && Object.keys(ping.result).length === 0);
  const list = await c.rpc("tools/list");
  const names = (list.result?.tools || []).map((t) => t.name);
  check("tools/list returns 11 tools with schemas", names.length === 11 && list.result.tools.every((t) => t.inputSchema?.type === "object"), names.join(","));
  const r = await c.call("garmin_profile");
  check("no key -> clean actionable error", r.isError && /No Garmin Personal API key/.test(r.text) && /personalApiToken/.test(r.text), r.text);
  const bad = await c.rpc("tools/call", { name: "nope" });
  check("unknown tool -> JSON-RPC error", bad.error?.code === -32602);
  const unk = await c.rpc("does/not/exist");
  check("unknown method -> -32601", unk.error?.code === -32601);
  await c.stop();

  const c2 = startServer({ GARMIN_PERSONAL_API_KEY: "$" + "{GARMIN_PERSONAL_API_KEY}" });
  await c2.rpc("initialize", { protocolVersion: "2025-06-18" });
  const r2 = await c2.call("garmin_hrv", { date: "2026-12-18" });
  check("unexpanded placeholder treated as missing key", r2.isError && /No Garmin Personal API key/.test(r2.text), r2.text);
  await c2.stop();
}

// ---------- 2. mock Garmin ----------
{
  state.tokenCalls.length = 0; state.dataCalls.length = 0;
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "garmin-fit-"));
  const c = startServer({ GARMIN_PERSONAL_API_KEY: KEY, GARMIN_API_BASE_URL: base, PLUGIN_DATA: outDir });
  await c.rpc("initialize", { protocolVersion: "2025-06-18" });
  c.notify("notifications/initialized");

  const prof = await c.call("garmin_profile");
  check("profile shaped", prof.data?.time_zone === "America/Costa_Rica" && prof.data.display_name === "luis", prof.text);
  check("token exchange: POST with Authorization 'ApiKey <key>' and Accept */*", state.tokenCalls.length === 1 && state.tokenCalls[0].auth === "ApiKey " + KEY && state.tokenCalls[0].accept === "*/*", JSON.stringify(state.tokenCalls));
  check("data call uses Bearer token", /^Bearer ey/.test(state.dataCalls[0]?.auth || ""), state.dataCalls[0]?.auth);

  const hrv = await c.call("garmin_hrv", { date: "2026-12-18" });
  check("HRV single night shaped with readings", hrv.data?.last_night_avg_ms === 55 && hrv.data.status === "BALANCED" && hrv.data.baseline?.balanced_low === 45 && hrv.data.readings?.length === 2 && hrv.data.readings[1].hrv_ms === 61, hrv.text);
  check("HRV single-night path", state.dataCalls.at(-1).path === "/hrv-service/hrv/2026-12-18");
  const hrvNone = await c.call("garmin_hrv", { date: "2026-01-01" });
  check("HRV 204 -> no data note", !hrvNone.isError && hrvNone.data?.hrv === null, hrvNone.text);
  const hrvRange = await c.call("garmin_hrv", { start_date: "2026-12-12", end_date: "2026-12-18" });
  check("HRV range shaped", hrvRange.data?.days?.length === 2 && hrvRange.data.days[1].status === "UNBALANCED", hrvRange.text);
  check("HRV range path", state.dataCalls.at(-1).path === "/hrv-service/hrv/daily/2026-12-12/2026-12-18");
  const hrvDefault = await c.call("garmin_hrv", {});
  check("HRV default = last 7 days range", state.dataCalls.at(-1).path.startsWith("/hrv-service/hrv/daily/"), state.dataCalls.at(-1).path);

  const sleep = await c.call("garmin_sleep", { date: "2026-12-18" });
  check("sleep single night shaped", sleep.data?.sleep?.score === 82 && sleep.data.sleep.sleep_hours === 7.5 && sleep.data.sleep.deep_seconds === 5400 && sleep.data.sleep.sleep_need_minutes === 480, sleep.text);
  const sleepRange = await c.call("garmin_sleep", { start_date: "2026-10-01", end_date: "2026-12-10", raw: true });
  const sleepCalls = state.dataCalls.filter((d) => d.path === "/sleep-service/sleep/dailySleepSummariesByDate").slice(-3);
  check("sleep range 71 days split into 31-day chunks", sleepCalls.length === 3 && sleepCalls[0].query.startDate === "2026-10-01" && sleepCalls[0].query.endDate === "2026-10-31" && sleepCalls[1].query.startDate === "2026-11-01" && sleepCalls[2].query.endDate === "2026-12-10", JSON.stringify(sleepCalls.map((x) => x.query)));
  check("sleep range shaped + raw", sleepRange.data?.nights?.length === 6 && sleepRange.data.nights[0].score === 70 && Array.isArray(sleepRange.data.raw), sleepRange.text?.slice(0, 300));

  const bb = await c.call("garmin_body_battery", { start_date: "2026-12-01", end_date: "2026-12-18" });
  const d0 = bb.data?.days?.[0];
  check("body battery shaped (charged/drained/high/low/latest/events)", d0?.charged === 60 && d0.highest === 85 && d0.lowest === 30 && d0.latest === 62 && d0.events?.[0]?.type === "SLEEP" && d0.readings === undefined, bb.text);
  const bbCalls = state.dataCalls.filter((d) => d.path === "/wellness-service/wellness/bodyBattery/reports/daily").slice(-1);
  check("body battery 18-day range fits one 31-day request", bb.data?.days?.length === 1 && bbCalls[0]?.query.startDate === "2026-12-01" && bbCalls[0]?.query.endDate === "2026-12-18", JSON.stringify(bbCalls[0]?.query));
  const bbSeries = await c.call("garmin_body_battery", { date: "2026-12-18", include_readings: true });
  check("body battery readings decoded via descriptors", bbSeries.data?.days?.[0]?.readings?.[1]?.bodyBatteryLevel === 85, bbSeries.text);

  const ds = await c.call("garmin_daily_summary", { start_date: "2026-12-18", end_date: "2026-12-18" });
  check("daily summary shaped from nested v2 groups", ds.data?.days?.[0]?.steps === 9000 && ds.data.days[0].resting_hr === 50 && ds.data.days[0].body_battery?.max === 90 && ds.data.days[0].hydration_ml === 1500, ds.text);

  const st = await c.call("garmin_stress", { start_date: "2026-11-01", end_date: "2026-12-18" });
  const stCalls = state.dataCalls.filter((d) => d.path.startsWith("/usersummary-service/stats/stress/daily/")).slice(-2);
  check("stress 48 days split into 28-day chunks", stCalls.length === 2 && stCalls[0].path.endsWith("/2026-11-01/2026-11-28") && stCalls[1].path.endsWith("/2026-11-29/2026-12-18"), JSON.stringify(stCalls.map((x) => x.path)));
  check("stress shaped with snake_case fields", st.data?.days?.[0]?.overall_stress_level === 28 && st.data.days[0].high_stress_seconds === 1200 && st.data.days[0].overallStressLevel === undefined, st.text);

  const acts = await c.call("garmin_activities", { start_date: "2026-12-01", end_date: "2026-12-18", activity_type: "swimming", limit: 5 });
  const ac = state.dataCalls.at(-1);
  check("activities query params forwarded", ac.query.start === "0" && ac.query.limit === "5" && ac.query.startDate === "2026-12-01" && ac.query.activityType === "swimming", JSON.stringify(ac.query));
  check("activities shaped + pagination hint", acts.data?.activities?.[0]?.type === "lap_swimming" && acts.data.activities[0].distance_km === 2 && acts.data.activities[0].avg_pace_min_per_km === 20 && acts.data.next_start === 5, acts.text);

  const act = await c.call("garmin_activity", { activity_id: 1000, include_splits: true });
  check("activity floats rounded (no float32 noise)", acts.data?.activities?.[0]?.duration_s === 2400 && String(acts.data.activities[0].avg_speed_mps).length <= 5, JSON.stringify(acts.data?.activities?.[0]));
  check("activity detail shaped", act.data?.type === "lap_swimming" && act.data.distance_m === 2000 && act.data.splits_count === 2 && act.data.splits.length === 2, act.text);

  const file = await c.call("garmin_activity_file", { activity_id: 1000 });
  const saved = file.data?.path && fs.existsSync(file.data.path);
  check("activity file saved with ZIP listing", saved && file.data.zip_entries?.[0]?.name === "1000_ACTIVITY.fit" && /zip/.test(state.dataCalls.at(-1).accept), file.text);
  const again = await c.call("garmin_activity_file", { activity_id: 1000 });
  check("activity file refuses overwrite by default", again.isError && /already exists/.test(again.text), again.text);

  const hr = await c.call("garmin_heart_rate", { date: "2026-12-18", include_readings: true });
  check("heart rate shaped", hr.data?.resting_hr === 49 && hr.data.readings?.[0]?.heartrate === 55, hr.text);
  const types = await c.call("garmin_activity_types");
  check("activity types", types.data?.types?.[1]?.parent === "running", types.text);

  const badDate = await c.call("garmin_sleep", { date: "18/12/2026" });
  check("invalid date rejected locally", badDate.isError && /YYYY-MM-DD/.test(badDate.text), badDate.text);
  const unknownArg = await c.call("garmin_sleep", { day: "2026-12-18" });
  check("unknown argument rejected", unknownArg.isError && /Unknown argument/.test(unknownArg.text), unknownArg.text);
  const tooLong = await c.call("garmin_daily_summary", { start_date: "2024-01-01", end_date: "2026-12-18" });
  check("range > 366 days rejected", tooLong.isError && /366/.test(tooLong.text), tooLong.text);

  const tokensBefore = state.tokenCalls.length;
  for (let i = 0; i < 3; i++) await c.call("garmin_profile");
  check("token cached across calls (no extra exchanges)", state.tokenCalls.length === tokensBefore, "exchanges=" + state.tokenCalls.length);

  state.dataStatusOnce = 429;
  const rl = await c.call("garmin_profile");
  check("429 -> rate-limit message with retry-after", rl.isError && /rate limit/.test(rl.text) && /30 seconds/.test(rl.text), rl.text);
  state.dataStatusOnce = 401;
  const before401 = state.tokenCalls.length;
  const re = await c.call("garmin_profile");
  check("401 on data -> re-exchange token once and retry", !re.isError && state.tokenCalls.length === before401 + 1, re.text + " exchanges " + (state.tokenCalls.length - before401));
  state.dataStatusOnce = 403;
  const f = await c.call("garmin_profile");
  check("403 -> permission message", f.isError && /403/.test(f.text), f.text);

  const leaked = c.stdoutLines.some((l) => l.includes(KEY));
  check("API key never appears in server output", !leaked);
  await c.stop();
}

// ---------- 3. token near expiry is refreshed ----------
{
  state.tokenCalls.length = 0; state.tokenTtlSec = 30 * 60; // 30 min < 1h refresh window
  const c = startServer({ GARMIN_PERSONAL_API_KEY: KEY, GARMIN_API_BASE_URL: base });
  await c.rpc("initialize", { protocolVersion: "2025-06-18" });
  await c.call("garmin_profile");
  await c.call("garmin_profile");
  check("token expiring within 1h is refreshed on next call", state.tokenCalls.length === 2, "exchanges=" + state.tokenCalls.length);
  await c.stop();
  state.tokenTtlSec = 24 * 3600;
}

// ---------- 4. bad key ----------
{
  const c = startServer({ GARMIN_PERSONAL_API_KEY: "wrong-key", GARMIN_API_BASE_URL: base });
  await c.rpc("initialize", { protocolVersion: "2025-06-18" });
  const r = await c.call("garmin_profile");
  check("invalid key -> 401 message pointing to key page", r.isError && /401/.test(r.text) && /personalApiToken/.test(r.text), r.text);
  await c.stop();
}

// ---------- 5. key file fallback ----------
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "garmin-keyfile-"));
  fs.mkdirSync(path.join(home, ".config", "garmin"), { recursive: true });
  fs.writeFileSync(path.join(home, ".config", "garmin", "connect-personal-api-key"), KEY + "\n");
  const child = spawn(process.execPath, [SERVER], { env: { PATH: process.env.PATH, HOME: home, GARMIN_API_BASE_URL: base }, stdio: ["pipe", "pipe", "pipe"] });
  const out = [];
  child.stdout.on("data", (d) => out.push(d.toString()));
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "garmin_profile", arguments: {} } }) + "\n");
  await new Promise((r) => setTimeout(r, 1500));
  child.kill();
  const msg = JSON.parse(out.join("").trim().split("\n")[0] || "{}");
  check("key read from ~/.config/garmin/connect-personal-api-key when env unset", msg.result && !msg.result.isError, JSON.stringify(msg).slice(0, 300));
}

mock.close();
const failed = results.filter((r) => !r.pass);
console.log("\n" + (results.length - failed.length) + "/" + results.length + " checks passed");
fs.writeFileSync(path.join(here, "results.json"), JSON.stringify(results, null, 2));
process.exit(failed.length ? 1 : 0);
