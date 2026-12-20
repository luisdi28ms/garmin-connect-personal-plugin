#!/usr/bin/env node
// Garmin Connect Personal API - zero-dependency stdio MCP server.
// Endpoints, auth and field names verified against github.com/garmin/connect-personal-api-python
// (commit 958ef58) and the Personal API OpenAPI spec at
// https://developer.garmin.com/gc-developer-program/personal/swagger-docs/

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const SERVER_NAME = "garmin-connect-personal";
const SERVER_VERSION = "0.1.0";
const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

// ---- Verified Garmin constants (official client constants.py / auth.py) ----
const DEFAULT_BASE_URL = "https://personal.connectapi.garmin.com";
const TOKEN_PATH = "/personalapitoken-service/personal-api/personal-api-key/token";
const REFRESH_WINDOW_MS = 60 * 60 * 1000; // official client refreshes within 1 hour of expiry
const DEFAULT_KEY_FILE = path.join(os.homedir(), ".config", "garmin", "connect-personal-api-key");
const KEY_PAGE = "https://connect.garmin.com/app/settings/personalApiToken";
const TIMEOUT_MS = 30_000;

const env = process.env;
const trimSlash = (u) => u.replace(/\/+$/, "");
// Overrides exist only so local tests can point at a mock server.
const API_BASE = trimSlash(env.GARMIN_API_BASE_URL || env.GARMIN_PERSONAL_API_BASE_URL || DEFAULT_BASE_URL);
const AUTH_BASE = trimSlash(env.GARMIN_AUTH_URL || API_BASE);

class ToolError extends Error {}

// ---------------------------------------------------------------- credentials
function resolveApiKey() {
  const fromEnv = (env.GARMIN_PERSONAL_API_KEY || "").trim();
  // An unexpanded placeholder is not a key.
  if (fromEnv && !/^\$\{[^}]+\}$/.test(fromEnv)) return { key: fromEnv, source: "env" };
  const file = env.GARMIN_PERSONAL_API_KEY_FILE || DEFAULT_KEY_FILE;
  try {
    const k = fs.readFileSync(file, "utf8").trim();
    if (k) return { key: k, source: "file" };
  } catch {
    // missing or unreadable: treated as no key
  }
  return { key: null, source: null };
}

function missingKeyMessage() {
  return (
    "No Garmin Personal API key found. Create a read-only key at " + KEY_PAGE +
    " (Create Key), then either set GARMIN_PERSONAL_API_KEY in the environment that launches this server, " +
    "or save the key (only the key, no quotes) to " + DEFAULT_KEY_FILE +
    ". The key is shown only once when created."
  );
}

// ---------------------------------------------------------------- auth
let cachedToken = null; // { token, expiresAtMs, keyFingerprint }
let pendingToken = null;

function jwtExpiryMs(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    const exp = Number(payload.exp);
    if (!Number.isFinite(exp)) throw new Error("no exp");
    return exp * 1000;
  } catch {
    throw new ToolError("Garmin's token endpoint returned a response that is not a JWT with an exp claim.");
  }
}

async function fetchWithTimeout(url, init) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw new ToolError("Network error calling Garmin (" + new URL(url).host + "): " + (e?.cause?.code || e?.name || e?.message || e));
  }
}

function httpErrorMessage(status, what, body, retryAfter) {
  const detail = body ? " Garmin said: " + body.slice(0, 300) : "";
  switch (status) {
    case 400:
      return "Garmin rejected the request (400) for " + what + ". Check dates (YYYY-MM-DD), ranges and activity type keys." + detail;
    case 401:
      return "Garmin returned 401 (authentication missing or invalid) for " + what + ". The Personal API key may be invalid, expired or deleted; check it at " + KEY_PAGE + "." + detail;
    case 403:
      return "Garmin returned 403 (not permitted) for " + what + ". The key or account is not allowed to access this resource." + detail;
    case 404:
      return "Garmin returned 404 (not found) for " + what + "." + detail;
    case 429:
      return "Garmin rate limit reached (429) for " + what + (retryAfter ? "; retry after " + retryAfter + " seconds" : "") + ". Wait before retrying and request fewer or smaller ranges.";
    default:
      return "Garmin returned HTTP " + status + " for " + what + "." + detail;
  }
}

async function exchangeToken(key) {
  const url = AUTH_BASE + TOKEN_PATH;
  const res = await fetchWithTimeout(url, {
    method: "POST",
    headers: { Accept: "*/*", Authorization: "ApiKey " + key },
  });
  const body = await res.text();
  if (!res.ok) throw new ToolError(httpErrorMessage(res.status, "token exchange", body.trim(), res.headers.get("retry-after")));
  const token = body.trim();
  return { token, expiresAtMs: jwtExpiryMs(token), keyFingerprint: key };
}

async function getToken(forceRefresh = false) {
  const { key } = resolveApiKey();
  if (!key) throw new ToolError(missingKeyMessage());
  const valid = cachedToken && cachedToken.keyFingerprint === key && cachedToken.expiresAtMs - Date.now() > REFRESH_WINDOW_MS;
  if (!forceRefresh && valid) return cachedToken.token;
  if (!pendingToken) {
    pendingToken = exchangeToken(key)
      .then((t) => (cachedToken = t))
      .finally(() => (pendingToken = null));
  }
  return (await pendingToken).token;
}

// ---------------------------------------------------------------- data requests
async function garminGet(pathname, params, { accept = "application/json", binary = false } = {}) {
  const url = new URL(API_BASE + pathname);
  for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  const what = "GET " + pathname;
  let token = await getToken();
  let res = await fetchWithTimeout(url, { headers: { Accept: accept, Authorization: "Bearer " + token } });
  if (res.status === 401) {
    // Token may have been invalidated early; re-exchange once.
    token = await getToken(true);
    res = await fetchWithTimeout(url, { headers: { Accept: accept, Authorization: "Bearer " + token } });
  }
  if (res.status === 204) return null;
  if (!res.ok) throw new ToolError(httpErrorMessage(res.status, what, (await res.text()).trim(), res.headers.get("retry-after")));
  if (binary) return Buffer.from(await res.arrayBuffer());
  const text = await res.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new ToolError("Garmin returned a non-JSON response for " + what + ".");
  }
}

// ---------------------------------------------------------------- dates
const DAY_MS = 86_400_000;
function isIsoDate(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
function todayLocal() {
  const d = new Date();
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
}
function addDays(s, n) {
  return new Date(Date.parse(s + "T00:00:00Z") + n * DAY_MS).toISOString().slice(0, 10);
}
function daysBetween(a, b) {
  return Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / DAY_MS);
}
function checkDate(name, v) {
  if (!isIsoDate(v)) throw new ToolError(name + " must be a calendar date in YYYY-MM-DD format, got " + JSON.stringify(v) + ".");
  return v;
}

// Resolve {date} or {start_date,end_date}; defaults to today. Returns inclusive range.
function resolveRange(args, { defaultDays = 1 } = {}) {
  if (args.date !== undefined) {
    if (args.start_date !== undefined || args.end_date !== undefined) throw new ToolError("Pass either date, or start_date/end_date, not both.");
    const d = checkDate("date", args.date);
    return { start: d, end: d };
  }
  let start = args.start_date, end = args.end_date;
  if (start === undefined && end === undefined) {
    end = todayLocal();
    start = addDays(end, -(defaultDays - 1));
  } else if (start === undefined) {
    end = checkDate("end_date", end);
    start = addDays(end, -(defaultDays - 1));
  } else if (end === undefined) {
    start = checkDate("start_date", start);
    end = start;
  }
  checkDate("start_date", start);
  checkDate("end_date", end);
  if (start > end) throw new ToolError("start_date (" + start + ") is after end_date (" + end + ").");
  const span = daysBetween(start, end) + 1;
  if (span > 366) throw new ToolError("Date range covers " + span + " days; the maximum per call is 366. Split it into smaller ranges.");
  return { start, end };
}

// Split an inclusive range into chunks of at most maxDays days (Garmin documents per-endpoint maxima).
function chunkRange(start, end, maxDays) {
  if (!maxDays) return [[start, end]];
  const out = [];
  let s = start;
  while (s <= end) {
    const e = addDays(s, maxDays - 1);
    out.push([s, e < end ? e : end]);
    s = addDays(e, 1);
  }
  return out;
}

// ---------------------------------------------------------------- shaping helpers
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
function pick(obj, map) {
  const out = {};
  for (const [to, from] of Object.entries(map)) {
    const v = typeof from === "function" ? from(obj) : obj?.[from];
    if (v !== undefined && v !== null) out[to] = v;
  }
  return out;
}
const round = (n, d = 2) => (typeof n === "number" ? Math.round(n * 10 ** d) / 10 ** d : n);
const secsToHours = (s) => (typeof s === "number" ? round(s / 3600) : undefined);
const msToEpoch = (v) => {
  // Sleep timestamps are documented as date-time strings "in ms"; tolerate epoch numbers too.
  if (typeof v === "number") return v;
  if (typeof v === "string" && /^\d+$/.test(v)) return Number(v);
  if (typeof v === "string") { const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? v : v + "Z"); return Number.isNaN(t) ? undefined : t; }
  return undefined;
};
const isoFromMs = (ms) => (typeof ms === "number" ? new Date(ms).toISOString().replace(".000Z", "Z") : undefined);
const r1 = (n) => round(n, 1);
const r3 = (n) => round(n, 3);
const paceFromSpeed = (mps) => (typeof mps === "number" && mps > 0 ? round(1000 / mps / 60) : undefined);

// Turn descriptor-indexed rows (e.g. Body Battery, heart rate) into objects keyed by descriptor key.
function rowsToObjects(rows, descriptors, indexField, keyField) {
  if (!Array.isArray(rows)) return undefined;
  const cols = Array.isArray(descriptors)
    ? descriptors.map((d) => [d?.[indexField], d?.[keyField]]).filter(([i, k]) => Number.isInteger(i) && typeof k === "string")
    : [];
  return rows.map((row) => {
    if (!Array.isArray(row)) return row;
    if (!cols.length) return row;
    const o = {};
    for (const [i, k] of cols) if (row[i] !== undefined && row[i] !== null) o[k] = row[i];
    return o;
  });
}

// ---------------------------------------------------------------- domain mappers
function mapHrvSummary(s) {
  return pick(s || {}, {
    date: "calendarDate",
    last_night_avg_ms: "lastNightAvg",
    weekly_avg_ms: "weeklyAvg",
    last_night_5min_high_ms: "lastNight5MinHigh",
    status: "status",
    feedback: "feedbackPhrase",
    baseline: (o) => (isObj(o.baseline) ? pick(o.baseline, { low_upper: "lowUpper", balanced_low: "balancedLow", balanced_upper: "balancedUpper", marker_value: "markerValue" }) : undefined),
  });
}

function mapSleep(d) {
  if (!isObj(d)) return d;
  const scores = isObj(d.sleepScores) ? d.sleepScores : {};
  const scoreOut = {};
  for (const [k, v] of Object.entries(scores)) {
    if (isObj(v)) scoreOut[k] = pick(v, { value: "value", qualifier: "qualifierKey" });
  }
  const startMs = msToEpoch(d.sleepStartTimestampGMT);
  const endMs = msToEpoch(d.sleepEndTimestampGMT);
  return pick(d, {
    date: "calendarDate",
    sleep_seconds: "sleepTimeSeconds",
    sleep_hours: (o) => secsToHours(o.sleepTimeSeconds),
    deep_seconds: "deepSleepSeconds",
    light_seconds: "lightSleepSeconds",
    rem_seconds: "remSleepSeconds",
    awake_seconds: "awakeSleepSeconds",
    unmeasurable_seconds: "unmeasurableSleepSeconds",
    nap_seconds: "napTimeSeconds",
    awake_count: "awakeCount",
    score: () => (isObj(scores.overall) ? scores.overall.value : undefined),
    score_qualifier: () => (isObj(scores.overall) ? scores.overall.qualifierKey : undefined),
    score_feedback: "sleepScoreFeedback",
    score_components: () => (Object.keys(scoreOut).length ? scoreOut : undefined),
    quality: "sleepQualityTypePK",
    start_utc: () => isoFromMs(startMs),
    end_utc: () => isoFromMs(endMs),
    avg_sleep_stress: "avgSleepStress",
    avg_heart_rate: "avgHeartRate",
    avg_spo2: "averageSpO2Value",
    lowest_spo2: "lowestSpO2Value",
    avg_respiration: "averageRespirationValue",
    breathing_disruption: "breathingDisruptionSeverity",
    sleep_need_minutes: (o) => o.sleepNeed?.actual,
    next_sleep_need_minutes: (o) => o.nextSleepNeed?.actual,
    naps: (o) => (Array.isArray(o.dailyNapDTOS) ? o.dailyNapDTOS.map((n) => pick(n, { seconds: "napTimeSec", start_utc: "napStartTimestampGMT", end_utc: "napEndTimestampGMT" })) : undefined),
    note: "userNote",
  });
}

function mapBodyBattery(r, includeSeries) {
  const out = pick(r || {}, {
    date: "date",
    charged: "charged",
    drained: "drained",
    start_local: "startTimestampLocal",
    end_local: "endTimestampLocal",
    feedback: (o) => o.bodyBatteryDynamicFeedbackEvent?.feedbackShortType ?? o.bodyBatteryDynamicFeedbackEvent?.bodyBatteryLevel,
    events: (o) => (Array.isArray(o.bodyBatteryActivityEvent) ? o.bodyBatteryActivityEvent.map((e) => pick(e, { type: "eventType", start_utc: "eventStartTimeGmt", impact: "bodyBatteryImpact", duration_ms: "durationInMilliseconds", feedback: "shortFeedback" })) : undefined),
  });
  const series = rowsToObjects(r?.bodyBatteryValuesArray, r?.bodyBatteryValueDescriptorDTOList, "bodyBatteryValueDescriptorIndex", "bodyBatteryValueDescriptorKey");
  if (series) {
    const levels = series.map((p) => (isObj(p) ? p.bodyBatteryLevel : undefined)).filter((v) => typeof v === "number");
    if (levels.length) {
      out.highest = Math.max(...levels);
      out.lowest = Math.min(...levels);
      out.latest = levels[levels.length - 1];
    }
    out.readings_count = series.length;
    if (includeSeries) out.readings = series;
  }
  return out;
}

function mapDailySummary(s) {
  if (!isObj(s)) return s;
  return pick(s, {
    date: "calendarDate",
    steps: (o) => o.movement?.steps?.value,
    step_goal: (o) => o.movement?.steps?.goal,
    distance_m: (o) => o.movement?.steps?.distanceInMeters,
    floors_ascended: (o) => o.movement?.floorsAscended?.value,
    calories_total: (o) => o.calories?.burnedTotal,
    calories_active: (o) => o.calories?.burnedActive,
    calories_resting: (o) => o.calories?.burnedResting,
    resting_hr: (o) => o.heartRate?.restingValue,
    min_hr: (o) => o.heartRate?.minValue,
    max_hr: (o) => o.heartRate?.maxValue,
    stress_avg: (o) => o.stress?.avgLevel,
    stress_max: (o) => o.stress?.maxLevel,
    stress_qualifier: (o) => o.stress?.qualifier,
    body_battery: (o) => (isObj(o.bodyBattery) ? pick(o.bodyBattery, { min: "minValue", max: "maxValue", charged: "chargedValue", drained: "drainedValue", latest: "latestValue", end_of_day: "endOfDayValue" }) : undefined),
    intensity_minutes: (o) => (isObj(o.intensityMinutes) ? pick(o.intensityMinutes, { moderate: "moderate", vigorous: "vigorous", weekly_goal: "goal" }) : undefined),
    respiration_avg: (o) => o.respiration?.avgValue,
    spo2_avg: (o) => o.pulseOx?.avgValue,
    hydration_ml: (o) => o.hydration?.consumedInFractionalMl,
  });
}

function mapActivity(a) {
  if (!isObj(a)) return a;
  return pick(a, {
    id: "activityId",
    name: "activityName",
    type: (o) => o.activityType?.typeKey,
    start_local: "startTimeLocal",
    start_utc: "startTimeGMT",
    distance_m: (o) => r1(o.distance),
    distance_km: (o) => (typeof o.distance === "number" ? round(o.distance / 1000, 3) : undefined),
    duration_s: (o) => r1(o.duration),
    moving_duration_s: (o) => r1(o.movingDuration),
    elapsed_duration_s: (o) => r1(o.elapsedDuration),
    avg_speed_mps: (o) => r3(o.averageSpeed),
    avg_pace_min_per_km: (o) => paceFromSpeed(o.averageSpeed),
    elevation_gain_m: "elevationGain",
    calories: "calories",
    avg_hr: "averageHR",
    max_hr: "maxHR",
    avg_power_w: "avgPower",
    aerobic_training_effect: (o) => r1(o.aerobicTrainingEffect),
    anaerobic_training_effect: (o) => r1(o.anaerobicTrainingEffect),
    training_stress_score: "trainingStressScore",
    vo2max: "vO2MaxValue",
    steps: "steps",
    is_pr: "isPR",
  });
}

function mapActivityDetail(d) {
  if (!isObj(d)) return d;
  const s = isObj(d.summaryDTO) ? d.summaryDTO : {};
  return {
    ...pick(d, { id: "activityId", name: "activityName", description: "description", location: "locationName", type: (o) => o.activityTypeDTO?.typeKey }),
    ...pick(s, {
      start_local: "startTimeLocal",
      start_utc: "startTimeGMT",
      distance_m: (o) => r1(o.distance),
      distance_km: (o) => (typeof o.distance === "number" ? round(o.distance / 1000, 3) : undefined),
      duration_s: (o) => r1(o.duration),
      moving_duration_s: (o) => r1(o.movingDuration),
      elapsed_duration_s: (o) => r1(o.elapsedDuration),
      avg_speed_mps: (o) => r3(o.averageSpeed),
      avg_pace_min_per_km: (o) => paceFromSpeed(o.averageSpeed),
      elevation_gain_m: "elevationGain",
      elevation_loss_m: "elevationLoss",
      calories: "calories",
      avg_hr: "averageHR",
      max_hr: "maxHR",
      min_hr: "minHR",
    }),
    splits_count: Array.isArray(d.splitSummaries) ? d.splitSummaries.length : undefined,
  };
}

// Minimal ZIP central-directory listing (no extraction).
function listZipEntries(buf) {
  const entries = [];
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const compressed = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    entries.push({ name: buf.subarray(p + 46, p + 46 + nameLen).toString("utf8"), size_bytes: size, compressed_bytes: compressed });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

// ---------------------------------------------------------------- tools
const DATE = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Calendar date YYYY-MM-DD (user-local)." };
const RAW = { type: "boolean", description: "If true, also include Garmin's unmodified response under raw.", default: false };
const RANGE_PROPS = {
  date: { ...DATE, description: "Single calendar date YYYY-MM-DD. Defaults to today when no dates are given." },
  start_date: { ...DATE, description: "Inclusive start date YYYY-MM-DD." },
  end_date: { ...DATE, description: "Inclusive end date YYYY-MM-DD." },
};

async function fetchChunked(start, end, maxDays, call, extract) {
  const chunks = chunkRange(start, end, maxDays);
  const items = [];
  const raws = [];
  for (const [s, e] of chunks) {
    const raw = await call(s, e);
    raws.push(raw);
    const part = extract(raw);
    if (Array.isArray(part)) items.push(...part);
  }
  return { items, raws, requests: chunks.length };
}

const tools = [
  {
    name: "garmin_hrv",
    description: "Heart rate variability (HRV): overnight average, 7-day weekly average, status (BALANCED/UNBALANCED/LOW/POOR) and baseline for one day or a date range. With a single date, also returns that night's HRV readings unless include_readings is false.",
    inputSchema: {
      type: "object",
      properties: { ...RANGE_PROPS, include_readings: { type: "boolean", description: "For a single date, include per-reading HRV values (default true).", default: true }, raw: RAW },
      additionalProperties: false,
    },
    run: async (a) => {
      const { start, end } = resolveRange(a, { defaultDays: 7 });
      // Single-night detail (with readings) when the caller names one date; ranges use daily summaries.
      const singleNight = start === end && (a.date !== undefined || (a.start_date !== undefined && a.start_date === a.end_date));
      if (singleNight) {
        const raw = await garminGet("/hrv-service/hrv/" + start);
        if (raw === null) return { date: start, hrv: null, note: "No HRV data for this date (Garmin returned no content)." };
        const out = { ...mapHrvSummary(raw.hrvSummary), date: raw.hrvSummary?.calendarDate ?? start };
        out.sleep_window_local = raw.sleepStartTimestampLocal || raw.sleepEndTimestampLocal ? { start: raw.sleepStartTimestampLocal, end: raw.sleepEndTimestampLocal } : undefined;
        if (a.include_readings !== false && Array.isArray(raw.hrvReadings)) {
          out.readings = raw.hrvReadings.map((r) => pick(r, { hrv_ms: "hrvValue", time_local: "readingTimeLocal" }));
        }
        if (a.raw) out.raw = raw;
        return JSON.parse(JSON.stringify(out));
      }
      const raw = await garminGet("/hrv-service/hrv/daily/" + start + "/" + end);
      const list = Array.isArray(raw?.hrvSummaries) ? raw.hrvSummaries : [];
      const out = { start_date: start, end_date: end, days: list.map(mapHrvSummary) };
      if (raw === null) out.note = "No HRV data in this range (Garmin returned no content).";
      if (a.raw) out.raw = raw;
      return out;
    },
  },
  {
    name: "garmin_sleep",
    description: "Sleep for one night (full detail: stages, score and components, SpO2, respiration, sleep need, naps) or per-night summaries over a date range (Garmin limits each request to 31 days; longer ranges are fetched in chunks).",
    inputSchema: {
      type: "object",
      properties: { ...RANGE_PROPS, detail: { type: "boolean", description: "Force the detailed single-night endpoint (only valid for one date)." }, raw: RAW },
      additionalProperties: false,
    },
    run: async (a) => {
      const { start, end } = resolveRange(a);
      if (a.detail && start !== end) throw new ToolError("detail=true works for a single date only.");
      if (start === end && (a.detail || a.date !== undefined || (a.start_date === undefined && a.end_date === undefined) || a.start_date === a.end_date)) {
        const raw = await garminGet("/sleep-service/sleep/dailySleep", { date: start });
        const dto = isObj(raw?.dailySleepDTO) ? raw.dailySleepDTO : raw;
        const out = { date: start, sleep: dto ? mapSleep(dto) : null };
        if (!dto) out.note = "No sleep data for this date.";
        if (a.raw) out.raw = raw;
        return out;
      }
      const { items, raws } = await fetchChunked(start, end, 31, (s, e) => garminGet("/sleep-service/sleep/dailySleepSummariesByDate", { startDate: s, endDate: e }), (r) => (Array.isArray(r) ? r : []));
      const out = { start_date: start, end_date: end, nights: items.map(mapSleep) };
      if (a.raw) out.raw = raws.length === 1 ? raws[0] : raws;
      return out;
    },
  },
  {
    name: "garmin_body_battery",
    description: "Daily Body Battery (recovery/energy) reports: charged, drained, highest, lowest and latest levels, plus the events that affected it. Range is split into 31-day requests (Garmin's documented maximum). Set include_readings for the intraday time series.",
    inputSchema: {
      type: "object",
      properties: { ...RANGE_PROPS, include_readings: { type: "boolean", default: false }, raw: RAW },
      additionalProperties: false,
    },
    run: async (a) => {
      const { start, end } = resolveRange(a, { defaultDays: 7 });
      const { items, raws } = await fetchChunked(start, end, 31, (s, e) => garminGet("/wellness-service/wellness/bodyBattery/reports/daily", { startDate: s, endDate: e }), (r) => (Array.isArray(r) ? r : []));
      const out = { start_date: start, end_date: end, days: items.map((r) => mapBodyBattery(r, a.include_readings === true)) };
      if (a.raw) out.raw = raws.length === 1 ? raws[0] : raws;
      return out;
    },
  },
  {
    name: "garmin_daily_summary",
    description: "Daily wellness summaries over a date range (up to 1 year per Garmin request): steps, distance, calories, resting/min/max heart rate, stress, Body Battery, intensity minutes, respiration, SpO2.",
    inputSchema: { type: "object", properties: { ...RANGE_PROPS, raw: RAW }, additionalProperties: false },
    run: async (a) => {
      const { start, end } = resolveRange(a, { defaultDays: 7 });
      const raw = await garminGet("/usersummary-service/v2/dailysummaries", { startDate: start, endDate: end });
      const list = Array.isArray(raw?.data) ? raw.data : Array.isArray(raw) ? raw : [];
      const out = { start_date: start, end_date: end, days: list.map(mapDailySummary) };
      if (a.raw) out.raw = raw;
      return out;
    },
  },
  {
    name: "garmin_stress",
    description: "Daily stress statistics (overall stress level and durations) over a date range, split into 28-day requests (Garmin's documented maximum).",
    inputSchema: { type: "object", properties: { ...RANGE_PROPS, raw: RAW }, additionalProperties: false },
    run: async (a) => {
      const { start, end } = resolveRange(a, { defaultDays: 7 });
      const { items, raws } = await fetchChunked(start, end, 28, (s, e) => garminGet("/usersummary-service/stats/stress/daily/" + s + "/" + e), (r) => (Array.isArray(r) ? r : []));
      const out = {
        start_date: start,
        end_date: end,
        days: items.map((d) => ({
          date: d?.calendarDate,
          ...pick(isObj(d?.values) ? d.values : {}, {
            overall_stress_level: "overallStressLevel",
            rest_seconds: "restStressDuration",
            low_stress_seconds: "lowStressDuration",
            medium_stress_seconds: "mediumStressDuration",
            high_stress_seconds: "highStressDuration",
          }),
        })),
      };
      if (a.raw) out.raw = raws.length === 1 ? raws[0] : raws;
      return out;
    },
  },
  {
    name: "garmin_activities",
    description: "List recorded activities (newest first by default) with distance, duration, pace, heart rate, training effect and activity IDs. Supports date range, activity type filters and pagination.",
    inputSchema: {
      type: "object",
      properties: {
        start_date: RANGE_PROPS.start_date,
        end_date: RANGE_PROPS.end_date,
        activity_type: { type: "string", description: "Parent activity type key, e.g. running, cycling, swimming (see garmin_activity_types)." },
        activity_sub_type: { type: "string", description: "Subtype key, e.g. trail_running, lap_swimming." },
        start: { type: "integer", minimum: 0, description: "Zero-based offset (default 0)." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Page size (default 20)." },
        raw: RAW,
      },
      additionalProperties: false,
    },
    run: async (a) => {
      const params = { start: a.start ?? 0, limit: a.limit ?? 20 };
      if (a.start_date !== undefined) params.startDate = checkDate("start_date", a.start_date);
      if (a.end_date !== undefined) params.endDate = checkDate("end_date", a.end_date);
      if (params.startDate && params.endDate && params.startDate > params.endDate) throw new ToolError("start_date is after end_date.");
      if (a.activity_type) params.activityType = a.activity_type;
      if (a.activity_sub_type) params.activitySubType = a.activity_sub_type;
      const raw = await garminGet("/activitylist-service/activities/search/activities", params);
      const list = Array.isArray(raw) ? raw : [];
      const out = { start: params.start, limit: params.limit, count: list.length, activities: list.map(mapActivity) };
      if (list.length === params.limit) out.next_start = params.start + params.limit;
      if (a.raw) out.raw = raw;
      return out;
    },
  },
  {
    name: "garmin_activity",
    description: "Details for one activity by ID: summary measurements (distance, duration, pace, elevation, heart rate) and split count.",
    inputSchema: {
      type: "object",
      properties: { activity_id: { type: "integer", minimum: 1 }, include_splits: { type: "boolean", default: false }, raw: RAW },
      required: ["activity_id"],
      additionalProperties: false,
    },
    run: async (a) => {
      const id = checkActivityId(a.activity_id);
      const raw = await garminGet("/activity-service/activity/" + id);
      const out = mapActivityDetail(raw) || { id };
      if (a.include_splits && Array.isArray(raw?.splitSummaries)) out.splits = raw.splitSummaries;
      if (a.raw) out.raw = raw;
      return out;
    },
  },
  {
    name: "garmin_activity_file",
    description: "Download the original activity file (ZIP containing the .FIT file) for an activity ID and save it to disk. Returns the saved path and the ZIP contents listing.",
    inputSchema: {
      type: "object",
      properties: {
        activity_id: { type: "integer", minimum: 1 },
        output_dir: { type: "string", description: "Directory to save into (default: <PLUGIN_DATA or temp>/activities)." },
        overwrite: { type: "boolean", default: false },
      },
      required: ["activity_id"],
      additionalProperties: false,
    },
    run: async (a) => {
      const id = checkActivityId(a.activity_id);
      const buf = await garminGet("/download-service/files/activity/" + id, undefined, {
        accept: "application/zip, application/x-zip-compressed, application/octet-stream",
        binary: true,
      });
      if (!buf || !buf.length) throw new ToolError("Garmin returned an empty activity file for activity " + id + ".");
      const dir = a.output_dir ? path.resolve(a.output_dir) : path.join(env.PLUGIN_DATA || os.tmpdir(), "garmin-connect-personal", "activities");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, "activity-" + id + ".zip");
      if (fs.existsSync(file) && !a.overwrite) throw new ToolError("File already exists: " + file + ". Pass overwrite=true to replace it.");
      fs.writeFileSync(file, buf);
      const entries = listZipEntries(buf);
      return { activity_id: Number(id), path: file, size_bytes: buf.length, zip_entries: entries ?? "not a ZIP archive" };
    },
  },
  {
    name: "garmin_activity_types",
    description: "List Garmin activity type keys and their parent keys, for filtering garmin_activities.",
    inputSchema: { type: "object", properties: { raw: RAW }, additionalProperties: false },
    run: async (a) => {
      const raw = await garminGet("/activity-service/activity/activityTypes/simple");
      const list = Array.isArray(raw) ? raw : [];
      const out = { types: list.map((t) => pick(t, { key: "key", parent: "parent" })) };
      if (a.raw) out.raw = raw;
      return out;
    },
  },
  {
    name: "garmin_heart_rate",
    description: "Daily heart rate for one date: resting, min and max heart rate and 7-day average resting HR; optionally the intraday readings.",
    inputSchema: { type: "object", properties: { date: DATE, include_readings: { type: "boolean", default: false }, raw: RAW }, additionalProperties: false },
    run: async (a) => {
      const date = a.date === undefined ? todayLocal() : checkDate("date", a.date);
      const raw = await garminGet("/wellness-service/wellness/dailyHeartRate", { date });
      const out = { date, ...pick(raw || {}, { resting_hr: "restingHeartRate", min_hr: "minHeartRate", max_hr: "maxHeartRate", last_7_days_avg_resting_hr: "lastSevenDaysAvgRestingHeartRate" }) };
      if (a.include_readings) {
        const series = rowsToObjects(raw?.heartRateValues, raw?.heartRateValueDescriptors, "index", "key");
        if (series) out.readings = series;
      }
      if (a.raw) out.raw = raw;
      return out;
    },
  },
  {
    name: "garmin_profile",
    description: "Check the connection and return profile settings (display name, time zone, measurement system). Useful to verify the API key works.",
    inputSchema: { type: "object", properties: { raw: RAW }, additionalProperties: false },
    run: async (a) => {
      const raw = await garminGet("/userprofile-service/userprofile/settings");
      const out = pick(raw || {}, { display_name: "displayName", time_zone: "timeZone", measurement_system: "measurementSystem", locale: "preferredLocale" });
      if (a.raw) out.raw = raw;
      return out;
    },
  },
];

function checkActivityId(v) {
  const s = String(v ?? "");
  if (!/^\d+$/.test(s) || Number(s) <= 0) throw new ToolError("activity_id must be a positive integer.");
  return s;
}

// ---------------------------------------------------------------- MCP / JSON-RPC
const toolList = tools.map(({ name, description, inputSchema }) => ({
  name,
  description,
  inputSchema,
  annotations: { readOnlyHint: name !== "garmin_activity_file", openWorldHint: true },
}));

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}
function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}
function replyError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handle(msg) {
  if (!isObj(msg) || msg.jsonrpc !== "2.0") {
    if (msg && msg.id !== undefined) replyError(msg.id, -32600, "Invalid Request");
    return;
  }
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  switch (method) {
    case "initialize": {
      const requested = params?.protocolVersion;
      reply(id, {
        protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions: "Read-only access to the user's own Garmin Connect data via the Garmin Connect Personal API. Dates are YYYY-MM-DD in the user's local calendar.",
      });
      return;
    }
    case "notifications/initialized":
    case "notifications/cancelled":
      return;
    case "ping":
      if (!isNotification) reply(id, {});
      return;
    case "tools/list":
      reply(id, { tools: toolList });
      return;
    case "tools/call": {
      const tool = tools.find((t) => t.name === params?.name);
      if (!tool) {
        replyError(id, -32602, "Unknown tool: " + params?.name);
        return;
      }
      const args = isObj(params?.arguments) ? params.arguments : {};
      const allowed = Object.keys(tool.inputSchema.properties || {});
      const unknown = Object.keys(args).filter((k) => !allowed.includes(k));
      try {
        if (unknown.length) throw new ToolError("Unknown argument(s): " + unknown.join(", ") + ". Allowed: " + allowed.join(", ") + ".");
        for (const req of tool.inputSchema.required || []) if (args[req] === undefined) throw new ToolError("Missing required argument: " + req + ".");
        const result = await tool.run(args);
        reply(id, { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: isObj(result) ? result : undefined });
      } catch (e) {
        const message = e instanceof ToolError ? e.message : "Unexpected error: " + (e?.message || String(e));
        reply(id, { content: [{ type: "text", text: message }], isError: true });
      }
      return;
    }
    default:
      if (!isNotification) replyError(id, -32601, "Method not found: " + method);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    replyError(null, -32700, "Parse error");
    return;
  }
  const msgs = Array.isArray(msg) ? msg : [msg];
  for (const m of msgs) handle(m).catch((e) => { if (m?.id !== undefined) replyError(m.id, -32603, "Internal error: " + (e?.message || e)); });
});
