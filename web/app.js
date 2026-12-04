/* DanishBom — live level-crossing closure estimates for Denmark.
 *
 * Data (built by scripts/build_data.py):
 *   data/crossings.json        crossing metadata
 *   data/days/index.json       list of available service days
 *   data/days/YYYY-MM-DD.json  {trains: [[route, agency, headsign, trainNo]], passes: {crossingId: [[epochSec, trainIdx, speedKmh, secSincePrevStop]]}}
 */
"use strict";

const KIND = {
  full:        { da: "Helbom",           en: "Full barriers — both lanes blocked" },
  half:        { da: "Halvbom",          en: "Half barriers — right lane blocked" },
  signal:      { da: "Advarselssignal",  en: "Warning lights and bells, no barriers" },
  unprotected: { da: "Usikret overkørsel", en: "Unprotected — no lights or barriers" },
  unknown:     { da: "Ukendt type",      en: "Type not recorded in OpenStreetMap" },
};
const STATUS_COLOR = { closed: "#D7192A", soon: "#F2A900", open: "#0E8A4F", quiet: "#9A9A96" };
// Live-delay relay: the Cloudflare Worker named in <meta name="danishbom-api"> when hosted online;
// on localhost the delays come from server.py on the same origin.
const API_BASE = /^(localhost|127\.0\.0\.1)$/.test(location.hostname) ? "" :
  (document.querySelector('meta[name="danishbom-api"]')?.content || "");
const SOON_S = 180, QUIET_S = 3600, MERGE_GAP_S = 20, TRAIN_LEN_M = 120;

const state = {
  crossings: [], byId: new Map(), passes: new Map(), trains: {}, markers: new Map(),
  windowsCache: new Map(), selected: null, lead: 50, station: 30, near: null,
  live: { mode: "off", trains: {}, ver: 0, at: 0, ok: true },
  favs: new Set(JSON.parse(localStorage.getItem("danishbom.favs") || "[]")),
};

const $ = (s) => document.querySelector(s);
const now = () => Date.now() / 1000;
const fmtClock = new Intl.DateTimeFormat("da-DK", { timeZone: "Europe/Copenhagen", hour: "2-digit", minute: "2-digit" });
const fmtClockS = new Intl.DateTimeFormat("da-DK", { timeZone: "Europe/Copenhagen", hour: "2-digit", minute: "2-digit", second: "2-digit" });
const fmtDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Copenhagen" }); // YYYY-MM-DD
const clock = (t, s) => (s ? fmtClockS : fmtClock).format(new Date(t * 1000)).replace(/\./g, ":");

function dur(sec) {
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return `${sec} s`;
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  if (h) return `${h} h ${m} min`;
  return `${m}:${String(s).padStart(2, "0")}`;
}
function durShort(sec) {
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return `${sec} s`;
  const mins = Math.round(sec / 60);
  if (mins < 60) return `${mins} min`;
  return `${Math.floor(mins / 60)} h ${mins % 60} min`;
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// ------------------------------------------------------------------ data
async function loadJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return r.json();
}

function dkDate(offsetDays) {
  return fmtDate.format(new Date(Date.now() + offsetDays * 86400000));
}

async function loadData() {
  const [meta, days] = await Promise.all([loadJSON("data/crossings.json"), loadJSON("data/days/index.json")]);
  state.crossings = meta.crossings;
  for (const c of state.crossings) state.byId.set(String(c.id), c);
  const wanted = [-1, 0, 1].map(dkDate).filter((d) => days.includes(d));
  if (!wanted.length) throw new Error("No timetable for today — re-run scripts/build_data.py");
  const files = await Promise.all(wanted.map((d) => loadJSON(`data/days/${d}.json`)));
  for (const f of files) {
    state.trains[f.date] = f.trains;
    for (const [cid, arr] of Object.entries(f.passes)) {
      let list = state.passes.get(cid);
      if (!list) state.passes.set(cid, (list = []));
      for (const [t, ti, speed, since, si] of arr) list.push({ t, train: f.trains[ti], speed, since, station: f.stations[si] });
    }
  }
  for (const list of state.passes.values()) list.sort((a, b) => a.t - b.t);
  const last = days[days.length - 1];
  $("#data-info").textContent = `Timetable loaded for ${wanted.join(", ")} (data available until ${last}). Crossings updated ${meta.generated.slice(0, 10)}.`;
}

// ------------------------------------------------------------------ closure model
/** Estimated closure windows [{start, end, passes:[...]}] for a crossing, merged when trains follow closely. */
function windows(cid) {
  const key = `${cid}|${state.lead}|${state.station}|${state.live.ver}`;
  let w = state.windowsCache.get(key);
  if (w) return w;
  w = [];
  const passes = (state.passes.get(String(cid)) || []).filter((p) => !liveOf(p)?.c)
    .map((p) => ({ p, t: eff(p) })).sort((a, b) => a.t - b.t);
  for (const { p, t } of passes) {
    let start = t - state.lead;
    // A crossing reached soon after leaving a station is usually activated while the train is still at the platform.
    if (p.since < state.lead + 40) start = Math.min(start, t - p.since - state.station);
    const v = Math.max(p.speed, 15) / 3.6;
    const end = t + 6 + TRAIN_LEN_M / v;
    const last = w[w.length - 1];
    if (last && start <= last.end + MERGE_GAP_S) {
      last.end = Math.max(last.end, end);
      last.passes.push(p);
    } else w.push({ start, end, passes: [p] });
  }
  state.windowsCache.set(key, w);
  return w;
}

// ------------------------------------------------------------------ live delays
/** Live info {d: delaySec, c: cancelled} for a pass, if the server has seen this train recently. */
function liveOf(p) {
  if (Math.abs(p.t - now()) > 4 * 3600) return null; // train numbers repeat on other days
  return state.live.trains[p.train[3]] || null;
}
/** Expected pass time: timetable + live delay. */
const eff = (p) => p.t + (liveOf(p)?.d || 0);

/** Passes we want live data for: selected crossing and favourites, next 2 hours (plus late ones). */
function liveTargets() {
  const ids = new Set(state.favs);
  if (state.selected) ids.add(String(state.selected.id));
  const t = now(), stations = new Set(), trains = new Set();
  for (const id of ids) {
    for (const p of state.passes.get(id) || []) {
      if (p.t < t - 1800 || p.t > t + 7200) continue;
      stations.add(p.station); trains.add(p.train[3]);
    }
  }
  return { stations: [...stations].slice(0, 16), trains: [...trains] };
}

async function pollLive() {
  if (state.live.mode === "off") return;
  const { stations, trains } = liveTargets();
  if (!trains.length) return;
  try {
    const r = await fetch(`${API_BASE}api/delays?stations=${stations.join(",")}&trains=${trains.join(",")}`);
    const j = await r.json();
    Object.assign(state.live.trains, j.trains);
    state.live.at = now(); state.live.ok = true;
  } catch (e) {
    state.live.ok = false;
  }
  state.live.ver++;
  tick(true);
}

async function initLive() {
  try {
    const r = await fetch(`${API_BASE}api/status`);
    if (r.ok) state.live.mode = (await r.json()).mode;
  } catch (e) { /* static hosting: no server, timetable only */ }
  const el = $("#live-info");
  el.className = "live-pill " + state.live.mode;
  el.textContent = { live: "● Live", demo: "● Demo delays", off: "Timetable" }[state.live.mode];
  el.title = { live: "Delays from Rejseplanen for your selected and starred crossings",
    demo: "Server started with --demo: delays are made up for testing", off: "Start server.py with a Rejseplanen API key to get live delays" }[state.live.mode];
  if (state.live.mode !== "off") { pollLive(); setInterval(pollLive, 30000); }
}

function delayHtml(p) {
  const l = liveOf(p);
  if (!l) return "";
  if (l.c) return ` <span class="dl bad">cancelled</span>`;
  if (Math.abs(l.d) < 60) return ` <span class="dl ok">on time</span>`;
  return ` <span class="dl ${l.d > 0 ? "bad" : "ok"}">${l.d > 0 ? "+" : "−"}${Math.round(Math.abs(l.d) / 60)} min</span>`;
}

/** {status, until, window, next} for crossing at time t */
function statusOf(cid, t = now()) {
  const w = windows(cid);
  // binary search first window with end > t
  let lo = 0, hi = w.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (w[mid].end > t) hi = mid; else lo = mid + 1; }
  const cur = w[lo];
  if (!cur) return { status: "quiet", next: null };
  if (cur.start <= t) return { status: "closed", window: cur, until: cur.end, next: w[lo + 1] || null };
  const dt = cur.start - t;
  return { status: dt <= SOON_S ? "soon" : dt >= QUIET_S ? "quiet" : "open", window: cur, until: cur.start, next: cur };
}

// ------------------------------------------------------------------ map
let map, renderer;
function initMap() {
  map = L.map("map", { zoomControl: true, preferCanvas: true }).setView([56.0, 10.6], 7);
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);
  L.tileLayer("https://{s}.tiles.openrailwaymap.org/standard/{z}/{x}/{y}.png", {
    maxZoom: 19, opacity: 0.55, attribution: '<a href="https://www.openrailwaymap.org/">OpenRailwayMap</a>',
  }).addTo(map);
  renderer = L.canvas({ padding: 0.3 });
  for (const c of state.crossings) {
    const m = L.circleMarker([c.lat, c.lon], { renderer, radius: 6, weight: 2, color: "#fff", fillOpacity: 1, fillColor: STATUS_COLOR.quiet, bubblingMouseEvents: false });
    m.bindTooltip("", { className: "ct", direction: "top", offset: [0, -6] });
    m.on("click", () => select(c.id, false));
    m.on("tooltipopen", () => m.setTooltipContent(tooltipHtml(c)));
    m.addTo(map);
    state.markers.set(String(c.id), m);
  }
  map.on("zoomend", resizeMarkers);
  map.on("moveend", () => { if (!state.near) renderList(); });
  resizeMarkers();
}

function resizeMarkers() {
  const z = map.getZoom();
  const r = z >= 14 ? 9 : z >= 12 ? 7 : z >= 9 ? 5 : 4;
  for (const m of state.markers.values()) m.setRadius(r);
}

function tooltipHtml(c) {
  const s = statusOf(c.id);
  return `<b>${esc(title(c))}</b><br>${statusLine(s)}`;
}

function statusLine(s, t = now()) {
  const dot = `<i style="background:${STATUS_COLOR[s.status]}"></i>`;
  if (s.status === "closed") return `${dot}Closed · opens in ~${durShort(s.until - t)}`;
  if (!s.next) return `${dot}No more trains in the loaded timetable`;
  return `${dot}Open · closes in ${durShort(s.until - t)} (${clock(s.until)})`;
}

function title(c) {
  if (c.name) return c.name;
  const [a, b] = c.between.map((s) => s.replace(/ St\.$/, "").replace(/ \(.*\)$/, ""));
  return a === b ? `Near ${a}` : `${a} – ${b}`;
}

function refreshMarkers() {
  const t = now();
  for (const [cid, m] of state.markers) {
    const s = statusOf(cid, t).status;
    if (m._st !== s) { m._st = s; m.setStyle({ fillColor: STATUS_COLOR[s], fillOpacity: 1 }); }
    const sel = state.selected && String(state.selected.id) === cid;
    if (m._sel !== sel) { m._sel = sel; m.setStyle({ color: sel ? "#111111" : "#ffffff", weight: sel ? 4 : 2 }); if (sel) m.bringToFront(); }
  }
}

// ------------------------------------------------------------------ panel
function select(id, fly = true) {
  const c = state.byId.get(String(id));
  if (!c) return;
  state.selected = c;
  window.showTab?.("cross");
  history.replaceState(null, "", `#c=${c.id}`);
  setTimeout(pollLive, 0);
  if (fly) map.flyTo([c.lat, c.lon], Math.max(map.getZoom(), 15), { duration: 0.8 });
  renderDetail();
  refreshMarkers();
  $("#detail").scrollIntoView({ block: "nearest" });
}

// The card is rebuilt only when something structural changes (crossing, state, closure window, live data),
// and the countdown is updated in place every second, so the lamp and barrier animations run uninterrupted.
const DIAL_R = 124, DIAL_C = 2 * Math.PI * DIAL_R, DIAL_FULL_OPEN = 600;
const DIAL_TICKS = Array.from({ length: 12 }, (_, i) => {
  const a = (i / 12) * Math.PI * 2, big = i % 3 === 0, r1 = big ? 98 : 104, r2 = 112;
  const f = (n) => n.toFixed(1);
  return `<line x1="${f(150 + Math.sin(a) * r1)}" y1="${f(150 - Math.cos(a) * r1)}" x2="${f(150 + Math.sin(a) * r2)}" y2="${f(150 - Math.cos(a) * r2)}" stroke="#111" stroke-width="${big ? 5 : 3}"/>`;
}).join("");

function dialClock(sec) {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}<small style="font-size:.4em;letter-spacing:0"> h</small>` : `${m}:${String(s).padStart(2, "0")}`;
}

function dialFraction(s, t) {
  if (!s.window) return 1;
  if (s.status === "closed") return Math.max(0, (s.until - t) / Math.max(1, s.window.end - s.window.start));
  return Math.min(1, Math.max(0, (s.until - t) / DIAL_FULL_OPEN));
}

function renderDetail() {
  const c = state.selected, el = $("#detail");
  if (!c) { el.hidden = true; state.detailSig = null; return; }
  el.hidden = false;
  const t = now(), s = statusOf(c.id, t);
  const sig = [c.id, s.status, s.window?.start, s.window?.end, state.live.ver, state.favs.has(String(c.id)), state.live.ok].join("|");
  if (sig !== state.detailSig) { buildDetail(c, s, t); state.detailSig = sig; }
  updateDetail(c, s, t);
}

function buildDetail(c, s, t) {
  const el = $("#detail"), k = KIND[c.kind] || KIND.unknown, fav = state.favs.has(String(c.id));
  const closed = s.status === "closed";
  const liveTag = s.window && s.window.passes.some((p) => liveOf(p)) ? `<span class="live-tag">LIVE</span>` : "";
  let word, line;
  if (closed) {
    word = "Closed";
    line = s.window.passes.map((p) => `${p.train[0]} → ${p.train[2] || "?"}` + (liveOf(p)?.d >= 60 ? ` (+${Math.round(liveOf(p).d / 60)} min)` : "")).join(", ") + " passing";
  } else if (!s.next) { word = "Open"; line = "No more trains in the loaded timetable"; }
  else { word = s.status === "soon" ? "Closing" : "Open"; line = "Barrier up · safe to cross"; }
  const color = STATUS_COLOR[s.status];
  const armFrom = state.armDeg ?? (closed ? 0 : -78), armTo = closed ? 0 : -78;
  state.armDeg = armTo;
  const ref = c.ref && !c.name.includes(c.ref) ? `Overkørsel ${esc(c.ref)} · ` : "";

  el.innerHTML = `
    <div class="detail-head">
      <div>
        <div class="eyebrow">${ref}${esc(k.da)}</div>
        <h3>${esc(title(c))}</h3>
        <div class="sub">Between ${esc(c.between.join(" and "))} · ${esc(c.routes.join(", "))}</div>
      </div>
      <div class="icon-btns">
        <button class="fav ${fav ? "on" : ""}" type="button" aria-pressed="${fav}" aria-label="${fav ? "Remove from" : "Add to"} my crossings">${fav ? "★" : "☆"}</button>
        <button class="close" type="button" aria-label="Close">✕</button>
      </div>
    </div>
    <div class="dial">
      <svg width="100%" height="100%" viewBox="0 0 300 300" aria-hidden="true">
        <circle cx="150" cy="150" r="146" fill="#F4F4F2"/>
        <circle cx="150" cy="150" r="${DIAL_R}" fill="none" stroke="#E6E6E3" stroke-width="10"/>
        <circle class="arc" cx="150" cy="150" r="${DIAL_R}" fill="none" stroke="${color}" stroke-width="10" stroke-linecap="round"
          stroke-dasharray="${DIAL_C.toFixed(1)}" stroke-dashoffset="${(DIAL_C * (1 - dialFraction(s, t))).toFixed(1)}" transform="rotate(-90 150 150)"/>
        ${DIAL_TICKS}
      </svg>
      <div class="face">
        <div class="lbl">${closed ? "opens in" : s.next ? "closes in" : "&nbsp;"}${liveTag}</div>
        <div class="num" data-dial-num>—</div>
        <div class="at">${s.next ? (closed ? "≈ " : "at ") + clock(s.until, true) : ""}</div>
      </div>
    </div>
    <div class="signal ${s.status}">
      <div class="lamp ${s.status}"></div>
      <svg class="arm-svg" width="92" height="40" viewBox="0 0 92 40" aria-hidden="true">
        <rect x="8" y="14" width="12" height="26" rx="2" fill="#111"/>
        <g class="arm" style="transform:rotate(${armFrom}deg)">
          <rect x="14" y="16" width="76" height="8" rx="4" fill="#fff" stroke="#111" stroke-width="1.5"/>
          <rect x="28" y="16" width="10" height="8" fill="#D7192A"/><rect x="48" y="16" width="10" height="8" fill="#D7192A"/><rect x="68" y="16" width="10" height="8" fill="#D7192A"/>
        </g>
        <circle cx="14" cy="20" r="4" fill="#111"/>
      </svg>
      <div class="txt"><b>${word}</b><span>${esc(line)}</span></div>
    </div>
    <span class="kind">${esc(k.en)}</span>
    <h2 class="timeline-h">Next 60 minutes</h2>
    <div class="timeline" data-timeline></div>
    <div class="ticks" data-ticks></div>
    <table class="trains" data-trains></table>
    <p class="muted"><a href="https://www.openstreetmap.org/node/${c.id}" target="_blank" rel="noopener">Crossing on OpenStreetMap</a> ·
      <span data-live-note></span></p>`;
  el.querySelector(".close").onclick = () => { state.selected = null; state.armDeg = null; history.replaceState(null, "", "#"); renderDetail(); refreshMarkers(); };
  el.querySelector(".fav").onclick = () => toggleFav(c.id);
  if (armFrom !== armTo) requestAnimationFrame(() => requestAnimationFrame(() => {
    const arm = el.querySelector(".arm"); if (arm) arm.style.transform = `rotate(${armTo}deg)`;
  }));
}

function updateDetail(c, s, t) {
  const el = $("#detail");
  el.querySelector("[data-dial-num]").innerHTML = s.next || s.status === "closed" ? dialClock(s.until - t) : "—";
  el.querySelector(".arc").setAttribute("stroke-dashoffset", (DIAL_C * (1 - dialFraction(s, t))).toFixed(1));

  // timeline: next 60 minutes
  const span = 3600, w = windows(c.id).filter((x) => x.end > t && x.start < t + span);
  el.querySelector("[data-timeline]").innerHTML = w.map((x) => {
    const l = Math.max(0, (x.start - t) / span) * 100, r = Math.min(1, (x.end - t) / span) * 100;
    return `<div class="blk" style="left:${l}%;width:${r - l}%" title="${clock(x.start, true)}–${clock(x.end, true)}"></div>`;
  }).join("") + `<div class="now"></div>`;
  el.querySelector("[data-ticks]").innerHTML = [0, 10, 20, 30, 40, 50].map((m) => `<span style="left:${(m / 60) * 100}%">${m ? "+" + m : clock(t)}</span>`).join("");

  // upcoming trains
  const upcoming = (state.passes.get(String(c.id)) || []).map((p) => ({ p, e: eff(p), l: liveOf(p) }))
    .filter((x) => x.e > t - 60).sort((a, b) => a.e - b.e).slice(0, 8);
  el.querySelector("[data-trains]").innerHTML = upcoming.map(({ p, e, l }) => {
    const [route, agency, head, no] = p.train;
    const op = agency && !agency.startsWith("DSB") ? ` · ${esc(agency)}` : "";
    const when = l?.c ? "—" : e < t ? "passing" : durShort(e - t);
    const late = l && !l.c && Math.abs(l.d) >= 60;
    const time = late ? `${clock(e)}<br><s class="muted">${clock(p.t)}</s>` : clock(p.t);
    return `<tr class="${l?.c ? "cancelled" : ""}"><td class="t">${time}</td><td><span class="badge">${esc(route)}</span>${esc(head || "?")}${delayHtml(p)}
            <br><small class="muted">train ${esc(no)} · ~${p.speed} km/h${op}</small></td><td class="in">${when}</td></tr>`;
  }).join("") || `<tr><td colspan="3" class="muted">No passenger trains scheduled.</td></tr>`;

  el.querySelector("[data-live-note]").textContent = state.live.mode === "off" ? "times are timetable estimates; trains may be late." :
    state.live.ok ? `delays updated ${state.live.at ? durShort(t - state.live.at) + " ago" : "…"}` : "live delays unavailable right now — showing timetable";
}

function toggleFav(id) {
  id = String(id);
  state.favs.has(id) ? state.favs.delete(id) : state.favs.add(id);
  localStorage.setItem("danishbom.favs", JSON.stringify([...state.favs]));
  renderDetail(); renderFavs(); pollLive();
}

function listItem(c, t, extra = "") {
  const s = statusOf(c.id, t);
  let when;
  if (s.status === "closed") when = `opens in<br><b class="red">${durShort(s.until - t)}</b>`;
  else if (!s.next) when = "no trains";
  else when = `closes in<br><b>${durShort(s.until - t)}</b>`;
  return `<li data-id="${c.id}" tabindex="0"><i class="dot ${s.status}"></i>
    <div class="where"><b>${esc(title(c))}</b><small>${esc(KIND[c.kind]?.da || "")}${extra}</small></div>
    <div class="when">${when}</div></li>`;
}

function bindList(ul) {
  ul.onclick = (e) => { const li = e.target.closest("li[data-id]"); if (li) select(li.dataset.id); };
  ul.onkeydown = (e) => { const li = e.target.closest("li[data-id]"); if (li && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); select(li.dataset.id); } };
}

function renderFavs() {
  const t = now(), ids = [...state.favs].filter((id) => state.byId.has(id));
  $("#favorites-section").hidden = !ids.length;
  $("#favorites").innerHTML = ids.map((id) => listItem(state.byId.get(id), t)).join("");
}

function distM(a, b) {
  const k = Math.PI / 180, x = (b.lon - a.lon) * k * Math.cos(((a.lat + b.lat) / 2) * k), y = (b.lat - a.lat) * k;
  return Math.sqrt(x * x + y * y) * 6371000;
}

function renderList() {
  const t = now(), q = $("#search").value.trim().toLowerCase();
  let items, titleText;
  if (q) {
    items = state.crossings.filter((c) =>
      (c.name + " " + c.ref + " " + c.between.join(" ") + " " + c.routes.join(" ")).toLowerCase().includes(q)).slice(0, 40);
    titleText = `Search results (${items.length})`;
  } else if (state.near) {
    items = state.crossings.map((c) => [c, distM(state.near, c)]).sort((a, b) => a[1] - b[1]).slice(0, 15);
    $("#list-title").textContent = "Nearest to you";
    $("#list").innerHTML = items.map(([c, d]) => listItem(c, t, ` · ${d < 1000 ? Math.round(d) + " m" : (d / 1000).toFixed(1) + " km"}`)).join("");
    return;
  } else {
    const b = map.getBounds();
    items = state.crossings.filter((c) => b.contains([c.lat, c.lon]));
    titleText = `Crossings in view (${items.length})`;
    if (items.length > 300) {
      $("#list-title").textContent = titleText;
      $("#list").innerHTML = `<li class="muted" style="cursor:default">Zoom in, search, or press “Near me” to see live countdowns.</li>`;
      return;
    }
    const order = { closed: 0, soon: 1, open: 2, quiet: 3 };
    items = items.map((c) => [c, statusOf(c.id, t)])
      .sort((a, b) => order[a[1].status] - order[b[1].status] || (a[1].until || 1e12) - (b[1].until || 1e12))
      .slice(0, 30).map((x) => x[0]);
  }
  $("#list-title").textContent = titleText;
  $("#list").innerHTML = items.map((c) => listItem(c, t)).join("") || `<li class="muted" style="cursor:default">Nothing found.</li>`;
}

function locate() {
  if (!navigator.geolocation) return alert("Location is not available in this browser.");
  $("#locate span").textContent = "Locating…";
  navigator.geolocation.getCurrentPosition((pos) => {
    state.near = { lat: pos.coords.latitude, lon: pos.coords.longitude };
    $("#locate span").textContent = "Near me";
    map.flyTo([state.near.lat, state.near.lon], 13);
    L.circleMarker([state.near.lat, state.near.lon], { radius: 8, color: "#ffffff", weight: 3, fillColor: "#111111", fillOpacity: 1 }).addTo(map);
    renderList();
  }, (err) => { $("#locate span").textContent = "Near me"; alert("Could not get your location: " + err.message); },
  { enableHighAccuracy: true, timeout: 10000 });
}

function bindSettings() {
  for (const [id, key] of [["lead", "lead"], ["station", "station"]]) {
    const input = $("#" + id), out = $(`#${id}-out`);
    const saved = localStorage.getItem("danishbom." + key);
    if (saved) input.value = saved;
    const apply = () => { state[key] = +input.value; out.textContent = `${input.value} s`; state.windowsCache.clear(); localStorage.setItem("danishbom." + key, input.value); tick(true); };
    input.oninput = apply;
    state[key] = +input.value; out.textContent = `${input.value} s`;
  }
}

// ------------------------------------------------------------------ loop
let tickN = 0;
function blinkMarkers() {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const on = tickN % 2 === 0;
  for (const m of state.markers.values()) if (m._st === "closed") m.setStyle({ fillOpacity: on ? 1 : 0.2 });
}
function tick(full = false) {
  renderDetail();
  blinkMarkers();
  if (full || tickN % 2 === 0) { refreshMarkers(); renderFavs(); renderList(); }
  window.routeTick?.(full);
  tickN++;
}

/** Anonymous visitor count: one ping per page load; the first visit of the day is flagged as unique.
 *  Only a date is kept in this browser (localStorage) — no cookies, nothing personal is sent. */
function countVisit() {
  if (!API_BASE) return;
  const today = dkDate(0), first = localStorage.getItem("danishbom.lastVisit") !== today;
  localStorage.setItem("danishbom.lastVisit", today);
  fetch(`${API_BASE}api/hit${first ? "?u=1" : ""}`, { method: "POST", mode: "no-cors", keepalive: true }).catch(() => {});
}

async function main() {
  countVisit();
  bindSettings();
  try {
    await loadData();
  } catch (e) {
    $("#loading-text").textContent = "Could not load data: " + e.message;
    throw e;
  }
  initMap();
  window.initRoute?.();
  $("#loading").hidden = true;
  bindList($("#list")); bindList($("#favorites"));
  $("#search").addEventListener("input", () => { state.near = null; renderList(); });
  $("#locate").onclick = locate;
  const fromHash = () => {
    const m = location.hash.match(/c=(\d+)/);
    if (m && state.byId.has(m[1]) && String(state.selected?.id) !== m[1]) select(m[1]);
  };
  fromHash();
  window.addEventListener("hashchange", fromHash);
  tick(true);
  setInterval(tick, 1000);
  initLive();
  // reload at Danish midnight + a bit so the next day's timetable is fetched
  const today = dkDate(0);
  setInterval(() => { if (dkDate(0) !== today) location.reload(); }, 60000);
}

main();
