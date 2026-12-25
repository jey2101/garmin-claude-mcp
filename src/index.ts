import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import OAuthProvider from "@cloudflare/workers-oauth-provider";

const BASE = "https://intervals.icu/api/v1";

export class MyMCP extends McpAgent {
  server = new McpServer({ name: "Intervals.icu", version: "1.0.0" });

  private authHeader() {
    return `Basic ${btoa(`API_KEY:${this.env.INTERVALS_API_KEY}`)}`;
  }

  private async icu(path: string, init: RequestInit = {}) {
    const res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: { ...init.headers, Authorization: this.authHeader(), "Content-Type": "application/json" },
    });
    if (!res.ok) throw new Error(`intervals.icu ${res.status}: ${await res.text()}`);
    const text = await res.text();
    if (!text) return { ok: true };
    try {
      return JSON.parse(text);
    } catch {
      return { ok: true, raw: text };
    }
  }

  async init() {
    const athlete = this.env.INTERVALS_ATHLETE_ID;

    this.server.tool(
      "getRecentActivities",
      { days: z.number().optional().describe("Days back, default 14") },
      async ({ days = 14 }) => {
        const oldest = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
        const data = await this.icu(`/athlete/${athlete}/activities?oldest=${oldest}`);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "getWellness",
      { days: z.number().optional().describe("Days back, default 7") },
      async ({ days = 7 }) => {
        const oldest = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
        const data = await this.icu(`/athlete/${athlete}/wellness?oldest=${oldest}`);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "listUpcomingEvents",
      { days: z.number().optional().describe("Days ahead, default 14") },
      async ({ days = 14 }) => {
        const today = new Date().toISOString().slice(0, 10);
        const newest = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
        const data = await this.icu(`/athlete/${athlete}/events?oldest=${today}&newest=${newest}`);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "createWorkout",
      {
        date: z.string().describe("YYYY-MM-DD"),
        name: z.string(),
        type: z.string().describe("Run, Ride, Swim, etc."),
        description: z.string().describe("Structured steps, e.g. '- 10m Z2\\n- 6x800m Z4, 400m Z1 jog\\n- 10m Z2'"),
      },
      async ({ date, name, type, description }) => {
        const data = await this.icu(`/athlete/${athlete}/events`, {
          method: "POST",
          body: JSON.stringify({ start_date_local: `${date}T00:00:00`, category: "WORKOUT", type, name, description }),
        });
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "updateWorkout",
      {
        eventId: z.number().describe("Event ID from listUpcomingEvents"),
        date: z.string().optional().describe("YYYY-MM-DD"),
        name: z.string().optional(),
        type: z.string().optional(),
        description: z.string().optional(),
      },
      async ({ eventId, date, name, type, description }) => {
        const body: Record<string, unknown> = {};
        if (date) body.start_date_local = `${date}T00:00:00`;
        if (name) body.name = name;
        if (type) body.type = type;
        if (description) body.description = description;
        const data = await this.icu(`/athlete/${athlete}/events/${eventId}`, {
          method: "PUT",
          body: JSON.stringify(body),
        });
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "getActivityIntervals",
      {
        activityId: z.string().describe("Activity id from getRecentActivities, e.g. 'i221708978'"),
      },
      async ({ activityId }) => {
        const data = await this.icu(`/activity/${encodeURIComponent(activityId)}/intervals`);
        const list: any[] = Array.isArray(data?.icu_intervals) ? data.icu_intervals : [];
        const intervals = list.map((iv: any, i: number) => ({
          n: i + 1,
          type: iv.type ?? null,
          label: iv.label ?? null,
          start_s: iv.start_time ?? null,
          end_s: iv.end_time ?? null,
          moving_time_s: iv.moving_time ?? iv.elapsed_time ?? null,
          distance_m: round(iv.distance, 1),
          pace_per_km: paceFromSpeed(iv.average_speed),
          gap_per_km: paceFromSpeed(iv.gap),
          avg_hr: round(iv.average_heartrate, 0),
          max_hr: round(iv.max_heartrate, 0),
          avg_cadence_spm: cadenceSpm(iv.average_cadence),
          avg_watts: round(iv.average_watts, 0),
          avg_stride_m: round(iv.average_stride, 2),
          intensity: round(iv.intensity, 0),
          training_load: round(iv.training_load, 0),
        }));
        const groups = Array.isArray(data?.icu_groups)
          ? data.icu_groups.map((g: any) => ({
              id: g.id ?? null,
              count: g.count ?? null,
              moving_time_s: g.moving_time ?? null,
              distance_m: round(g.distance, 1),
              pace_per_km: paceFromSpeed(g.average_speed),
              avg_hr: round(g.average_heartrate, 0),
              max_hr: round(g.max_heartrate, 0),
            }))
          : [];
        return { content: [{ type: "text", text: JSON.stringify({ activityId, intervals, groups }) }] };
      },
    );

    this.server.tool(
      "getActivityStreams",
      {
        activityId: z.string().describe("Activity id from getRecentActivities, e.g. 'i221708978'"),
        resolution: z
          .enum(["second", "10s", "30s", "minute", "km"])
          .optional()
          .describe("'second' = every recorded point (large); '10s'/'30s'/'minute' = time buckets; 'km' = per-km splits. Default 'minute'."),
        startSec: z.number().optional().describe("Only include data from this many seconds into the activity"),
        endSec: z.number().optional().describe("Only include data up to this many seconds into the activity"),
      },
      async ({ activityId, resolution = "minute", startSec, endSec }) => {
        const wanted = [
          "time",
          "distance",
          "velocity_smooth",
          "heartrate",
          "cadence",
          "watts",
          "altitude",
          "stance_time",
          "vertical_oscillation",
          "step_length",
        ];
        const raw = await this.icu(
          `/activity/${encodeURIComponent(activityId)}/streams?types=${wanted.join(",")}`,
        );
        const streams: Record<string, number[]> = {};
        for (const s of Array.isArray(raw) ? raw : []) {
          if (s && typeof s.type === "string" && Array.isArray(s.data)) streams[s.type] = s.data;
        }
        const result = summarizeStreams(streams, resolution, startSec, endSec);
        return { content: [{ type: "text", text: JSON.stringify({ activityId, resolution, ...result }) }] };
      },
    );

    this.server.tool(
      "getWatchSettings",
      {
        activityId: z
          .string()
          .describe("Activity id from getRecentActivities (a run recorded on the watch), e.g. 'i221708978'"),
      },
      async ({ activityId }) => {
        const res = await fetch(`${BASE}/activity/${encodeURIComponent(activityId)}/file`, {
          headers: { Authorization: this.authHeader() },
        });
        if (!res.ok) throw new Error(`intervals.icu ${res.status}: ${await res.text()}`);
        let bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
          const ds = new Response(bytes).body!.pipeThrough(new DecompressionStream("gzip"));
          bytes = new Uint8Array(await new Response(ds).arrayBuffer());
        }
        const settings = readFitSettings(bytes);
        return { content: [{ type: "text", text: JSON.stringify({ activityId, ...settings }) }] };
      },
    );

    this.server.tool(
      "getAthleteSettings",
      {},
      async () => {
        const a = await this.icu(`/athlete/${athlete}`);
        const sports: any[] = Array.isArray(a?.sportSettings) ? a.sportSettings : [];
        const sportSettings = sports.map((s: any) => ({
          id: s.id ?? null,
          types: s.types ?? null,
          lthr: s.lthr ?? null,
          max_hr: s.max_hr ?? null,
          hr_zones: s.hr_zones ?? null,
          hr_zone_names: s.hr_zone_names ?? null,
          hr_load_type: s.hr_load_type ?? null,
          threshold_pace_per_km: paceFromSpeed(s.threshold_pace),
          threshold_pace_mps: s.threshold_pace ?? null,
          pace_units: s.pace_units ?? null,
          pace_zones_pct: s.pace_zones ?? null,
          pace_zone_names: s.pace_zone_names ?? null,
          pace_load_type: s.pace_load_type ?? null,
          ftp: s.ftp ?? null,
        }));
        const result = {
          athleteId: a?.id ?? athlete,
          resting_hr: a?.icu_resting_hr ?? null,
          weight_kg: a?.icu_weight ?? null,
          timezone: a?.timezone ?? null,
          sportSettings,
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      },
    );

    this.server.tool(
      "updateSportSettings",
      {
        type: z.string().optional().describe("Sport type whose settings to change, default 'Run'"),
        hrZones: z
          .array(z.number())
          .optional()
          .describe(
            "Top bpm of each HR zone, ascending; the last value is the top of the last zone (usually max HR). E.g. [130,144,157,171,190] = Z1 <=130, Z2 131-144, Z3 145-157, Z4 158-171, Z5 172-190",
          ),
        hrZoneNames: z.array(z.string()).optional().describe("Optional names, one per zone"),
        lthr: z.number().optional().describe("Lactate threshold HR, bpm"),
        maxHr: z.number().optional().describe("Max HR, bpm"),
        thresholdPacePerKm: z.string().optional().describe("Threshold pace as m:ss per km, e.g. '5:40'"),
      },
      async ({ type = "Run", hrZones, hrZoneNames, lthr, maxHr, thresholdPacePerKm }) => {
        const a = await this.icu(`/athlete/${athlete}`);
        const sports: any[] = Array.isArray(a?.sportSettings) ? a.sportSettings : [];
        const s = sports.find((x: any) => Array.isArray(x.types) && x.types.includes(type));
        if (!s) throw new Error(`No sport settings found for type '${type}'`);

        const body: Record<string, unknown> = {};
        if (hrZones) {
          if (hrZones.some((v, i) => i > 0 && v <= hrZones[i - 1])) throw new Error("hrZones must be ascending");
          body.hr_zones = hrZones;
          if (hrZoneNames) {
            if (hrZoneNames.length !== hrZones.length) throw new Error("hrZoneNames needs one name per zone");
            body.hr_zone_names = hrZoneNames;
          }
        }
        if (lthr !== undefined) body.lthr = lthr;
        if (maxHr !== undefined) body.max_hr = maxHr;
        if (thresholdPacePerKm !== undefined) {
          const m = /^(\d{1,2}):([0-5]\d)$/.exec(thresholdPacePerKm.trim());
          if (!m) throw new Error("thresholdPacePerKm must look like '5:40'");
          body.threshold_pace = 1000 / (Number(m[1]) * 60 + Number(m[2]));
        }
        if (!Object.keys(body).length) throw new Error("Nothing to change");

        const before = { hr_zones: s.hr_zones ?? null, lthr: s.lthr ?? null, max_hr: s.max_hr ?? null, threshold_pace_per_km: paceFromSpeed(s.threshold_pace) };
        const u = await this.icu(`/athlete/${athlete}/sport-settings/${s.id}`, { method: "PUT", body: JSON.stringify(body) });
        const after = {
          hr_zones: u?.hr_zones ?? null,
          hr_zone_names: u?.hr_zone_names ?? null,
          lthr: u?.lthr ?? null,
          max_hr: u?.max_hr ?? null,
          threshold_pace_per_km: paceFromSpeed(u?.threshold_pace),
        };
        return { content: [{ type: "text", text: JSON.stringify({ sportSettingsId: s.id, types: s.types, before, after }) }] };
      },
    );

    this.server.tool(
      "getEvents",
      {
        oldest: z.string().describe("First day, YYYY-MM-DD (can be in the past)"),
        newest: z.string().optional().describe("Last day, YYYY-MM-DD. Default: same as oldest"),
      },
      async ({ oldest, newest }) => {
        const to = newest ?? oldest;
        const data = await this.icu(
          `/athlete/${athlete}/events?oldest=${encodeURIComponent(oldest)}&newest=${encodeURIComponent(to)}`,
        );
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "getPaceCurve",
      {
        curves: z
          .string()
          .optional()
          .describe(
            "Comma-separated periods, e.g. '42d', '90d', '1y', 'all', or 'r.2026-06-01.2026-12-31' for a date range. Default '42d,1y'.",
          ),
        type: z.string().optional().describe("Sport type, default 'Run'"),
      },
      async ({ curves = "42d,1y", type = "Run" }) => {
        const data = await this.icu(
          `/athlete/${athlete}/pace-curves.json?type=${encodeURIComponent(type)}&curves=${encodeURIComponent(curves)}`,
        );
        const list: any[] = Array.isArray(data?.list) ? data.list : Array.isArray(data) ? data : [];
        if (!list.length) {
          return { content: [{ type: "text", text: JSON.stringify({ note: "No pace curve data returned", raw: data }) }] };
        }
        const result = list.map((c: any) => ({
          id: c.id ?? null,
          label: c.label ?? null,
          start: c.start_date_local ?? null,
          end: c.end_date_local ?? null,
          best_efforts: bestEfforts(c),
        }));
        return { content: [{ type: "text", text: JSON.stringify({ type, curves: result }) }] };
      },
    );

    this.server.tool(
      "getGear",
      "List gear tracked in intervals.icu with total distance, time and number of activities. Shoes only by default. Read-only.",
      {
        type: z.string().optional().describe("Gear type, e.g. 'Shoes' or 'Bike', or 'all'. Default 'Shoes'"),
        includeRetired: z.boolean().optional().describe("Also list retired gear, default false"),
      },
      async ({ type = "Shoes", includeRetired = false }) => {
        const data = await this.icu(`/athlete/${athlete}/gear`);
        if (!Array.isArray(data)) throw new Error("Unexpected gear response from intervals.icu");
        const wanted = type.toLowerCase();
        const ofType = data.filter((g: any) => wanted === "all" || String(g.type).toLowerCase() === wanted);
        const shown = includeRetired ? ofType : ofType.filter((g: any) => !g.retired);
        const result = {
          type,
          gear: shown.map(summarizeGear).sort((a, b) => (b.distance_km ?? 0) - (a.distance_km ?? 0)),
          retired_hidden: ofType.length - shown.length,
          ...(data.length ? {} : { note: "No gear is tracked in intervals.icu" }),
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      },
    );

    this.server.tool(
      "deleteEvent",
      { eventId: z.number().describe("Event ID from listUpcomingEvents") },
      async ({ eventId }) => {
        const data = await this.icu(`/athlete/${athlete}/events/${eventId}`, { method: "DELETE" });
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );
  }
}

// ---------- helpers for intervals and streams ----------

const EFFORT_DISTANCES: [string, number][] = [
  ["400m", 400],
  ["1km", 1000],
  ["1mile", 1609.34],
  ["3km", 3000],
  ["5km", 5000],
  ["10km", 10000],
  ["half", 21097.5],
  ["marathon", 42195],
];

// A pace curve holds parallel arrays: distance (m) and best time (s) for that distance,
// plus the activity it came from. Report the standard race distances that the curve reaches.
function bestEfforts(curve: any) {
  const dist: number[] = Array.isArray(curve?.distance) ? curve.distance : [];
  const secs: number[] = Array.isArray(curve?.values) ? curve.values : Array.isArray(curve?.secs) ? curve.secs : [];
  const acts: any[] = Array.isArray(curve?.activity_id) ? curve.activity_id : [];
  const out: Record<string, unknown> = {};
  if (!dist.length || dist.length !== secs.length) return out;
  for (const [label, d] of EFFORT_DISTANCES) {
    // first point at or beyond the target distance (distances are ascending)
    const i = dist.findIndex((x) => typeof x === "number" && x >= d - 0.5);
    if (i < 0 || typeof secs[i] !== "number") continue;
    // scale time to the exact target distance if the point overshoots slightly
    const t = dist[i] > d ? (secs[i] * d) / dist[i] : secs[i];
    const s = Math.round(t);
    out[label] = {
      time: `${Math.floor(s / 3600) ? Math.floor(s / 3600) + ":" : ""}${String(Math.floor((s % 3600) / 60)).padStart(Math.floor(s / 3600) ? 2 : 1, "0")}:${String(s % 60).padStart(2, "0")}`,
      seconds: s,
      pace_per_km: paceFromSpeed(d / t),
      activity_id: acts[i] ?? null,
    };
  }
  return out;
}

function round(v: unknown, digits: number): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

// intervals.icu reports gear distances in metres and times in seconds.
function summarizeGear(g: any) {
  const km = (m: unknown) => (typeof m === "number" ? round(m / 1000, 1) : null);
  const reminders: any[] = Array.isArray(g.reminders) ? g.reminders : [];
  return {
    id: g.id ?? null,
    name: g.name ?? null,
    type: g.type ?? null,
    distance_km: km(g.distance),
    hours: typeof g.time === "number" ? round(g.time / 3600, 1) : null,
    activities: g.activities ?? null,
    purchased: g.purchased ?? null,
    retired: g.retired ?? null,
    notes: g.notes ?? null,
    distance_reminders: reminders
      .filter((r) => typeof r.distance === "number" && r.distance > 0)
      .map((r) => ({ name: r.name ?? null, limit_km: km(r.distance), used_km: km(r.distance_used) })),
  };
}

function paceFromSpeed(mps: unknown): string | null {
  if (typeof mps !== "number" || !Number.isFinite(mps) || mps <= 0.3) return null;
  const secs = Math.round(1000 / mps);
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
}

// intervals.icu stores running cadence per foot (Garmin style); report steps per minute.
function cadenceSpm(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return null;
  return Math.round(v < 120 ? v * 2 : v);
}

function mean(xs: number[]): number | null {
  const ok = xs.filter((x) => typeof x === "number" && Number.isFinite(x));
  return ok.length ? ok.reduce((a, b) => a + b, 0) / ok.length : null;
}

function maxOf(xs: number[]): number | null {
  const ok = xs.filter((x) => typeof x === "number" && Number.isFinite(x));
  return ok.length ? Math.max(...ok) : null;
}

function summarizeStreams(
  s: Record<string, number[]>,
  resolution: "second" | "10s" | "30s" | "minute" | "km",
  startSec?: number,
  endSec?: number,
) {
  const time = s.time ?? [];
  const n = time.length;
  if (!n) return { error: "No stream data for this activity", columns: [], rows: [] };

  const nonzeroCad = (s.cadence ?? []).filter((c) => c > 0).sort((a, b) => a - b);
  const cadFactor = nonzeroCad.length && nonzeroCad[Math.floor(nonzeroCad.length / 2)] < 120 ? 2 : 1;

  const idx: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = time[i];
    if (startSec !== undefined && t < startSec) continue;
    if (endSec !== undefined && t > endSec) continue;
    idx.push(i);
  }
  const at = (k: string, i: number): number | undefined => {
    const v = s[k]?.[i];
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
  };
  const vals = (k: string, ids: number[]) =>
    ids.map((i) => at(k, i)).filter((v): v is number => v !== undefined);
  const has = (k: string) => Array.isArray(s[k]) && s[k].some((v) => typeof v === "number" && v !== 0);

  const columns: string[] = ["t_s"];
  if (has("distance")) columns.push("dist_m");
  if (has("velocity_smooth")) columns.push("pace_per_km");
  if (has("heartrate")) columns.push("hr", ...(resolution === "second" ? [] : ["hr_max"]));
  if (has("cadence")) columns.push("cadence_spm");
  if (has("watts")) columns.push("watts");
  if (has("altitude")) columns.push("alt_m");
  if (has("stance_time")) columns.push("gct_ms");
  if (has("vertical_oscillation")) columns.push("vo_cm");
  if (has("step_length")) columns.push("step_m");

  const rowFor = (ids: number[], label: number | string) => {
    const row: (number | string | null)[] = [label];
    for (const c of columns.slice(1)) {
      switch (c) {
        case "dist_m":
          row.push(round(at("distance", ids[ids.length - 1]), 0));
          break;
        case "pace_per_km":
          row.push(paceFromSpeed(mean(vals("velocity_smooth", ids))));
          break;
        case "hr":
          row.push(round(mean(vals("heartrate", ids)), 0));
          break;
        case "hr_max":
          row.push(round(maxOf(vals("heartrate", ids)), 0));
          break;
        case "cadence_spm": {
          const m = mean(vals("cadence", ids).filter((v) => v > 0));
          row.push(m === null ? null : Math.round(m * cadFactor));
          break;
        }
        case "watts":
          row.push(round(mean(vals("watts", ids)), 0));
          break;
        case "alt_m":
          row.push(round(mean(vals("altitude", ids)), 1));
          break;
        case "gct_ms":
          row.push(round(mean(vals("stance_time", ids).filter((v) => v > 0)), 0));
          break;
        case "vo_cm": {
          const m = mean(vals("vertical_oscillation", ids).filter((v) => v > 0));
          row.push(m === null ? null : round(m > 30 ? m / 10 : m, 1)); // stored in mm
          break;
        }
        case "step_m": {
          const m = mean(vals("step_length", ids).filter((v) => v > 0));
          row.push(m === null ? null : round(m > 10 ? m / 1000 : m, 2)); // stored in mm
          break;
        }
      }
    }
    return row;
  };

  const rows: (number | string | null)[][] = [];
  if (resolution === "second") {
    for (const i of idx) rows.push(rowFor([i], time[i]));
  } else if (resolution === "km") {
    columns[0] = "km";
    columns.splice(1, 0, "split_time_s");
    const dist = s.distance ?? [];
    let bucket: number[] = [];
    let km = 1;
    let splitStart = idx.length ? time[idx[0]] : 0;
    for (const i of idx) {
      bucket.push(i);
      if ((dist[i] ?? 0) >= km * 1000) {
        const r = rowFor(bucket, km);
        const secs = time[i] - splitStart;
        r.splice(1, 0, Math.round(secs));
        const pi = columns.indexOf("pace_per_km");
        if (pi >= 0) r[pi] = paceFromSpeed(1000 / secs);
        rows.push(r);
        splitStart = time[i];
        bucket = [];
        km++;
      }
    }
    if (bucket.length > 1) {
      const last = bucket[bucket.length - 1];
      const startD = (km - 1) * 1000;
      const partial = round(((dist[last] ?? startD) - startD) / 1000, 2);
      const r = rowFor(bucket, `${km - 1 + (partial ?? 0)} (partial)`);
      const secs = time[last] - splitStart;
      r.splice(1, 0, Math.round(secs));
      const pi = columns.indexOf("pace_per_km");
      const meters = (dist[last] ?? startD) - startD;
      if (pi >= 0 && meters > 0) r[pi] = paceFromSpeed(meters / secs);
      rows.push(r);
    }
  } else {
    const size = resolution === "10s" ? 10 : resolution === "30s" ? 30 : 60;
    const buckets = new Map<number, number[]>();
    for (const i of idx) {
      const b = Math.floor(time[i] / size) * size;
      if (!buckets.has(b)) buckets.set(b, []);
      buckets.get(b)!.push(i);
    }
    for (const [b, ids] of [...buckets.entries()].sort((a, c) => a[0] - c[0])) rows.push(rowFor(ids, b));
  }

  return {
    duration_s: Math.round(time[n - 1] - time[0]),
    distance_m: round(s.distance?.[n - 1], 0),
    columns,
    notes:
      "t_s = seconds from start (bucket start for time buckets). pace from average speed. " +
      "cadence in steps/min. hr_max = highest value in the bucket.",
    rows,
  };
}

// ---------- minimal FIT reader for the watch's heart rate settings ----------
// Reads only the few messages needed and skips everything else, so it stays fast.

const BASE_SIZES: Record<number, number> = {
  0x00: 1, 0x01: 1, 0x02: 1, 0x83: 2, 0x84: 2, 0x85: 4, 0x86: 4, 0x07: 1,
  0x88: 4, 0x89: 8, 0x0a: 1, 0x8b: 2, 0x8c: 4, 0x0d: 1, 0x8e: 8, 0x8f: 8, 0x90: 8,
};
const INVALID: Record<number, number> = {
  0x00: 0xff, 0x01: 0x7f, 0x02: 0xff, 0x83: 0x7fff, 0x84: 0xffff, 0x85: 0x7fffffff,
  0x86: 0xffffffff, 0x0a: 0, 0x8b: 0, 0x8c: 0, 0x0d: 0xff,
};
const HR_CALC: Record<number, string> = {
  0: "custom",
  1: "percent_max_hr",
  2: "percent_hrr",
  3: "percent_lthr",
};
// global message number -> field numbers we want
const WANTED: Record<number, number[]> = {
  0: [1, 2, 4], // file_id: manufacturer, product, time_created
  3: [8, 9, 11], // user_profile: resting HR, default max running HR, default max HR
  7: [1, 2, 5], // zones_target: max HR, threshold HR, hr calc type
  8: [1, 254], // hr_zone: high bpm, message index
  216: [0, 6, 10, 11, 12, 13], // time_in_zone: reference msg, hr zone boundaries, calc type, max, resting, threshold
};

type FitField = { num: number; size: number; base: number };
type FitDef = { global: number; little: boolean; fields: FitField[]; devSize: number };

function readNumber(dv: DataView, off: number, base: number, little: boolean): number | null {
  let v: number;
  switch (base) {
    case 0x01: v = dv.getInt8(off); break;
    case 0x83: v = dv.getInt16(off, little); break;
    case 0x84: case 0x8b: v = dv.getUint16(off, little); break;
    case 0x85: v = dv.getInt32(off, little); break;
    case 0x86: case 0x8c: v = dv.getUint32(off, little); break;
    case 0x88: v = dv.getFloat32(off, little); break;
    case 0x89: v = dv.getFloat64(off, little); break;
    default: v = dv.getUint8(off);
  }
  return INVALID[base] !== undefined && v === INVALID[base] ? null : v;
}

function readField(dv: DataView, off: number, f: FitField, little: boolean): number | number[] | null {
  const unit = BASE_SIZES[f.base] ?? 1;
  const count = Math.max(1, Math.floor(f.size / unit));
  if (count === 1) return readNumber(dv, off, f.base, little);
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const v = readNumber(dv, off + i * unit, f.base, little);
    if (v !== null) out.push(v);
  }
  return out;
}

function readFitSettings(bytes: Uint8Array) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 14) return { error: "File too small to be a FIT file" };
  const headerSize = bytes[0];
  const sig = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  if (sig !== ".FIT") return { error: "Not a FIT file (the original file may be TCX/GPX, e.g. an imported Apple Watch run)" };
  const dataSize = dv.getUint32(4, true);
  const end = Math.min(bytes.length, headerSize + dataSize);

  const defs: Record<number, FitDef> = {};
  const found: Record<number, Record<number, number | number[] | null>[]> = {};
  let off = headerSize;
  try {
    while (off < end) {
      const h = bytes[off++];
      if (h & 0x80) {
        // compressed timestamp header: data message with local type in bits 5-6
        const def = defs[(h >> 5) & 0x03];
        if (!def) break;
        off += collect(def, off);
        continue;
      }
      const local = h & 0x0f;
      if (h & 0x40) {
        const little = bytes[off + 1] === 0;
        const global = dv.getUint16(off + 2, little);
        const n = bytes[off + 4];
        off += 5;
        const fields: FitField[] = [];
        for (let i = 0; i < n; i++, off += 3) fields.push({ num: bytes[off], size: bytes[off + 1], base: bytes[off + 2] });
        let devSize = 0;
        if (h & 0x20) {
          const nd = bytes[off++];
          for (let i = 0; i < nd; i++, off += 3) devSize += bytes[off + 1];
        }
        defs[local] = { global, little, fields, devSize };
      } else {
        const def = defs[local];
        if (!def) break;
        off += collect(def, off);
      }
    }
  } catch {
    // truncated file: return what was read so far
  }

  function collect(def: FitDef, start: number): number {
    let p = start;
    const want = WANTED[def.global];
    const rec: Record<number, number | number[] | null> = {};
    for (const f of def.fields) {
      if (want && want.includes(f.num)) rec[f.num] = readField(dv, p, f, def.little);
      p += f.size;
    }
    p += def.devSize;
    if (want) (found[def.global] ??= []).push(rec);
    return p - start;
  }

  const first = (g: number) => found[g]?.[0] ?? {};
  const fileId = first(0);
  const profile = first(3);
  const zt = first(7);
  const hrZones = (found[8] ?? [])
    .filter((z) => typeof z[1] === "number")
    .sort((a, b) => Number(a[254] ?? 0) - Number(b[254] ?? 0))
    .map((z) => z[1]);
  // time_in_zone for the whole session (reference message 18 = session), else the last one
  const tizList = found[216] ?? [];
  const tiz = tizList.find((t) => t[0] === 18) ?? tizList[tizList.length - 1] ?? {};
  const calc = (v: unknown) => (typeof v === "number" ? HR_CALC[v] ?? `type_${v}` : null);

  return {
    device: {
      manufacturer: fileId[1] ?? null,
      product: fileId[2] ?? null,
      recorded:
        typeof fileId[4] === "number" ? new Date((fileId[4] + 631065600) * 1000).toISOString() : null,
    },
    session_settings: {
      max_hr: tiz[11] ?? zt[1] ?? null,
      resting_hr: tiz[12] ?? profile[8] ?? null,
      threshold_hr: tiz[13] ?? zt[2] ?? null,
      hr_zone_method: calc(tiz[10] ?? zt[5]),
      hr_zone_upper_bounds: Array.isArray(tiz[6]) && tiz[6].length ? tiz[6] : hrZones.length ? hrZones : null,
    },
    zones_target: { max_hr: zt[1] ?? null, threshold_hr: zt[2] ?? null, hr_zone_method: calc(zt[5]) },
    user_profile: {
      resting_hr: profile[8] ?? null,
      default_max_running_hr: profile[9] ?? null,
      default_max_hr: profile[11] ?? null,
    },
    notes:
      "Values the watch stored in this activity's original file. session_settings come from the " +
      "session's time-in-zone record when present. Zone bounds list the top bpm of each zone.",
  };
}

function loginPage(state: string, error: string) {
  return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Intervals.icu MCP</title>
  <body style="font-family:system-ui;max-width:20rem;margin:4rem auto">
  <h2>Intervals.icu MCP</h2>
  <p style="color:#c00">${error}</p>
  <form method="post">
    <input type="hidden" name="state" value="${state}">
    <input type="password" name="password" placeholder="Password" autofocus
           style="width:100%;padding:.5rem;margin-bottom:.5rem">
    <button style="width:100%;padding:.5rem">Authorize</button>
  </form></body>`;
}

const defaultHandler = {
  async fetch(request: Request, env: any) {
    const url = new URL(request.url);
    if (url.pathname !== "/authorize") return new Response("Not found", { status: 404 });
    const html = { "content-type": "text/html;charset=utf-8" };

    if (request.method === "GET") {
      const info = await env.OAUTH_PROVIDER.parseAuthRequest(request);
      return new Response(loginPage(btoa(JSON.stringify(info)), ""), { headers: html });
    }

    const body = await request.formData();
    const state = String(body.get("state") ?? "");
    if (String(body.get("password")) !== env.MCP_PASSWORD) {
      return new Response(loginPage(state, "Wrong password"), { status: 401, headers: html });
    }

    const info = JSON.parse(atob(state));
    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      request: info,
      userId: "owner",
      metadata: {},
      scope: info.scope ?? [],
      props: {},
    });
    return Response.redirect(redirectTo, 302);
  },
};

export default new OAuthProvider({
  apiRoute: "/mcp",
  apiHandler: MyMCP.serve("/mcp") as any,
  defaultHandler: defaultHandler as any,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
});
