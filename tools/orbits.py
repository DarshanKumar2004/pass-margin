"""Rebuilds orbits.csv, the orbits the page falls back on when CelesTrak refuses a browser.

Usage: PYTHONPATH=python python3 tools/orbits.py   (uses the Python library's 6 hour cache)
"""
import json
from pathlib import Path

from pass_margin.orbit import fetch

ROOT = Path(__file__).resolve().parent.parent
wanted = {s["norad"] for s in json.loads((ROOT / "satellites.json").read_text())["signals"]}
found, head = {}, None
for query in ["GROUP=amateur"] + [None]:
    todo = [query] if query else [f"CATNR={n}" for n in sorted(wanted - set(found))]
    for q in todo:
        head, *rows = fetch(q).strip().splitlines()
        at = head.split(",").index("NORAD_CAT_ID")
        found.update({int(r.split(",")[at]): r for r in rows if int(r.split(",")[at]) in wanted})
(ROOT / "orbits.csv").write_text("\n".join([head] + [found[n] for n in sorted(found)]) + "\n")
print(len(found), "of", len(wanted), "orbits")
