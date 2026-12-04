"""Fetch every railway=level_crossing node in Denmark from OpenStreetMap (Overpass API).

Retries with exponential backoff across several public Overpass mirrors, since the
public servers are frequently at capacity.
Output: data/raw/crossings.json  (Overpass JSON)
"""
import argparse, json, time, urllib.request, urllib.parse, pathlib, sys

OUT = pathlib.Path(__file__).resolve().parent.parent / "data" / "raw" / "crossings.json"
QUERY = """[out:json][timeout:180];
area["ISO3166-1"="DK"][admin_level=2]->.dk;
node["railway"="level_crossing"](area.dk);
out body;"""
MIRRORS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
]

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--attempts", type=int, default=40)
    attempts = ap.parse_args().attempts
    wait = 15
    for attempt in range(attempts):
        url = MIRRORS[attempt % len(MIRRORS)]
        try:
            req = urllib.request.Request(url, data=urllib.parse.urlencode({"data": QUERY}).encode(),
                                         headers={"User-Agent": "level-crossing-map/0.1"})
            with urllib.request.urlopen(req, timeout=240) as r:
                body = r.read()
            data = json.loads(body)
            n = len(data.get("elements", []))
            if n < 100:
                raise ValueError(f"only {n} elements")
            OUT.write_bytes(body)
            print(f"OK {url}: {n} crossings", flush=True)
            return
        except Exception as e:
            print(f"attempt {attempt} {url}: {e!s:.120}", flush=True)
            time.sleep(wait)
            wait = min(wait * 1.5, 120)
    sys.exit("gave up")

if __name__ == "__main__":
    main()
