"""Build the static data the website reads.

Inputs
  data/raw/GTFS.zip        Rejseplanen national GTFS feed (https://www.rejseplanen.info/labs/GTFS.zip)
  data/raw/crossings.json  OSM railway=level_crossing nodes (scripts/fetch_crossings.py)

Outputs (web/data/)
  crossings.json           every crossing that at least one passenger train passes
  days/YYYY-MM-DD.json     per service day: for each crossing, the scheduled moments trains pass it

How a pass time is estimated
  Every rail trip in the feed has a shape (the polyline the train drives). Each crossing within
  CROSSING_SNAP_M of a shape is located by its distance along that shape, and so is each stop the
  trip calls at. The time the train reaches the crossing is interpolated linearly by distance between
  the departure from the previous stop and the arrival at the next one.

Usage:  python scripts/build_data.py [--days 14] [--start YYYY-MM-DD]
"""
from __future__ import annotations

import argparse, csv, io, json, math, pickle, zipfile, datetime as dt
from bisect import bisect_left
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw"
CACHE = ROOT / "data" / "cache"
OUT = ROOT / "web" / "data"

RAIL_ROUTE_TYPES = {"0", "2"} | {str(t) for t in range(100, 118)}  # tram/light rail, rail; metro (1) has no crossings
# Street-running tramways: their road crossings are traffic-light junctions, not barrier crossings.
EXCLUDED_AGENCIES = {"Hovedstadens Letbane", "Odense Letbane"}
CROSSING_SNAP_M = 20     # crossing must be this close to a train's path
STOP_SNAP_M = 400        # stops (platform coords) are often a bit off the track

# ---------------------------------------------------------------- geometry
R = 6371000.0
LAT0 = math.radians(56.0)
KX = R * math.cos(LAT0) * math.pi / 180  # metres per degree lon (Denmark)
KY = R * math.pi / 180                   # metres per degree lat

def xy(lat, lon):
    return lon * KX, lat * KY

def project(px, py, ax, ay, bx, by):
    """Return (t in [0,1], squared distance) of point P onto segment AB."""
    dx, dy = bx - ax, by - ay
    L2 = dx * dx + dy * dy
    t = 0.0 if L2 == 0 else max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / L2))
    qx, qy = ax + t * dx - px, ay + t * dy - py
    return t, qx * qx + qy * qy

# ---------------------------------------------------------------- Danish local time
def last_sunday(year, month):
    d = dt.date(year, month + 1, 1) - dt.timedelta(days=1) if month < 12 else dt.date(year, 12, 31)
    return d - dt.timedelta(days=(d.weekday() + 1) % 7)

def dk_utc_offset_hours(utc: dt.datetime) -> int:
    y = utc.year
    start = dt.datetime.combine(last_sunday(y, 3), dt.time(1))
    end = dt.datetime.combine(last_sunday(y, 10), dt.time(1))
    return 2 if start <= utc.replace(tzinfo=None) < end else 1

def service_day_epoch(day: dt.date) -> int:
    """GTFS times count from 'noon minus 12h' local time of the service day."""
    noon_local = dt.datetime.combine(day, dt.time(12))
    noon_utc = noon_local - dt.timedelta(hours=dk_utc_offset_hours(noon_local - dt.timedelta(hours=1)))
    return int((noon_utc - dt.datetime(1970, 1, 1)).total_seconds()) - 12 * 3600

def hms(s):
    h, m, sec = s.split(":")
    return int(h) * 3600 + int(m) * 60 + int(sec)

# ---------------------------------------------------------------- GTFS loading (cached)
def read(z, name):
    return csv.DictReader(io.TextIOWrapper(z.open(name), encoding="utf-8-sig", newline=""))

def load_gtfs():
    CACHE.mkdir(parents=True, exist_ok=True)
    cache = CACHE / "gtfs_rail.pkl"
    src = RAW / "GTFS.zip"
    if cache.exists() and cache.stat().st_mtime > src.stat().st_mtime:
        return pickle.loads(cache.read_bytes())
    z = zipfile.ZipFile(src)
    agencies = {r["agency_id"]: r["agency_name"] for r in read(z, "agency.txt")}
    routes = {}
    for r in read(z, "routes.txt"):
        if r["route_type"] in RAIL_ROUTE_TYPES and agencies.get(r["agency_id"], "") not in EXCLUDED_AGENCIES:
            routes[r["route_id"]] = {
                "name": (r["route_short_name"] or r["route_long_name"]).strip(),
                "agency": agencies.get(r["agency_id"], ""),
                "type": r["route_type"],
            }
    trips = {}
    for r in read(z, "trips.txt"):
        if r["route_id"] in routes and r["shape_id"]:
            trips[r["trip_id"]] = (r["route_id"], r["service_id"], r["trip_headsign"], r["shape_id"], r["trip_short_name"])
    print(f"rail routes {len(routes)}, trips {len(trips)}")
    stop_times = defaultdict(list)
    for r in read(z, "stop_times.txt"):
        if r["trip_id"] in trips:
            stop_times[r["trip_id"]].append((int(r["stop_sequence"]), r["stop_id"], hms(r["arrival_time"]), hms(r["departure_time"])))
    for v in stop_times.values():
        v.sort()
    used_stops = {s[1] for v in stop_times.values() for s in v}
    stops = {}
    for r in read(z, "stops.txt"):
        if r["stop_id"] in used_stops:
            stops[r["stop_id"]] = (float(r["stop_lat"]), float(r["stop_lon"]), r["stop_name"].strip())
    used_shapes = {t[3] for t in trips.values()}
    shapes = defaultdict(list)
    for r in read(z, "shapes.txt"):
        if r["shape_id"] in used_shapes:
            shapes[r["shape_id"]].append((int(r["shape_pt_sequence"]), float(r["shape_pt_lat"]), float(r["shape_pt_lon"])))
    for v in shapes.values():
        v.sort()
    calendar = {}
    for r in read(z, "calendar.txt"):
        calendar[r["service_id"]] = ([r[d] == "1" for d in ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")],
                                     r["start_date"], r["end_date"])
    cal_dates = defaultdict(dict)
    for r in read(z, "calendar_dates.txt"):
        cal_dates[r["service_id"]][r["date"]] = r["exception_type"]
    data = dict(routes=routes, trips=trips, stop_times=dict(stop_times), stops=stops,
                shapes=dict(shapes), calendar=calendar, cal_dates=dict(cal_dates))
    cache.write_bytes(pickle.dumps(data))
    return data

def service_active(g, service_id, day: dt.date):
    ds = day.strftime("%Y%m%d")
    ex = g["cal_dates"].get(service_id, {}).get(ds)
    if ex == "1":
        return True
    if ex == "2":
        return False
    c = g["calendar"].get(service_id)
    return bool(c and c[1] <= ds <= c[2] and c[0][day.weekday()])

# ---------------------------------------------------------------- crossings
def classify(tags):
    barrier = tags.get("crossing:barrier", "")
    light = tags.get("crossing:light", "") == "yes"
    bell = tags.get("crossing:bell", "") == "yes"
    crossing = tags.get("crossing", "")
    if barrier in ("full", "double_half"):
        return "full"
    if barrier in ("half", "yes"):
        return "half"
    if light or bell or crossing == "traffic_signals":
        return "signal"
    if barrier in ("no",) or crossing in ("uncontrolled", "unmarked") or tags.get("crossing:saltire") == "yes":
        return "unprotected"
    return "unknown"

def load_crossings():
    raw = json.loads((RAW / "crossings.json").read_text(encoding="utf-8"))
    out = []
    for e in raw["elements"]:
        if e.get("type") != "node":
            continue
        t = e.get("tags", {})
        out.append({"id": e["id"], "lat": e["lat"], "lon": e["lon"], "kind": classify(t),
                    "name": t.get("name", ""), "ref": t.get("ref", "")})
    return out

# ---------------------------------------------------------------- matching
class ShapeIndex:
    """A shape as metric polyline + cumulative distances."""
    def __init__(self, pts):
        self.x, self.y, self.d = [], [], []
        acc = 0.0
        for i, (_, lat, lon) in enumerate(pts):
            x, y = xy(lat, lon)
            if i:
                acc += math.hypot(x - self.x[-1], y - self.y[-1])
            self.x.append(x); self.y.append(y); self.d.append(acc)

    def locate(self, px, py, max_m, start_seg=0, end_seg=None):
        """All positions (distance along) where the shape passes within max_m of P.
        Returns list of (dist_along, dist_off). Nearby hits on consecutive segments are merged."""
        best = []
        end_seg = len(self.x) - 1 if end_seg is None else end_seg
        m2 = max_m * max_m
        for i in range(start_seg, end_seg):
            ax, ay, bx, by = self.x[i], self.y[i], self.x[i + 1], self.y[i + 1]
            # quick reject by bbox
            if px < min(ax, bx) - max_m or px > max(ax, bx) + max_m or py < min(ay, by) - max_m or py > max(ay, by) + max_m:
                continue
            t, d2 = project(px, py, ax, ay, bx, by)
            if d2 <= m2:
                along = self.d[i] + t * (self.d[i + 1] - self.d[i])
                if best and along - best[-1][0] < 150:
                    if d2 < best[-1][1]:
                        best[-1] = (along, d2)
                else:
                    best.append((along, d2))
        return [(a, math.sqrt(d2)) for a, d2 in best]

def build_grid(crossings, cell=1000.0):
    grid = defaultdict(list)
    for c in crossings:
        c["x"], c["y"] = xy(c["lat"], c["lon"])
        grid[(int(c["x"] // cell), int(c["y"] // cell))].append(c)
    return grid, cell

def crossings_on_shape(sh: ShapeIndex, grid, cell):
    cand = {}
    for x, y in zip(sh.x, sh.y):
        cx, cy = int(x // cell), int(y // cell)
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for c in grid.get((cx + dx, cy + dy), ()):
                    cand[c["id"]] = c
    hits = []
    for c in cand.values():
        for along, off in sh.locate(c["x"], c["y"], CROSSING_SNAP_M):
            hits.append((along, c["id"]))
    hits.sort()
    return hits

def stops_along(sh: ShapeIndex, stop_seq, stops):
    """Distance along shape for each stop of a trip, monotonic. None if a stop can't be placed."""
    res = []
    last = 0.0
    for sid in stop_seq:
        lat, lon, _ = stops[sid]
        px, py = xy(lat, lon)
        hits = [h for h in sh.locate(px, py, STOP_SNAP_M) if h[0] >= last - 50]
        if not hits:
            return None
        along = min(hits, key=lambda h: (h[0] - last) + h[1] * 2)[0]  # nearest forward hit
        along = max(along, last)
        res.append(along)
        last = along
    return res

# ---------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=14)
    ap.add_argument("--start", type=str, default=None)
    args = ap.parse_args()

    g = load_gtfs()
    crossings = load_crossings()
    grid, cell = build_grid(crossings)
    by_id = {c["id"]: c for c in crossings}
    print(f"OSM crossings: {len(crossings)}")

    shape_cache, hits_cache, stops_cache = {}, {}, {}
    # pattern_passes[trip_id] = [(crossing_id, seconds_from_service_midnight, speed_kmh, prev_stop, next_stop)]
    trip_passes = {}
    skipped = 0
    for trip_id, (route_id, service_id, headsign, shape_id, short) in g["trips"].items():
        st = g["stop_times"].get(trip_id)
        if not st or len(st) < 2:
            continue
        if shape_id not in shape_cache:
            pts = g["shapes"].get(shape_id)
            if not pts or len(pts) < 2:
                shape_cache[shape_id] = None
            else:
                sh = ShapeIndex(pts)
                shape_cache[shape_id] = sh
                hits_cache[shape_id] = crossings_on_shape(sh, grid, cell)
        sh = shape_cache[shape_id]
        if sh is None or not hits_cache[shape_id]:
            continue
        seq = tuple(s[1] for s in st)
        key = (shape_id, seq)
        if key not in stops_cache:
            stops_cache[key] = stops_along(sh, seq, g["stops"])
        sd = stops_cache[key]
        if sd is None:
            skipped += 1
            continue
        passes = []
        for along, cid in hits_cache[shape_id]:
            i = bisect_left(sd, along)
            if i == 0 or i >= len(sd):
                continue  # before first / after last stop
            d0, d1 = sd[i - 1], sd[i]
            t0, t1 = st[i - 1][3], st[i][2]  # departure prev, arrival next
            if d1 - d0 < 1:
                continue
            f = (along - d0) / (d1 - d0)
            t = t0 + f * (t1 - t0)
            speed = (d1 - d0) / max(t1 - t0, 30) * 3.6
            # seconds between leaving the previous stop and reaching the crossing: crossings just past
            # a station often close while the train is still at the platform
            since_prev = int(round(t - t0))
            passes.append((cid, int(round(t)), int(speed), st[i - 1][1], st[i][1], since_prev))
        if passes:
            trip_passes[trip_id] = passes
    print(f"trips crossing at least one level crossing: {len(trip_passes)} (unplaceable stop patterns: {skipped})")

    # ---- crossings metadata (only those a passenger train passes)
    used = defaultdict(lambda: {"routes": set(), "between": defaultdict(int)})
    for trip_id, passes in trip_passes.items():
        route = g["routes"][g["trips"][trip_id][0]]
        for cid, t, sp, a, b, _ in passes:
            u = used[cid]
            u["routes"].add(route["name"] if route["agency"] in ("DSB", "DSB S-tog") else f'{route["agency"]} {route["name"]}'.strip())
            u["between"][tuple(sorted((g["stops"][a][2], g["stops"][b][2])))] += 1
    meta = []
    for cid, u in used.items():
        c = by_id[cid]
        between = max(u["between"].items(), key=lambda kv: kv[1])[0]
        meta.append({"id": cid, "lat": round(c["lat"], 6), "lon": round(c["lon"], 6), "kind": c["kind"],
                     "name": c["name"], "ref": c["ref"], "between": list(between), "routes": sorted(u["routes"])})
    meta.sort(key=lambda m: m["id"])
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "crossings.json").write_text(json.dumps({"generated": dt.datetime.utcnow().isoformat() + "Z",
                                                    "crossings": meta}, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"crossings with passenger trains: {len(meta)}  " +
          str({k: sum(1 for m in meta if m['kind'] == k) for k in ('full', 'half', 'signal', 'unprotected', 'unknown')}))

    # ---- per-day files
    days_dir = OUT / "days"
    days_dir.mkdir(exist_ok=True)
    for old in days_dir.glob("*.json"):
        old.unlink()
    start = dt.date.fromisoformat(args.start) if args.start else dt.date.today() - dt.timedelta(days=1)
    stop_names = {}
    written = []
    for k in range(args.days):
        day = start + dt.timedelta(days=k)
        base = service_day_epoch(day)
        trains, train_idx = [], {}
        stations, station_idx = [], {}
        per_crossing = defaultdict(list)
        for trip_id, passes in trip_passes.items():
            route_id, service_id, headsign, shape_id, short = g["trips"][trip_id]
            if not service_active(g, service_id, day):
                continue
            route = g["routes"][route_id]
            label = (route["name"], route["agency"], headsign, short.lstrip("0") or short)
            if label not in train_idx:
                train_idx[label] = len(trains)
                trains.append(list(label))
            ti = train_idx[label]
            for cid, t, speed, a, b, since_prev in passes:
                # previous stop as Rejseplanen station id (GTFS "000008600719" -> "8600719"):
                # its live departure board tells us how late this train is
                ext = str(int(a)) if a.isdigit() else a
                if ext not in station_idx:
                    station_idx[ext] = len(stations)
                    stations.append(ext)
                per_crossing[cid].append([base + t, ti, speed, min(since_prev, 999), station_idx[ext]])
        for v in per_crossing.values():
            v.sort()
        payload = {"date": day.isoformat(), "trains": trains, "stations": stations, "passes": {str(c): v for c, v in per_crossing.items()}}
        (days_dir / f"{day.isoformat()}.json").write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        written.append(day.isoformat())
        print(f"  {day}: {sum(len(v) for v in per_crossing.values())} crossing passes")
    (OUT / "days" / "index.json").write_text(json.dumps(written), encoding="utf-8")

if __name__ == "__main__":
    main()
