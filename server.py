"""BomTid server: serves the website and a small live-delay API.

    python server.py                 # live delays if a Rejseplanen API key is configured
    python server.py --demo          # fake delays, to try the live features without a key
    python server.py --host 0.0.0.0 --port 8080

API key (Rejseplanen API 2.0, request one at https://labs.rejseplanen.dk): put it in the
REJSEPLANEN_API_KEY environment variable or in a file named `rejseplanen.key` next to this script.
The key never leaves the server.

GET /api/status
    {"live": bool, "mode": "live" | "demo" | "off"}
GET /api/delays?stations=8600719,8600717&trains=2153,130061
    For each requested train seen on those stations' departure boards (30 min back, 2.5 h ahead):
    {"trains": {"2153": {"d": 180, "c": false, "s": "8600719", "t": 1796...}}, "mode": "live"}
    d = delay in seconds at its departure from station s, c = cancelled, t = when we learned it.
"""
from __future__ import annotations

import argparse, datetime as dt, functools, hashlib, json, os, re, threading, time
import urllib.error, urllib.parse, urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
WEB = ROOT / "web"
API = "https://www.rejseplanen.dk/api/departureBoard"
STATION_TTL = 45          # seconds a station's board is reused
TRAIN_TTL = 3 * 3600      # how long a learned delay is remembered after the train left
MAX_STATIONS = 16         # per request, to protect the API quota

# ------------------------------------------------------------------ Danish local time (no tzdata on Windows)
def _last_sunday(year, month):
    d = (dt.date(year, month + 1, 1) - dt.timedelta(days=1))
    return d - dt.timedelta(days=(d.weekday() + 1) % 7)

def dk_now() -> dt.datetime:
    utc = dt.datetime.utcnow()
    start = dt.datetime.combine(_last_sunday(utc.year, 3), dt.time(1))
    end = dt.datetime.combine(_last_sunday(utc.year, 10), dt.time(1))
    return utc + dt.timedelta(hours=2 if start <= utc < end else 1)

# ------------------------------------------------------------------ delay sources
def norm_train(n) -> str:
    n = str(n or "").strip()
    return n.lstrip("0") or n

def parse_departures(data: dict, station: str) -> dict:
    """HAFAS ReST departureBoard JSON -> {trainNo: {d, c, s, t}}. Defensive about field names."""
    out = {}
    deps = data.get("Departure") or data.get("DepartureBoard", {}).get("Departure") or []
    if isinstance(deps, dict):
        deps = [deps]
    for d in deps:
        prod = d.get("ProductAtStop") or d.get("Product") or {}
        if isinstance(prod, list):
            prod = prod[0] if prod else {}
        num = prod.get("num") or prod.get("displayNumber") or d.get("trainNumber")
        if not num:
            m = re.search(r"(\d{2,})\s*$", d.get("name", ""))
            num = m.group(1) if m else None
        if not num or not d.get("time") or not d.get("date"):
            continue
        sched = dt.datetime.fromisoformat(f'{d["date"]}T{d["time"]}')
        rt = sched
        if d.get("rtTime"):
            rt = dt.datetime.fromisoformat(f'{d.get("rtDate") or d["date"]}T{d["rtTime"]}')
        cancelled = str(d.get("cancelled", "")).lower() == "true" or str(d.get("rtCnclMode", "")).upper() == "FULL"
        out[norm_train(num)] = {"d": int((rt - sched).total_seconds()), "c": cancelled, "s": station,
                                "t": int(time.time()), "rt": bool(d.get("rtTime"))}
    return out


class Live:
    def __init__(self, mode: str, key: str | None):
        self.mode, self.key = mode, key
        self.trains: dict[str, dict] = {}
        self.station_at: dict[str, float] = {}
        self.lock = threading.Lock()
        self.station_locks: dict[str, threading.Lock] = {}
        self.errors = 0

    def _fetch_station(self, station: str) -> dict:
        start = dk_now() - dt.timedelta(minutes=30)
        q = urllib.parse.urlencode({"accessId": self.key, "id": station, "format": "json",
                                    "date": start.strftime("%Y-%m-%d"), "time": start.strftime("%H:%M"),
                                    "duration": 150, "maxJourneys": -1})
        req = urllib.request.Request(f"{API}?{q}", headers={"Accept": "application/json", "User-Agent": "bomtid/0.2"})
        with urllib.request.urlopen(req, timeout=12) as r:
            return parse_departures(json.loads(r.read().decode("utf-8")), station)

    def refresh(self, station: str):
        with self.lock:
            lk = self.station_locks.setdefault(station, threading.Lock())
        with lk:
            if time.time() - self.station_at.get(station, 0) < STATION_TTL:
                return
            try:
                got = self._fetch_station(station)
            except (urllib.error.URLError, ValueError, TimeoutError) as e:
                self.errors += 1
                print(f"[live] {station}: {e}", flush=True)
                got = {}
            with self.lock:
                self.trains.update(got)
                self.station_at[station] = time.time()

    def delays(self, stations: list[str], trains: list[str]) -> dict:
        if self.mode == "demo":
            return {t: demo_delay(t) for t in trains}
        if self.mode != "live":
            return {}
        for s in stations[:MAX_STATIONS]:
            self.refresh(s)
        now = time.time()
        with self.lock:
            for k in [k for k, v in self.trains.items() if now - v["t"] > TRAIN_TTL]:
                del self.trains[k]
            want = set(trains)
            return {k: v for k, v in self.trains.items() if not want or k in want}


def demo_delay(train: str) -> dict:
    """Stable fake delay per train and 10-minute slot: mostly on time, some late, few cancelled."""
    slot = int(time.time() // 600)
    h = int(hashlib.md5(f"{train}:{slot}".encode()).hexdigest(), 16)
    r = h % 100
    d = 0 if r < 55 else 60 * (1 + h // 100 % 3) if r < 85 else 60 * (4 + h // 1000 % 9)
    return {"d": d, "c": r == 99, "s": "", "t": int(time.time()), "rt": True}

# ------------------------------------------------------------------ HTTP
class Handler(SimpleHTTPRequestHandler):
    live: Live

    def log_message(self, fmt, *args):
        if "/api/" in (args[0] if args else ""):
            super().log_message(fmt, *args)

    def end_headers(self):
        if self.path.startswith("/data/"):
            self.send_header("Cache-Control", "public, max-age=600")
        elif not self.path.startswith("/api/"):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def _json(self, obj, code=200):
        body = json.dumps(obj, separators=(",", ":")).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        if u.path == "/api/status":
            return self._json({"live": self.live.mode != "off", "mode": self.live.mode})
        if u.path == "/api/delays":
            q = urllib.parse.parse_qs(u.query)
            split = lambda k: [x for x in ",".join(q.get(k, [])).split(",") if re.fullmatch(r"[0-9A-Za-z]{1,12}", x)]
            return self._json({"mode": self.live.mode,
                               "trains": self.live.delays(split("stations"), [norm_train(t) for t in split("trains")])})
        if u.path.startswith("/api/"):
            return self._json({"error": "not found"}, 404)
        return super().do_GET()


def load_key() -> str | None:
    key = os.environ.get("REJSEPLANEN_API_KEY", "").strip()
    f = ROOT / "rejseplanen.key"
    if not key and f.exists():
        key = f.read_text(encoding="utf-8").strip()
    return key or None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--demo", action="store_true", help="fake delays instead of the Rejseplanen API")
    args = ap.parse_args()
    key = load_key()
    mode = "demo" if args.demo else "live" if key else "off"
    Handler.live = Live(mode, key)
    print(f"BomTid on http://{args.host}:{args.port}  live delays: {mode}"
          + ("" if key or args.demo else " (no API key: set REJSEPLANEN_API_KEY or create rejseplanen.key)"), flush=True)
    ThreadingHTTPServer((args.host, args.port), functools.partial(Handler, directory=str(WEB))).serve_forever()


if __name__ == "__main__":
    main()
