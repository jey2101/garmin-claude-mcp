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

function round(v: unknown, digits: number): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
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
