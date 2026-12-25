"""Rebuilds the orbits the pages fall back on when CelesTrak refuses a browser.

orbits.csv holds the satellites in satellites.json, from CelesTrak. active.tle holds every satellite SatNOGS follows.

Usage: PYTHONPATH=python python3 tools/orbits.py   (uses the Python library's 6 hour cache)
"""
import json
import time
import urllib.request
from pathlib import Path

from pass_margin.orbit import Orbit, fetch, satnogs

ROOT = Path(__file__).resolve().parent.parent
lines = satnogs().splitlines()
with urllib.request.urlopen(urllib.request.Request("https://db.satnogs.org/api/satellites/?format=json", headers={"User-Agent": "pass-margin"}), timeout=60) as reply:
    names = {s["norad_cat_id"]: s["name"] for s in json.load(reply)}
fresh = {}
for i in range(0, len(lines) - 2, 3):
    try:
        orbit = Orbit.from_tle(lines[i + 1], lines[i + 2], lines[i])
    except ValueError:
        continue
    if abs(orbit.epoch - time.time()) < 5 * 86400:
        name = names.get(orbit.norad) if lines[i].startswith("OBJECT") else None
        if orbit.norad not in fresh or orbit.epoch > fresh[orbit.norad][0]:
            fresh[orbit.norad] = orbit.epoch, [name or lines[i], *lines[i + 1:i + 3]]
(ROOT / "active.tle").write_text("\n".join(line for _, entry in fresh.values() for line in entry) + "\n")
print("active.tle", len(fresh), "orbits")

wanted = {s["norad"] for s in json.loads((ROOT / "satellites.json").read_text())["signals"]}
found, head = {}, None
for query in ["GROUP=amateur"] + [None]:
    todo = [query] if query else [f"CATNR={n}" for n in sorted(wanted - set(found))]
    for q in todo:
        head, *rows = fetch(q).strip().splitlines()
        at = head.split(",").index("NORAD_CAT_ID")
        found.update({int(r.split(",")[at]): r for r in rows if int(r.split(",")[at]) in wanted})
(ROOT / "orbits.csv").write_text("\n".join([head] + [found[n] for n in sorted(found)]) + "\n")
print("orbits.csv", len(found), "of", len(wanted), "orbits")
