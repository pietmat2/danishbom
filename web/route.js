/* DanishBom — route check.
 *
 * Pick a start and a destination; we route it (OSRM, routing.openstreetmap.de), find every level crossing
 * the route drives over, estimate when you reach each one, and simulate the trip against the predicted
 * closure windows: how long you'd wait if you left now, and when to leave for a clear run.
 *
 * Uses globals from app.js: state, map, windows, statusOf, title, clock, durShort, dur, esc, select, STATUS_COLOR.
 */
"use strict";

const ROUTERS = {
  car: "https://routing.openstreetmap.de/routed-car/route/v1/driving/",
  bike: "https://routing.openstreetmap.de/routed-bike/route/v1/driving/",
};
const GEOCODER = "https://photon.komoot.io/api/";
const REVERSE = "https://photon.komoot.io/reverse";
const DK_BBOX = "7.8,54.5,15.3,57.8";
const ROUTE_SNAP_M = 12;        // OSRM geometry runs through the crossing node itself
const RISKY_S = 30;              // arriving this close before a closure is a coin toss
const MIN_WAIT_S = 10;           // shorter predicted waits are within the estimate's error: shown as "tight"
const PLAN_SPAN_S = 30 * 60, PLAN_STEP_S = 30;

const RT = {
  from: null, to: null, mode: "car", route: null, hits: [], layer: null, busy: false, error: "",
  trips: JSON.parse(localStorage.getItem("danishbom.trips") || "[]"),
};

// ------------------------------------------------------------------ geometry
const KX_M = 111195 * Math.cos(56 * Math.PI / 180); // metres per degree longitude in Denmark
function toXY(lat, lon) { return [lon * KX_M, lat * 111195]; }

/** Crossings within ROUTE_SNAP_M of the route, with seconds from departure to reach each. */
function crossingsOnRoute(coords, segDur) {
  const pts = coords.map(([lon, lat]) => toXY(lat, lon));
  const cum = [0];
  for (let i = 0; i < segDur.length; i++) cum.push(cum[i] + segDur[i]);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of pts) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  const hits = [];
  for (const c of state.crossings) {
    const [px, py] = toXY(c.lat, c.lon);
    if (px < minX - 50 || px > maxX + 50 || py < minY - 50 || py > maxY + 50) continue;
    let best = null;
    for (let i = 0; i < pts.length - 1; i++) {
      const [ax, ay] = pts[i], [bx, by] = pts[i + 1];
      if (px < Math.min(ax, bx) - ROUTE_SNAP_M || px > Math.max(ax, bx) + ROUTE_SNAP_M ||
          py < Math.min(ay, by) - ROUTE_SNAP_M || py > Math.max(ay, by) + ROUTE_SNAP_M) continue;
      const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
      const f = L2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L2)) : 0;
      const d = Math.hypot(ax + f * dx - px, ay + f * dy - py);
      if (d <= ROUTE_SNAP_M && (!best || d < best.d)) best = { d, off: cum[i] + f * (segDur[i] || 0) };
    }
    if (best) hits.push({ c, off: best.off });
  }
  hits.sort((a, b) => a.off - b.off);
  // Double-track crossings are often two OSM nodes a few metres apart: one road crossing, keep the first.
  const out = [];
  for (const h of hits) {
    const prev = out[out.length - 1];
    if (prev) {
      const [ax, ay] = toXY(prev.c.lat, prev.c.lon), [bx, by] = toXY(h.c.lat, h.c.lon);
      if (Math.hypot(ax - bx, ay - by) < 60) { prev.twins.push(h.c); continue; }
    }
    out.push({ ...h, twins: [] });
  }
  return out;
}

// ------------------------------------------------------------------ simulation
/** Drive the route leaving at `depart`; wait at any closed barrier. */
function simulate(depart) {
  let cur = depart, prev = 0, wait = 0, risky = false;
  const items = [];
  for (const h of RT.hits) {
    cur += h.off - prev; prev = h.off;
    const s = statusOf(h.c.id, cur);
    let w = 0, r = false;
    if (s.status === "closed" && s.until - cur >= MIN_WAIT_S) w = s.until - cur;
    else if (s.status === "closed" || (s.next && s.until - cur < RISKY_S)) r = true; // a few seconds either way is within the estimate's error
    items.push({ h, arrive: cur, wait: w, risky: r, status: s.status === "closed" ? "closed" : r ? "soon" : "open" });
    cur += w; wait += w; risky = risky || r;
  }
  return { depart, wait, risky, items, arrive: cur + (RT.route.duration - prev) };
}

function plan(t) {
  const options = [];
  for (let k = 0; k <= PLAN_SPAN_S; k += PLAN_STEP_S) options.push(simulate(t + k));
  const nowRun = options[0];
  const clear = (o) => o.wait < 1 && !o.risky;
  // how long the "leave now" clear run lasts
  let clearUntil = null;
  if (clear(nowRun)) { clearUntil = t; for (const o of options) { if (!clear(o)) break; clearUntil = o.depart; } }
  const nextClear = clear(nowRun) ? nowRun : options.find(clear) || null;
  return { options, nowRun, clearUntil, nextClear };
}

// ------------------------------------------------------------------ routing + geocoding
async function computeRoute() {
  if (!RT.from || !RT.to) { RT.route = null; RT.hits = []; drawRoute(); renderRoute(true); return; }
  RT.busy = true; RT.error = ""; renderRoute(true);
  localStorage.setItem("danishbom.lastTrip", JSON.stringify({ from: RT.from, to: RT.to, mode: RT.mode }));
  try {
    const url = `${ROUTERS[RT.mode]}${RT.from.lon},${RT.from.lat};${RT.to.lon},${RT.to.lat}?overview=full&geometries=geojson&annotations=duration`;
    const r = await fetch(url);
    const j = await r.json();
    if (j.code !== "Ok" || !j.routes?.length) throw new Error(j.message || "no route found");
    const route = j.routes[0];
    RT.route = { duration: route.duration, distance: route.distance, coords: route.geometry.coordinates };
    RT.hits = crossingsOnRoute(route.geometry.coordinates, route.legs[0].annotation.duration);
  } catch (e) {
    RT.route = null; RT.hits = []; RT.error = "Couldn't find a route: " + e.message;
  }
  RT.busy = false;
  drawRoute();
  renderRoute(true);
}

function drawRoute() {
  if (RT.layer) RT.layer.remove();
  RT.layer = L.layerGroup().addTo(map);
  for (const p of [RT.from, RT.to]) if (p) L.circleMarker([p.lat, p.lon], { radius: 7, color: "#111", weight: 3, fillColor: p === RT.from ? "#fff" : "#111", fillOpacity: 1, interactive: false }).addTo(RT.layer);
  if (!RT.route) return;
  const line = L.polyline(RT.route.coords.map(([lon, lat]) => [lat, lon]), { color: "#111", weight: 5, opacity: 0.85, interactive: false }).addTo(RT.layer);
  for (const h of RT.hits) L.circleMarker([h.c.lat, h.c.lon], { radius: 13, color: "#111", weight: 2, fill: false, interactive: false }).addTo(RT.layer);
  map.fitBounds(line.getBounds(), { padding: [40, 40] });
}

function placeLabel(p) {
  const name = p.name || [p.street, p.housenumber].filter(Boolean).join(" ");
  const place = [p.postcode, p.city || p.town || p.village].filter(Boolean).join(" ");
  return [name, place && place !== name ? place : ""].filter(Boolean).join(", ") || "Pinned location";
}

function autocomplete(input, list, onPick) {
  let timer = null, ctrl = null, results = [];
  const close = () => { list.hidden = true; list.innerHTML = ""; input.setAttribute("aria-expanded", "false"); };
  input.addEventListener("input", () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (q.length < 3) return close();
    timer = setTimeout(async () => {
      ctrl?.abort(); ctrl = new AbortController();
      try {
        const r = await fetch(`${GEOCODER}?q=${encodeURIComponent(q)}&limit=6&bbox=${DK_BBOX}`, { signal: ctrl.signal });
        results = (await r.json()).features || [];
      } catch (e) { if (e.name === "AbortError") return; results = []; }
      list.innerHTML = results.map((f, i) => `<li role="option" id="${list.id}-${i}" data-i="${i}">${esc(placeLabel(f.properties))}</li>`).join("")
        || `<li class="muted" aria-disabled="true">No matches in Denmark</li>`;
      list.hidden = false; input.setAttribute("aria-expanded", "true");
    }, 350);
  });
  list.addEventListener("mousedown", (e) => {
    const li = e.target.closest("li[data-i]"); if (!li) return;
    e.preventDefault();
    const f = results[+li.dataset.i];
    const [lon, lat] = f.geometry.coordinates;
    input.value = placeLabel(f.properties);
    close(); onPick({ lat, lon, label: input.value });
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") close();
    if (e.key === "Enter" && !list.hidden) { const li = list.querySelector("li[data-i]"); if (li) li.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); }
  });
  input.addEventListener("blur", () => setTimeout(close, 150));
}

async function reverseLabel(lat, lon) {
  try {
    const r = await fetch(`${REVERSE}?lat=${lat}&lon=${lon}`);
    const f = (await r.json()).features?.[0];
    return f ? placeLabel(f.properties) : "Pinned location";
  } catch { return "Pinned location"; }
}

function setPoint(which, p) {
  RT[which] = p;
  $(`#r-${which}`).value = p ? p.label : "";
  computeRoute();
}

// ------------------------------------------------------------------ rendering
let routeSig = null;
function renderRoute(force = false) {
  const el = $("#route-result");
  if (!el) return;
  if (!RT.from || !RT.to) {
    el.innerHTML = `<p class="muted">Choose where you start and where you're going. DanishBom finds the level crossings on the way
      and tells you if a barrier will be down when you get there.</p>`;
    renderTrips(); return;
  }
  if (RT.busy) { el.innerHTML = `<p class="muted">Finding the route…</p>`; return; }
  if (RT.error) { el.innerHTML = `<p class="muted">${esc(RT.error)}</p>`; return; }
  if (!RT.route) return;

  const t = now(), p = plan(t), run = p.nowRun;
  const sig = [Math.floor(t / 15), state.live.ver, RT.hits.length].join("|");
  if (!force && sig === routeSig) return updateRouteClock(p, t);
  routeSig = sig;

  const km = (RT.route.distance / 1000).toFixed(1), mins = Math.round(RT.route.duration / 60);
  const n = RT.hits.length;
  let cls, label, big, sub;
  if (!n) {
    cls = "open"; label = "No level crossings"; big = "Nothing to wait for"; sub = "This route doesn't cross a railway at road level.";
  } else if (run.wait < 1 && !run.risky) {
    cls = "open"; label = "Leave now"; big = "Clear run";
    sub = p.clearUntil != null && p.clearUntil < t + PLAN_SPAN_S ? `Clear if you leave within <b data-clear-cd>${dur(p.clearUntil - t)}</b> (by ${clock(p.clearUntil)})` : "No closures expected in the next 30 min";
  } else {
    cls = run.wait >= 1 ? "closed" : "soon";
    label = run.wait >= 1 ? "If you leave now" : "Tight";
    big = run.wait >= 1 ? `~${dur(run.wait)} at barriers` : "You'll arrive as it closes";
    sub = p.nextClear
      ? `Leave at <b>${clock(p.nextClear.depart)}</b> (in ${durShort(p.nextClear.depart - t)}) for a clear run · arrive ${clock(p.nextClear.arrive)} vs ${clock(run.arrive)}`
      : "No clear departure in the next 30 min — busy line.";
  }

  // departure strip: next 30 min, green = no wait, amber = tight, red = waiting
  const cells = p.options.map((o) => {
    const c = o.wait >= 1 ? `rgba(215,25,42,${Math.min(1, 0.35 + o.wait / 180)})` : o.risky ? "#F2A900" : "#0E8A4F";
    return `<i style="background:${c}" title="Leave ${clock(o.depart)}: ${o.wait >= 1 ? "wait ~" + durShort(o.wait) : o.risky ? "tight" : "clear"}"></i>`;
  }).join("");
  const ticks = [0, 10, 20, 30].map((m) => `<span style="left:${(m / 30) * 100}%">${m ? "+" + m : clock(t)}</span>`).join("");

  const rows = run.items.map((it) => {
    const s = it.status;
    const what = s === "closed" ? `closed · wait ~${durShort(it.wait)}` : s === "soon" ? "closing as you arrive" : "open";
    return `<li data-id="${it.h.c.id}" tabindex="0"><i class="dot ${s}"></i>
      <div class="where"><b>${esc(title(it.h.c))}</b><small>${esc(KIND[it.h.c.kind]?.da || "")} · you arrive ${clock(it.arrive)}</small></div>
      <div class="when"><b class="${s === "closed" ? "red" : ""}" style="font-size:14px">${what}</b></div></li>`;
  }).join("");

  const saved = RT.trips.some((x) => sameTrip(x, RT));
  el.innerHTML = `
    <div class="route-meta">${mins} min · ${km} km by ${RT.mode} · ${n} level crossing${n === 1 ? "" : "s"}</div>
    <div class="advice ${cls}">
      <div class="label">${label}</div><div class="big">${big}</div><div class="small">${sub}</div>
    </div>
    ${n ? `<h2>When to leave — next 30 min</h2><div class="strip">${cells}</div><div class="ticks">${ticks}</div>
    <h2>Crossings on the way (leaving now)</h2><ul class="list" id="route-list">${rows}</ul>` : ""}
    <div class="route-actions">
      <button type="button" id="r-save" ${saved ? "disabled" : ""}>${saved ? "Saved" : "Save trip"}</button>
    </div>
    <p class="muted">Drive times from OpenStreetMap routing, without traffic. Timings are estimates; always obey the signals.</p>`;
  const ul = $("#route-list"); if (ul) bindList(ul);
  $("#r-save").onclick = saveTrip;
  renderTrips();
}

function updateRouteClock(p, t) {
  const el = document.querySelector("[data-clear-cd]");
  if (el && p.clearUntil != null) el.textContent = dur(p.clearUntil - t);
}

// ------------------------------------------------------------------ saved trips
const sameTrip = (a, b) => a.from && b.from && a.to && b.to && a.mode === b.mode &&
  Math.abs(a.from.lat - b.from.lat) < 1e-4 && Math.abs(a.from.lon - b.from.lon) < 1e-4 &&
  Math.abs(a.to.lat - b.to.lat) < 1e-4 && Math.abs(a.to.lon - b.to.lon) < 1e-4;

function saveTrip() {
  if (!RT.from || !RT.to) return;
  RT.trips = [{ from: RT.from, to: RT.to, mode: RT.mode }, ...RT.trips.filter((x) => !sameTrip(x, RT))].slice(0, 8);
  localStorage.setItem("danishbom.trips", JSON.stringify(RT.trips));
  renderRoute(true);
}

function renderTrips() {
  const sec = $("#trips-section");
  sec.hidden = !RT.trips.length;
  $("#trips").innerHTML = RT.trips.map((x, i) => `<li data-trip="${i}" tabindex="0">
    <div class="where"><b>${esc(x.to.label)}</b><small>from ${esc(x.from.label)} · ${x.mode}</small></div>
    <button type="button" class="del" data-del="${i}" aria-label="Remove saved trip">✕</button></li>`).join("");
}

function bindTrips() {
  const ul = $("#trips");
  const open = (li) => { const x = RT.trips[+li.dataset.trip]; RT.from = x.from; RT.to = x.to; setMode(x.mode, false);
    $("#r-from").value = x.from.label; $("#r-to").value = x.to.label; computeRoute(); };
  ul.onclick = (e) => {
    const del = e.target.closest("[data-del]");
    if (del) { RT.trips.splice(+del.dataset.del, 1); localStorage.setItem("danishbom.trips", JSON.stringify(RT.trips)); renderRoute(true); return; }
    const li = e.target.closest("li[data-trip]"); if (li) open(li);
  };
  ul.onkeydown = (e) => { const li = e.target.closest("li[data-trip]"); if (li && e.key === "Enter") open(li); };
}

// ------------------------------------------------------------------ tabs + setup
function showTab(name) {
  const route = name === "route";
  $("#tab-cross").setAttribute("aria-selected", String(!route));
  $("#tab-route").setAttribute("aria-selected", String(route));
  $("#pane-cross").hidden = route;
  $("#pane-route").hidden = !route;
  if (RT.layer) { if (route) RT.layer.addTo(map); else RT.layer.remove(); }
  if (route) { renderRoute(true); if (RT.from && RT.to && !RT.route && !RT.busy) computeRoute(); }
}

function setMode(mode, recompute = true) {
  RT.mode = mode;
  for (const b of document.querySelectorAll("#r-mode button")) b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
  if (recompute) computeRoute();
}

window.initRoute = function () {
  $("#tab-cross").onclick = () => showTab("cross");
  $("#tab-route").onclick = () => showTab("route");
  autocomplete($("#r-from"), $("#r-from-s"), (p) => { RT.from = p; computeRoute(); });
  autocomplete($("#r-to"), $("#r-to-s"), (p) => { RT.to = p; computeRoute(); });
  $("#r-here").onclick = () => {
    if (!navigator.geolocation) return alert("Location is not available in this browser.");
    $("#r-from").value = "Locating…";
    navigator.geolocation.getCurrentPosition(
      (pos) => setPoint("from", { lat: pos.coords.latitude, lon: pos.coords.longitude, label: "My location" }),
      (err) => { $("#r-from").value = RT.from?.label || ""; alert("Could not get your location: " + err.message); },
      { enableHighAccuracy: true, timeout: 10000 });
  };
  $("#r-swap").onclick = () => { [RT.from, RT.to] = [RT.to, RT.from]; $("#r-from").value = RT.from?.label || ""; $("#r-to").value = RT.to?.label || ""; computeRoute(); };
  for (const b of document.querySelectorAll("#r-mode button")) b.onclick = () => setMode(b.dataset.mode);
  bindTrips();
  // tap the map to drop a pin (start first if empty, otherwise destination)
  map.on("click", async (e) => {
    if ($("#pane-route").hidden) return;
    const which = RT.from ? "to" : "from";
    const p = { lat: +e.latlng.lat.toFixed(6), lon: +e.latlng.lng.toFixed(6), label: "Pinned location" };
    setPoint(which, p);
    p.label = await reverseLabel(p.lat, p.lon);
    if (RT[which] === p) { $(`#r-${which}`).value = p.label; localStorage.setItem("danishbom.lastTrip", JSON.stringify({ from: RT.from, to: RT.to, mode: RT.mode })); }
  });
  const last = JSON.parse(localStorage.getItem("danishbom.lastTrip") || "null");
  if (last?.from && last?.to) { RT.from = last.from; RT.to = last.to; $("#r-from").value = last.from.label; $("#r-to").value = last.to.label; setMode(last.mode || "car", false); }
  renderRoute(true);
};

window.routeTick = function (full) {
  if ($("#pane-route").hidden || !RT.route) return;
  renderRoute(full);
};

window.showTab = showTab;
