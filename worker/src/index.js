/**
 * DanishBom live-delay relay (Cloudflare Worker).
 *
 * The website asks which of the trains it cares about are late; this Worker asks Rejseplanen's API 2.0
 * departure boards (with the secret key, which never reaches browsers), caches each board briefly,
 * and answers with per-train delays.
 *
 *   GET /   redirects to the website
 *   GET /api/status
 *       {"live": bool, "mode": "live" | "demo" | "off"}
 *   GET /api/delays?stations=8600719,8600717&trains=2153,130061
 *       {"mode": "live", "trains": {"2153": {"d": 180, "c": false, "s": "8600719", "t": 1796..., "rt": true}}}
 *       d = delay in seconds at departure from station s, c = cancelled.
 *
 *   POST /api/hit?u=1
 *       Visitor counter: one page view; u=1 marks the browser's first visit of the (Danish) day.
 *       Only daily totals are stored (D1 table `daily`) — no cookies, IPs or user agents.
 *   GET /stats?key=<STATS_KEY>
 *       Private stats page for the site owner.
 *
 * Secrets / vars:  REJSEPLANEN_API_KEY, STATS_KEY (secrets) · DEMO = "1" for fake delays · ALLOWED_ORIGINS
 */

const API = "https://www.rejseplanen.dk/api/departureBoard";
const STATION_TTL = 45;        // seconds a station's departure board is reused
const MAX_STATIONS = 16;       // per request, protects the API quota
const ID_RE = /^[0-9A-Za-z]{1,12}$/;
const SITE_URL = "https://pietmat2.github.io/danishbom/";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (url.pathname === "/api/hit" && request.method === "POST") return countHit(request, url, env, ctx, cors);
    if (url.pathname === "/stats") return statsPage(url, env);
    // the bare address is not a page: send people to the website
    if (url.pathname === "/" && request.method === "GET") return Response.redirect(SITE_URL, 302);
    if (request.method !== "GET") return json({ error: "method not allowed" }, 405, cors);

    const mode = env.REJSEPLANEN_API_KEY ? "live" : env.DEMO === "1" ? "demo" : "off";

    if (url.pathname === "/api/status") return json({ live: mode !== "off", mode }, 200, cors);

    if (url.pathname === "/api/delays") {
      const list = (k) => (url.searchParams.get(k) || "").split(",").filter((x) => ID_RE.test(x));
      const stations = list("stations").slice(0, MAX_STATIONS);
      const wanted = new Set(list("trains").map(normTrain));
      let trains = {};
      if (mode === "demo") for (const t of wanted) trains[t] = demoDelay(t);
      if (mode === "live") {
        const boards = await Promise.all(stations.map((s) => stationBoard(s, env, ctx)));
        for (const b of boards) for (const [k, v] of Object.entries(b)) if (!wanted.size || wanted.has(k)) trains[k] = v;
      }
      return json({ mode, trains }, 200, cors);
    }

    return json({ error: "not found" }, 404, cors);
  },
};

// ------------------------------------------------------------------ Rejseplanen
async function stationBoard(station, env, ctx) {
  const cache = caches.default;
  const key = new Request(`https://danishbom-cache.internal/board/${station}`);
  const hit = await cache.match(key);
  if (hit) return hit.json();

  let parsed = {};
  try {
    const start = dkNow(-30 * 60);
    const q = new URLSearchParams({
      accessId: env.REJSEPLANEN_API_KEY, id: station, format: "json",
      date: start.date, time: start.time, duration: "150", maxJourneys: "-1",
    });
    const r = await fetch(`${API}?${q}`, { headers: { Accept: "application/json", "User-Agent": "danishbom-relay/1.0" } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    parsed = parseDepartures(await r.json(), station);
  } catch (e) {
    console.log(`board ${station}: ${e.message}`);
    return {}; // don't cache failures
  }
  ctx.waitUntil(cache.put(key, new Response(JSON.stringify(parsed), { headers: { "Cache-Control": `max-age=${STATION_TTL}` } })));
  return parsed;
}

/** HAFAS ReST departureBoard JSON -> {trainNo: {d, c, s, t, rt}}. Defensive about field names. */
export function parseDepartures(data, station) {
  const out = {};
  let deps = data.Departure || data.DepartureBoard?.Departure || [];
  if (!Array.isArray(deps)) deps = [deps];
  for (const d of deps) {
    let prod = d.ProductAtStop || d.Product || {};
    if (Array.isArray(prod)) prod = prod[0] || {};
    let num = prod.num || prod.displayNumber || d.trainNumber;
    if (!num) { const m = /(\d{2,})\s*$/.exec(d.name || ""); num = m ? m[1] : null; }
    if (!num || !d.time || !d.date) continue;
    const sched = Date.parse(`${d.date}T${d.time}Z`);
    const rt = d.rtTime ? Date.parse(`${d.rtDate || d.date}T${d.rtTime}Z`) : sched;
    const cancelled = String(d.cancelled ?? "").toLowerCase() === "true" || String(d.rtCnclMode ?? "").toUpperCase() === "FULL";
    out[normTrain(num)] = { d: Math.round((rt - sched) / 1000), c: cancelled, s: station, t: Math.floor(Date.now() / 1000), rt: !!d.rtTime };
  }
  return out;
}

function normTrain(n) {
  n = String(n ?? "").trim();
  return n.replace(/^0+/, "") || n;
}

/** Danish local date/time `offsetSec` from now, as {date: "YYYY-MM-DD", time: "HH:MM"}. */
function dkNow(offsetSec = 0) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Copenhagen", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(Date.now() + offsetSec * 1000)).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

/** Stable fake delay per train and 10-minute slot (DEMO mode only). */
function demoDelay(train) {
  const slot = Math.floor(Date.now() / 600000);
  let h = 2166136261;
  for (const ch of `${train}:${slot}`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  const r = h % 100;
  const d = r < 55 ? 0 : r < 85 ? 60 * (1 + ((h >>> 8) % 3)) : 60 * (4 + ((h >>> 12) % 9));
  return { d, c: r === 99, s: "", t: Math.floor(Date.now() / 1000), rt: true };
}

// ------------------------------------------------------------------ HTTP helpers
function corsHeaders(request, env) {
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const origin = request.headers.get("Origin") || "";
  const ok = allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  return {
    "Access-Control-Allow-Origin": ok ? origin : allowed[0] || "null",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Vary": "Origin",
  };
}

function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), {
    status, headers: { ...headers, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

// ------------------------------------------------------------------ visitor counter
function countHit(request, url, env, ctx, cors) {
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((x) => x.trim());
  // count only real page loads from the site (not localhost testing)
  if (env.STATS && allowed.includes(origin)) {
    const day = dkNow().date, unique = url.searchParams.get("u") === "1" ? 1 : 0;
    ctx.waitUntil(env.STATS.prepare(
      `INSERT INTO daily (day, views, uniques) VALUES (?1, 1, ?2)
       ON CONFLICT(day) DO UPDATE SET views = views + 1, uniques = uniques + ?2`).bind(day, unique).run());
  }
  return new Response(null, { status: 204, headers: cors });
}

function safeEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function statsPage(url, env) {
  const headers = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "Referrer-Policy": "no-referrer" };
  if (!safeEqual(url.searchParams.get("key") || "", env.STATS_KEY || "")) return new Response("Not found", { status: 404, headers });
  const { results } = await env.STATS.prepare("SELECT day, views, uniques FROM daily ORDER BY day DESC LIMIT 60").all();
  const total = await env.STATS.prepare("SELECT COALESCE(SUM(views),0) AS v, COALESCE(SUM(uniques),0) AS u, MIN(day) AS first FROM daily").first();
  const today = dkNow().date, t = results.find((r) => r.day === today) || { views: 0, uniques: 0 };
  const last7 = results.filter((r) => r.day > dkNow(-7 * 86400).date);
  const sum = (rows, k) => rows.reduce((a, r) => a + r[k], 0);
  const max = Math.max(1, ...results.slice(0, 30).map((r) => r.uniques));
  const bars = results.slice(0, 30).reverse().map((r) =>
    `<div class="bar" title="${r.day}: ${r.uniques} visitors, ${r.views} views"><i style="height:${Math.round((r.uniques / max) * 100)}%"></i></div>`).join("");
  const rows = results.slice(0, 14).map((r) => `<tr><td>${r.day}</td><td>${r.uniques}</td><td>${r.views}</td></tr>`).join("");
  const tile = (n, label) => `<div class="tile"><b>${n.toLocaleString("da-DK")}</b><span>${label}</span></div>`;
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>DanishBom · visitors</title>
<link href="https://fonts.googleapis.com/css2?family=Jost:wght@300;400;500&display=swap" rel="stylesheet">
<style>
body{margin:0;font-family:Jost,system-ui,sans-serif;color:#111;background:#fff;padding:32px 24px;max-width:760px;margin:auto}
h1{font-weight:500;font-size:28px;margin:0 0 4px}h1 b{font-weight:600}.muted{color:#5c5c5c;font-size:14px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:24px 0}
.tile{background:#f4f4f2;border-radius:20px;padding:18px}.tile b{display:block;font-size:40px;font-weight:300;letter-spacing:-1px}.tile span{font-size:13px;color:#5c5c5c;text-transform:uppercase;letter-spacing:.12em}
.chart{display:flex;align-items:flex-end;gap:3px;height:140px;background:#f4f4f2;border-radius:16px;padding:12px}
.bar{flex:1;height:100%;display:flex;align-items:flex-end}.bar i{display:block;width:100%;background:#0E8A4F;border-radius:3px 3px 0 0;min-height:2px}
table{width:100%;border-collapse:collapse;margin-top:20px;font-variant-numeric:tabular-nums}td,th{padding:8px 4px;border-top:1px solid #e6e6e3;text-align:left}th{font-weight:500;color:#5c5c5c;font-size:13px}
</style></head><body>
<h1>danish<b>bom</b> · visitors</h1>
<div class="muted">Unique visitors = browsers on their first visit of the day (Danish time). Counted since ${total.first || today}. No cookies or IPs stored.</div>
<div class="tiles">${tile(t.uniques, "visitors today")}${tile(sum(last7, "uniques"), "visitors, 7 days")}${tile(total.u, "visitors, all time")}${tile(total.v, "page views, all time")}</div>
<h2 class="muted">Visitors per day, last 30 days</h2>
<div class="chart">${bars || '<span class="muted">No visits yet.</span>'}</div>
<table><tr><th>Day</th><th>Visitors</th><th>Page views</th></tr>${rows}</table>
</body></html>`, { headers });
}
