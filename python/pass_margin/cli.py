"""pass-margin: what this station can hear next, and following it."""
import argparse
import sys
import warnings
from datetime import datetime, timezone
from pathlib import Path

from . import loop
from .fields import TARGETS, read_fields
from .hamlib import Radio, Rotator, track
from .link import ANTENNAS, PLACES
from .orbit import Orbit
from .passes import signal, upcoming
from .station import Station


def clock(t):
    return datetime.fromtimestamp(t).strftime("%a %H:%M:%S")


def show(found):
    print(f"{'Rises':<13} {'Signal':<34} {'MHz':>8} {'Highest':>7} {'Heard':>7} {'Margin':>8}")
    for p in found:
        print(f"{clock(p.start):<13} {p.signal.name:<34} {p.signal.mhz:>8.3f} {p.elevation:>6.0f}° "
              f"{int(p.heard // 60):>3}m{int(p.heard % 60):02d}s {p.best:>+5.1f} dB" + (f"  {by(p.orbit.late)}" if p.orbit.late else ""))
    if any(p.orbit.late for p in found):
        print("Late and early are against the published orbit, from what this station heard. The times above include it.")


def by(late):
    return f"{abs(late):.0f} s {'late' if late > 0 else 'early'}"


def name_it(args, station):
    try:
        from .identify import Orbit, identify, open_recording
    except ImportError:
        raise ValueError("Naming a recording needs numpy: pip install numpy") from None
    start = None
    if args.start:
        start = datetime.fromisoformat(args.start.replace("Z", "+00:00"))
        start = (start if start.tzinfo else start.replace(tzinfo=timezone.utc)).timestamp()
    rec = open_recording(args.file, args.rate, start, args.mhz and args.mhz * 1e6)
    zones = [0.0]
    if rec.start is not None and rec.zone != "utc":  # the name may hold this computer's own time
        zones.append(datetime.fromtimestamp(rec.start).astimezone().utcoffset().total_seconds() / 3600)
    orbits = Orbit.from_file(Path(args.orbits).read_text()) if args.orbits else None
    found = identify(rec, station, orbits, zones=zones, progress=lambda text: print(text, file=sys.stderr))
    began = datetime.fromtimestamp(found.start, timezone.utc)
    print(f"{rec.seconds / 60:.1f} minutes at {rec.hz / 1e6:.4f} MHz from {began:%Y-%m-%d %H:%M:%S} UTC. {found.tried} satellites were up.")
    if found.verdict == "none":
        print("No signal in it moves the way a satellite's does.")
        return 1
    print({"clear": f"This is {found.matches[0].name}.", "close": "One of these. The recording cannot tell them apart:",
           "weak": "Something moves, but it does not keep to any satellite's path. The nearest ones:"}[found.verdict])
    if found.verdict == "close" and found.best.on_list and sum(m.on_list for m in found.rivals) == 1:
        print(f"Only {found.best.name} is listed on this frequency, so it is the likely one.")
    for m in found.matches[:5]:
        signal = f"{m.listed[3] or m.listed[1]} at {m.listed[0]:.4f} MHz" if m.listed else "no signal listed"
        print(f"  {m.score:4.0%}  {m.name:<26} {m.norad:>6}  sends on {m.hz / 1e6:.4f} MHz  (SatNOGS: {signal})")
    return 0 if found.best else 1


def correct(args, station):
    try:
        from .refine import refine
    except ImportError:
        raise ValueError("Correcting an orbit needs numpy: pip install numpy") from None
    if args.orbit.isdigit():
        orbit = loop.published(int(args.orbit))
    else:
        orbit = Orbit.from_file(Path(args.orbit).read_text())[0]
    found = refine(orbit, args.files, station, late=args.late, progress=lambda text: print(text, file=sys.stderr))
    for h in found.heard:
        name = h.recording.path.name
        if h.used:
            print(f"{name}: {abs(h.late):.1f} s {'late' if h.late > 0 else 'early'}, sends on {h.hz / 1e6:.5f} MHz, fits to {h.miss:.0f} Hz", file=sys.stderr)
        else:
            print(f"{name}: not used, {h.why}", file=sys.stderr)
    if not found.ok:
        return 1
    last = max(h.recording.start for h in found.heard if h.used)
    print(f"A day after the last recording this should be good to about {2 * found.unsure(last + 86400):.0f} s."
          + ("" if sum(h.used for h in found.heard) > 1 else " Add a recording of a later pass to do much better."), file=sys.stderr)
    print(found.tle())
    if args.use:
        loop.use(found)
        print("Kept. The next passes use it while it is better than the published orbit.", file=sys.stderr)
    return 0


def told(found, t):
    tomorrow = loop.corrected(found.given, t + 86400) is not found.given
    if tomorrow:
        return "The next passes use the corrected orbit."
    if loop.corrected(found.given, t + 6000) is not found.given:
        return "The next pass uses the corrected orbit. One more recording will make it good for days."
    return "The published orbit is good enough to keep." if abs(found.late(t)) < 5 else "Another recording is needed before that can be used."


def study(p, recorder):
    """After a recorded pass: what was heard, and what it says about the orbit."""
    if recorder.problem or not recorder.path:
        print(f"Not recorded: {recorder.problem or 'the pass was already over'}.", file=sys.stderr)
        return
    print(f"Saved {recorder.path}")
    found = None
    try:
        found = loop.learn(p.signal.norad, p.station)
    except (ValueError, LookupError, OSError) as error:
        print(f"No correction: {error}", file=sys.stderr)
    if found and not found.heard[-1].used:
        print(f"{p.signal.name} did not show its orbit: {found.heard[-1].why}.")
    elif found:
        newest = found.heard[-1]
        t = newest.recording.start + newest.recording.seconds / 2
        print(f"Heard {p.signal.name} on {newest.hz / 1e6:.5f} MHz, {by(found.late(t))} against the published orbit, give or take {2 * found.unsure(t):.0f} s. "
              + told(found, t))
    try:
        frames = loop.read(p, recorder.path, found)
    except (ValueError, OSError) as error:
        print(f"Not read: {error}", file=sys.stderr)
        return
    print(f"Read {len(frames)} frame{'' if len(frames) == 1 else 's'}" + (f", saved to {recorder.path.with_suffix('.kss')}" if frames else "") + ".")
    for f in frames[-5:]:
        print(line(f))
    if frames and loop.described(p.signal.norad):
        try:
            found, path = loop.readings(p.signal.norad, frames)
        except (ValueError, OSError) as error:
            print(f"No readings: {error}", file=sys.stderr)
            return
        tell(found)
        print(f"Added to {path}")
        try:
            health(loop.check(p.signal.norad), newest=True)
        except (ValueError, OSError) as error:
            print(f"Not checked: {error}", file=sys.stderr)


def health(report, newest=False):
    """What stands out in the readings."""
    from .watch import LEAST
    if report.passes <= LEAST:
        print(f"{report.passes} pass{'' if report.passes == 1 else 'es'} of readings so far. Checking them for faults starts after {LEAST}.")
        return
    found = report.now if newest else report.findings
    if not found:
        print("Nothing stands out in this pass." if newest else f"Nothing stands out in {report.judged} passes.")
    elif newest:
        print("This stands out:")
    for f in found:
        print(f"  {f}")


def check(args):
    try:
        from .watch import watch
    except ImportError:
        raise ValueError("Checking readings needs numpy: pip install numpy") from None
    healthy = None
    if args.healthy:
        t = datetime.fromisoformat(args.healthy.replace("Z", "+00:00"))
        healthy = (t if t.tzinfo else t.replace(tzinfo=timezone.utc)).timestamp()
    path = Path(args.readings)
    if args.readings.isdigit() and not path.exists():
        path = loop.home() / "readings" / f"{args.readings}.csv"
        if not path.exists():
            raise ValueError(f"No readings are kept for {args.readings} yet. Save its struct with: pass-margin layout {args.readings} HEADER")
    report = watch(path.read_text(encoding="utf-8"), healthy=healthy)
    if args.json:
        import json
        from dataclasses import asdict
        print(json.dumps({"passes": report.passes, "judged": report.judged, "ignored": report.ignored, "findings": [asdict(f) for f in report.findings]}, indent=1))
    else:
        print(f"{report.passes} passes, {report.fields} readings.")
        health(report)
        if report.ignored:
            print("Not judged: " + ", ".join(report.ignored))
    return 0


def line(f):
    when = datetime.fromtimestamp(f.time, timezone.utc).strftime("%H:%M:%S") if f.time else f"{f.at:7.2f} s"
    return f"  {when}  {f.way:<18} {len(f.data):>4} bytes  " + " ".join(filter(None, [" to ".join(f.calls) if f.calls else "", f.text[:60]]))


def tell(found):
    """The newest value of each field, and what was assumed to get it."""
    newest = found.latest()
    wide = max(len(name) for _, name in newest) if newest else 0
    for kind in dict.fromkeys(r.struct for r in found.rows):
        rows = [r for r in found.rows if r.struct == kind]
        print(f"{kind}, from {len(rows)} frame{'' if len(rows) == 1 else 's'}" + (f". {rows[-1].left} bytes after it are not described" if rows[-1].left else ""))
        for (k, name), f in newest.items():
            if k == kind:
                print(f"  {name:<{wide}}  {f}")
    print(f"Read with the {'highest' if found.order == 'big' else 'lowest'} byte first" + (". " if found.sure else ", which is a guess here: say --order if it is wrong. ") + found.note)


def reasons(left_out):
    for why in dict.fromkeys(left_out.values()):
        print(f"Left out, {why}: " + ", ".join(k for k, v in left_out.items() if v == why))


def on_board(args):
    import shutil
    from .onboard import HEADER, onboard
    if args.cfs:
        from .cfs import add_packet, from_build
        folder = Path(args.folder or ".")
        packet = add_packet(folder, from_build(args.build, args.cfs) if args.build else {Path(h).name: Path(h).read_text(encoding="utf-8", errors="replace") for h in args.header}, args.cfs, args.struct_name, args.only or ())
        print(f"{folder / 'fault_watch'} watches {len(packet.fields)} readings of {packet.name}, {packet.rows} in all, in {packet.memory / 1024:.1f} KB of memory.")
        print(f"Added {len(packet.fields)}: " + ", ".join(packet.fields))
        reasons(packet.left_out)
        if packet.memory > 16384:
            print("For less memory, choose the readings that matter with --only. What is there for this packet is replaced.")
        print("Add fault_watch to your app list and startup script, and send FAULT_WATCH_WAKEUP_MID each second. The other steps are in its README.")
        return 0
    if len(args.header) != 1:
        raise ValueError("Give one header, or say which packet it is for with --cfs")
    path = Path(args.header[0])
    code = onboard(path.read_text(encoding="utf-8", errors="replace"), path.name, args.struct_name, args.only or (), args.target)
    folder = Path(args.folder or path.parent)
    folder.mkdir(parents=True, exist_ok=True)
    (folder / code.file).write_text(code.source, encoding="utf-8")
    shutil.copyfile(HEADER, folder / "watch.h")
    print(f"Wrote {folder / code.file} and {folder / 'watch.h'}. Call {code.name}_watch() once a minute. It takes {code.memory / 1024:.1f} KB of memory.")
    print(f"Watches {len(code.fields)}: " + ", ".join(code.fields))
    reasons(code.left_out)
    if code.memory > 16384 and not args.only:
        print("For less memory, choose the readings that matter with --only.")
    return 0


def layout(args):
    norad = int(args.satellite) if args.satellite.isdigit() else signal(args.satellite).norad
    loop.describe(norad, Path(args.header).read_text(encoding="utf-8", errors="replace"), order=args.order, skip=args.skip, name=args.struct_name, target=args.target)
    print(f"Saved for {norad}. After each recorded pass its frames become readings.")
    return 0


def read_it(args):
    try:
        from .frames import from_kiss, kiss, read_frames
        from .recording import open_recording
    except ImportError:
        raise ValueError("Reading a recording needs numpy: pip install numpy") from None
    frames = from_kiss(Path(args.file).read_bytes()) if args.file.lower().endswith((".kss", ".kiss")) else read_frames(open_recording(args.file, args.rate))
    for f in frames:
        print(line(f))
        if args.hex:
            print("    " + f.data.hex(" "))
    print(f"{len(frames)} frame{'' if len(frames) == 1 else 's'}" + ("." if frames else ". It may use a format this does not know, or be too weak."))
    if args.kiss and frames:
        Path(args.kiss).write_bytes(kiss(frames))
    if args.struct and frames:
        found = read_fields(Path(args.struct).read_text(encoding="utf-8", errors="replace"), frames, args.order, args.skip, args.struct_name, args.target)
        tell(found)
        if args.csv:
            Path(args.csv).write_text(found.csv(), encoding="utf-8", newline="")
    return 0 if frames else 1


def main(argv=None):
    parser = argparse.ArgumentParser(prog="pass-margin", description="What this station can hear next.")
    commands = parser.add_subparsers(dest="command")
    n = commands.add_parser("next", help="list the next passes (the default)")
    n.add_argument("signals", nargs="*", help="ids such as so-50; all of them if left out")
    n.add_argument("--hours", type=float, default=12)
    f = commands.add_parser("track", help="follow the next pass with a rotator, a radio or both")
    f.add_argument("signals", nargs="*")
    f.add_argument("--rotator", metavar="HOST:PORT", help="rotctld, usually localhost:4533")
    f.add_argument("--radio", metavar="HOST:PORT", help="rigctld, usually localhost:4532")
    f.add_argument("--az-range", nargs=2, type=float, default=(0, 360), metavar=("LOW", "HIGH"))
    f.add_argument("--hours", type=float, default=24)
    f.add_argument("--forever", action="store_true", help="go on to the next pass, and the next")
    f.add_argument("--record", nargs="?", const=loop.RECORD, metavar="COMMAND",
                   help="record each pass, correct the orbit from it and read its frames. The command gets {hz}, {seconds} and {file}; left out, it uses rtl_fm")
    f.add_argument("--folder", help="where recordings go")
    m = commands.add_parser("add", help="save a satellite of your own, from its two-line element set")
    m.add_argument("orbit", help="a file with the two lines, such as a launch provider sends")
    m.add_argument("--mhz", type=float, required=True)
    m.add_argument("--mode", default="gfsk", choices=("gfsk", "bpsk", "coded", "fm", "afsk", "lora", "ssb"))
    m.add_argument("--baud", type=float)
    m.add_argument("--watts", type=float, default=1.0)
    m.add_argument("--name")
    h = commands.add_parser("here", help="save this station, from GPS if no position is given")
    h.add_argument("lat", nargs="?", type=float)
    h.add_argument("lon", nargs="?", type=float)
    h.add_argument("--antenna", choices=ANTENNAS)
    h.add_argument("--place", choices=PLACES)
    i = commands.add_parser("identify", help="name the satellite in a recording")
    i.add_argument("file", help="a WAV file, or raw samples such as .cf32")
    i.add_argument("--start", metavar="UTC", help="when it began, such as 2026-12-25T03:10:00, if the file does not say")
    i.add_argument("--mhz", type=float, help="what the receiver was tuned to, if the file does not say")
    i.add_argument("--rate", type=float, help="samples per second, for raw files")
    i.add_argument("--orbits", metavar="FILE", help="CelesTrak CSV or two-line elements from the day of the recording, if it is more than a few days old")
    d = commands.add_parser("read", help="read the data frames in a recording")
    d.add_argument("file", help="WAV with I and Q or a receiver's sound, or raw samples such as .cf32")
    d.add_argument("--rate", type=float, help="samples per second, for raw files that do not say")
    d.add_argument("--hex", action="store_true", help="show every byte")
    d.add_argument("--kiss", metavar="FILE", help="save the frames for other telemetry software")
    d.add_argument("--struct", metavar="HEADER", help="a C header with the struct your satellite sends, to turn the bytes into named values")
    d.add_argument("--csv", metavar="FILE", help="save every value, with --struct")
    k = commands.add_parser("layout", help="save the C struct a satellite sends, so each recorded pass gives readings")
    k.add_argument("satellite", help="a catalog number or a name")
    k.add_argument("header", help="the C header from its flight code")
    o = commands.add_parser("onboard", help="write C code that lets the satellite watch its own readings")
    o.add_argument("header", nargs="*", help="the C header with the struct it sends")
    o.add_argument("--build", metavar="FOLDER", help="with --cfs, where your mission was built, instead of headers")
    o.add_argument("--cfs", metavar="MID", help="add this telemetry packet, such as EPS_HK_TLM_MID, to an app for NASA's cFS")
    o.add_argument("--only", nargs="+", metavar="NAME", help="the readings to watch, such as battery_voltage temp")
    o.add_argument("--struct-name", metavar="NAME", help="use this struct from the header")
    o.add_argument("--target", choices=tuple(TARGETS), default="arm", help="the chip the code runs on (arm)")
    o.add_argument("--folder", help="where to write it (beside the header)")
    for c in (d, k):
        c.add_argument("--order", choices=("little", "big"), help="which byte comes first, if it is worked out wrong")
        c.add_argument("--skip", type=int, metavar="BYTES", help="bytes before the struct, if they are worked out wrong")
        c.add_argument("--struct-name", metavar="NAME", help="use only this struct from the header")
        c.add_argument("--target", choices=tuple(TARGETS), default="arm", help="the chip the code runs on (arm)")
    w = commands.add_parser("check", help="find faults in the readings of many passes, with no limits to set")
    w.add_argument("readings", help="a catalog number, or a CSV with a time column and your readings")
    w.add_argument("--healthy", metavar="UTC", help="the satellite was well until then, so learn only from before it")
    w.add_argument("--json", action="store_true", help="print it for other software")
    r = commands.add_parser("refine", help="correct a satellite's orbit from recordings of its passes, and print it")
    r.add_argument("orbit", help="a catalog number, or a file with the orbit you have now")
    r.add_argument("files", nargs="+", help="recordings of the same satellite; two passes hours apart do far better than one")
    r.add_argument("--late", type=float, default=600, metavar="SECONDS", help="how far early or late to look (600)")
    r.add_argument("--use", action="store_true", help="also use the corrected orbit for the next passes")
    argv = sys.argv[1:] if argv is None else argv
    args = parser.parse_args(argv or ["next"])
    warnings.showwarning = lambda message, *_, **__: print(message, file=sys.stderr)
    try:
        if args.command == "here":
            changes = {k: v for k, v in (("antenna", args.antenna), ("place", args.place)) if v}
            if args.lat is not None and args.lon is None:
                parser.error("give both a latitude and a longitude")
            station = Station(args.lat, args.lon, **changes) if args.lat is not None else Station.here(**changes)
            print(f"Saved {station.lat:.4f}, {station.lon:.4f} to {station.save()}")
            return 0
        if args.command == "add":
            s = loop.add(Path(args.orbit).read_text(), args.mhz, args.mode, args.baud, args.watts, args.name)
            print(f"Saved {s.name}, {s.norad}, on {s.mhz:.4f} MHz. It is now in: pass-margin next")
            return 0
        if args.command == "onboard":
            return on_board(args)
        if args.command == "layout":
            return layout(args)
        if args.command == "read":
            return read_it(args)
        if args.command == "check":
            return check(args)
        station = Station.here()
        if args.command == "identify":
            return name_it(args, station)
        if args.command == "refine":
            return correct(args, station)
        if args.command == "next":
            found = upcoming(station, args.signals, hours=args.hours)
            show(found) if found else print(f"Nothing to hear in the next {args.hours:g} hours.")
            return 0
        rotator = Rotator(args.rotator, tuple(args.az_range)) if args.rotator else None
        radio = Radio(args.radio) if args.radio else None
        after = 0.0
        if args.record:
            try:
                import numpy  # noqa: F401
            except ImportError:
                raise ValueError("Correcting an orbit needs numpy: pip install numpy") from None
        while True:
            found = [p for p in upcoming(station, args.signals, hours=args.hours) if p.start >= after]
            if not found:
                print(f"Nothing to hear in the next {args.hours:g} hours.")
                return 0
            p = found[0]
            show([p])

            def follow():
                track(p, rotator, radio, on_update=lambda s: print(
                    f"\r{s.azimuth:5.1f}° az {s.elevation:4.1f}° el {(p.signal.hz + s.shift) / 1e6:.5f} MHz {s.margin:+5.1f} dB ", end="", flush=True))
                print()
            if args.record:  # a new satellite can be minutes out, so record more around its first passes
                extra = 60 + 2 * p.orbit.unsure if p.orbit.late else 300 if p.signal.norad in loop.mine() else 60
                with loop.Recorder(p, args.record, args.folder, extra) as recorder:
                    follow()
                study(p, recorder)
            else:
                follow()
            after = p.end
            if not args.forever:
                return 0
    except KeyboardInterrupt:
        print()
        return 130
    except (LookupError, ValueError, OSError) as error:
        print(error.args[0] if isinstance(error, LookupError) else error, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
