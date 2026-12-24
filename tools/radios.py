"""Rebuilds radios.json, the packaged list of satellite signals, from the SatNOGS database.

Usage: python3 tools/radios.py [saved.json]   (one download, about 2 MB, when no file is given)
"""
import json
import re
import sys
import urllib.request
from datetime import date
from pathlib import Path

URL = "https://db.satnogs.org/api/transmitters/?format=json&status=active"
ROOT = Path(__file__).resolve().parent.parent
LOW, HIGH = 25e6, 1e9  # what the noise and antenna figures cover


def mode(name):
    n = (name or "").upper()
    if n in ("FM", "FMN", "SSTV", "DUV"):
        return "fm"
    if n.startswith("AFSK"):
        return "afsk"
    if n == "LRPT":
        return "coded"
    if n == "LORA":
        return "lora"
    if n in ("USB", "LSB", "SSB", "CW"):
        return "ssb"
    if re.match(r"(GFSK|GMSK|FSK|MSK|GENESIS FSK)", n):
        return "gfsk"
    if re.match(r"(D?BPSK|O?QPSK|SQPSK|D?QPSK|PSK$|DPSK)", n):
        return "bpsk"
    return None


def rows(transmitters):
    found = {}
    for t in transmitters:
        m, hz = mode(t["mode"]), t["downlink_low"]
        if not (m and hz and t["alive"] and t["norad_cat_id"] and not t["unconfirmed"]):
            continue
        if t["downlink_high"]:
            hz = (hz + t["downlink_high"]) / 2
        if not LOW <= hz <= HIGH:
            continue
        baud = t["baud"] or None
        text = re.sub(r"^Mode [A-Z/]+\d?( |$)[- ]*", "", t["description"] or "").strip() or t["mode"]
        if m in ("gfsk", "bpsk") and not baud:
            baud, text = 9600, text + " (data rate not listed, 9600 assumed)"
        if m == "coded":
            baud = baud or 72000
        found.setdefault(t["norad_cat_id"], []).append((t["service"] != "Amateur", -int(t["updated"][:10].replace("-", "")), [
            round(hz / 1e6, 6), m, int(baud) if m in ("gfsk", "bpsk", "coded") else 0, text]))
    return {str(n): [r for _, _, r in sorted(found[n], key=lambda x: x[:2])] for n in sorted(found)}


if __name__ == "__main__":
    if len(sys.argv) > 1:
        data = json.loads(Path(sys.argv[1]).read_text())
    else:
        with urllib.request.urlopen(urllib.request.Request(URL, headers={"User-Agent": "pass-margin"}), timeout=120) as reply:
            data = json.load(reply)
    signals = rows(data)
    head = {"source": "SatNOGS DB, https://db.satnogs.org", "license": "CC BY-SA 4.0", "date": str(date.today()),
            "row": ["MHz", "mode", "bits per second", "description"]}
    lines = ",\n".join(f"{json.dumps(n)}:{json.dumps(r, ensure_ascii=False, separators=(',', ':'))}" for n, r in signals.items())
    text = json.dumps(head)[:-1] + ',"signals":{\n' + lines + "\n}}\n"
    for path in (ROOT / "radios.json", ROOT / "python/pass_margin/radios.json"):
        path.write_text(text, encoding="utf-8")
    print(len(signals), "satellites,", sum(map(len, signals.values())), "signals,", len(text) // 1024, "KB")
