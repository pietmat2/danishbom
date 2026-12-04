# DanishBom — when does the level crossing close?

A live map of Denmark's railway level crossings (jernbaneoverkørsler) that estimates, to the second,
when each one will close and open again — so you can plan around the barrier instead of waiting at it.

## Run it

```powershell
python scripts/fetch_crossings.py      # crossings from OpenStreetMap (only needed occasionally)
python scripts/build_data.py --days 14 # needs data/raw/GTFS.zip, see below
python -m http.server 8765 --directory web
```

Open http://localhost:8765. The `web/` folder is fully static and can be hosted anywhere (GitHub Pages, Netlify, …).

**Online:** https://pietmat2.github.io/danishbom/ — the GitHub Action in `.github/workflows/deploy.yml` rebuilds
the data every night and on every push to `main`, so the 14-day window never runs out. GitHub Pages is static,
so the online site uses timetable times; live delays need `server.py` (or a small proxy) with a Rejseplanen key.

Timetable: download `https://www.rejseplanen.info/labs/GTFS.zip` into `data/raw/` (Rejseplanen updates it
weekly). Re-run `build_data.py` at least weekly so the 14-day window stays current.

## How the estimate works

1. **Crossings** — every `railway=level_crossing` node in Denmark from OpenStreetMap, typed from its
   `crossing:barrier` / `crossing:light` tags: Helbom, Halvbom, Advarselssignal, Usikret.
2. **Trains** — every passenger rail trip in the national GTFS timetable (DSB, S-tog, Lokaltog, Midttrafik /
   Aarhus Letbane, NT, Snälltåget, Skånetrafiken). Each trip has the exact path the train drives (its shape).
3. **Pass time** — crossings within 20 m of a trip's path are placed by distance along it, and the time is
   interpolated between departure from the previous stop and arrival at the next.
4. **Closure window** (in the browser, adjustable under *Estimate settings*) — barrier down ≈ 50 s before the
   train, up again once a ~120 m train has cleared at its estimated speed. Crossings reached shortly after a
   station close while the train is still at the platform. Trains that follow closely are merged into one closure.

## Route check

The *Route check* tab takes a start and destination (address search via Photon, "my location", or a pin on
the map), routes it by car or bike with OSRM (routing.openstreetmap.de), finds every level crossing the route
drives over, and replays the trip against the predicted closures for every departure in the next 30 minutes:
how long you'd wait if you left now, how long a clear run lasts, and when to leave for one. Trips can be saved;
everything stays in the browser (localStorage). Drive times exclude traffic.

## Known limits

- Timetable only: **delays, cancellations, freight and engineering trains are not included**.
  Live delays need Rejseplanen's API 2.0 (free key on request) — the natural next step.
- Linear interpolation ignores acceleration, so passes right after a station can be off by 10–30 s.
- Crossing types come from OpenStreetMap; ~5 % are untagged ("Ukendt").
