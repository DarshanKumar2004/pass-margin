"""Fills in Fault Watch, the app for NASA's core Flight System, from the message headers of the apps it watches.

    add_packet("apps", {"eps_msgstruct.h": text}, "EPS_HK_TLM_MID")      # makes apps/fault_watch, or adds to it
"""
import os
import re
import shlex
import shutil
import subprocess
from dataclasses import dataclass, replace
from pathlib import Path

from .fields import _Header, LayoutError
from .onboard import HEADER, _walk, choose, memory

APP = Path(__file__).with_name("cfs") / "fault_watch"
# The headers of cFS packets. Their size does not matter, since the table uses offsetof
_STARTS = ("CFE_MSG_TelemetryHeader_t", "CFE_SB_TlmHdr_t")
_START = "#define true 1\n#define false 0\n" + "".join(f"typedef struct {{ uint8 reserved[4]; }} {t};\n" for t in _STARTS)
MOST = 64                           # readings. Memory grows with their square
_COUNTER = re.compile(r"(count(er)?s?|cnt|cn?tr)$", re.I)


@dataclass
class Packet:
    name: str                       # of the struct
    fields: list
    left_out: dict                  # {name: why}
    rows: int                       # readings of all packets in the app
    memory: int                     # bytes of what it learns


def _header(member):
    return (member.type.name or "").startswith(("CFE_MSG_TelemetryHeader", "CFE_SB_TlmHdr")) or member.name in ("TelemetryHeader", "TlmHeader")


def _plain(name):
    return re.sub(r"_(MID|t)$|_", "", re.sub(r"_(MID|t)$", "", name)).lower()


def _between(text, name, new=None):
    """The lines between two marks, or the text with them replaced."""
    m = re.search(rf"(/\* {name} \*/\n)(.*?)([ \t]*/\* end of {name} \*/)", text, re.S)
    if not m:
        raise LayoutError(f"The marks around the {name} in fault_watch_tbl.c are gone, so add the rows by hand")
    return m[2] if new is None else text[: m.start(2)] + new + text[m.start(3):]


def from_build(build, mid):
    """{file name: text} of the headers of the app that sends mid, with all they include worked out by the compiler, from a folder where cFS was built."""
    parts, flags = _app(mid).lower().split("_"), []
    for f in sorted(Path(build).rglob("flags.make")):
        for m in re.finditer(r"^C_(?:INCLUDES|DEFINES) = (.*)$", f.read_text(encoding="utf-8", errors="replace"), re.M):
            words = shlex.split(m[1])
            words = [" ".join(p) for p in zip(words, words[1:]) if p[0] == "-isystem"] + [w for w in words if w[:2] in ("-I", "-D")]
            flags += [w for w in words if w not in flags]
    if not flags:
        raise LayoutError(f"cFS was not built in {build}")
    first = None
    apps = ["_".join(parts[:n]) for n in range(len(parts), 0, -1)]   # BIRD_EPS_HK_TLM_MID may come from bird_eps or bird
    for app in apps:
        name = (f"{app}_msg.h", f"{app}_msgids.h")
        try:
            r = subprocess.run([*shlex.split(os.environ.get("CC", "cc")), "-E", "-P", "-x", "c", *(p for w in flags for p in w.split(" ", 1)), "-"],
                               input="".join(f'#include "{n}"\n' for n in name), capture_output=True, text=True, check=False)
        except FileNotFoundError:
            raise LayoutError("This needs a C compiler. Set CC to yours") from None
        if r.returncode:
            first = first or f"The compiler can't read {name[0]}: " + next((w for w in r.stderr.splitlines() if "error" in w), r.stderr[:200])
        else:
            return {name[0]: r.stdout, name[1]: ""}
    raise LayoutError(first)


def _app(mid):
    return re.sub(r"(_HK)?(_TLM)?(_MID)?$", "", mid)


def add_packet(folder, headers, mid, name=None, only=()):
    """Adds the readings of one telemetry packet to folder/fault_watch, and makes that app first if it is not there. headers is {file name: text}.
    A packet that is there already is replaced."""
    if not re.fullmatch(r"[A-Za-z_]\w*", mid):
        raise LayoutError(f"{mid} is not the name of a message ID")
    text = _START + "\n".join(headers.values())
    read = _Header(text, "arm", False, False, lenient=True)
    known = {id(v[0]): k for k, v in read.types.items() if v and not v[1] and v[0].kind == "s"}
    found = [replace(t, name=known.get(id(t), t.name)) for t in read.found if t.members and (name in (t.name, known.get(id(t))) if name else _header(t.members[0]))]
    same = [t for t in found if _plain(t.name) == _plain(mid)]
    found = same or (len(found) > 1 and "HK" in mid and [t for t in found if re.search(r"Hk|Housekeeping|HK", t.name)]) or found
    if not found:
        raise LayoutError(f"There is no {name or 'telemetry packet'} in {', '.join(headers)}. Give the headers it needs too, such as eps_mission_cfg.h eps_msgdefs.h eps_msgstruct.h"
                          + (f". What is missing: {'; '.join(dict.fromkeys(re.sub(r'^Line [0-9]+: |[.] Paste.*', '', w) for w in read.left_out[:3]))}" if read.left_out else ""))
    if len(found) > 1:
        raise LayoutError("Say which packet with --struct-name: " + ", ".join(t.name for t in found))
    t, app = found[0], _app(mid)

    def walk():
        for called, m, why in _walk(replace(t, members=[m for m in t.members if not _header(m)])):
            why = why or ("a counter" if _COUNTER.search(m.name) else "")
            if m.name.lower().startswith(("filler", "spare", "pad")):
                continue
            yield re.sub(r"^Payload\.", "", called), (called, m), "text or bytes, or a bit field" if m.bits else why
    members, left_out = choose(walk(), only)
    if not members:
        raise LayoutError(f"{t.name} has no measurements" + (". Left out: " + ", ".join(left_out) if left_out else ""))
    rows = "".join(f'    FAULT_WATCH_ROW({mid}, {t.name}, {called}, {({"u": "UINT", "b": "UINT", "i": "INT", "c": "INT", "f": "FLOAT"}[m.type.kind])}, "{(app + "." + short)[:39]}"),\n'
                   for short, (called, m) in members.items())

    home = Path(folder) / "fault_watch"
    if not home.exists():
        shutil.copytree(APP, home, ignore=shutil.ignore_patterns("__pycache__"))
        shutil.copyfile(HEADER, home / "fsw" / "src" / "watch.h")
    table, settings = home / "fsw" / "tables" / "fault_watch_tbl.c", home / "fsw" / "inc" / "fault_watch_cfg.h"
    source = table.read_text(encoding="utf-8")
    kept = [r for r in _between(source, "rows").splitlines(True) if not re.match(rf"\s*FAULT_WATCH_ROW\({mid},", r)]
    source = _between(source, "rows", "".join(kept) + rows)
    wanted = [re.sub(r"^default_", "", h) for h in headers]          # as cFS names them when it builds
    if not any(h.endswith("_msgids.h") for h in wanted) and not re.search(rf"\b{mid}\b", "\n".join(headers.values())):
        wanted.append(f"{app.lower()}_msgids.h")
    have = _between(source, "headers")
    source = _between(source, "headers", have + "".join(f'#include "{h}"\n' for h in wanted if f'"{h}"' not in have))
    count = len(re.findall(r"^\s*FAULT_WATCH_ROW\(", _between(source, "rows"), re.M))
    source = re.sub(r"\n    \{CFE_SB_MSGID_RESERVED, 0, 0, FAULT_WATCH_EMPTY, \"\"\},", "" if count > 1 else r"\g<0>", source)
    if count > MOST:
        raise LayoutError(f"That makes {count} readings, and {MOST} is the most. Choose the ones that matter with --only")
    cmake = home / "CMakeLists.txt"
    make = cmake.read_text(encoding="utf-8")
    if not app.startswith("CFE_"):
        make = re.sub(r"set\(PACKET_APPS([^)]*)\)", lambda m: "set(PACKET_APPS" + "".join(" " + a for a in dict.fromkeys([*m[1].split(), *(re.sub(r"_msg(ids|defs|struct)?\.h$", "", h) for h in wanted if "_msg" in h)])) + ")", make)
    cmake.write_text(make, encoding="utf-8")
    table.write_text(source, encoding="utf-8")
    settings.write_text(re.sub(r"(#define FAULT_WATCH_MAX_READINGS )\d+", rf"\g<1>{max(2, count)}", settings.read_text(encoding="utf-8")), encoding="utf-8")
    return Packet(t.name, list(members), left_out, count, memory(max(2, count)))
