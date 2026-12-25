"""pass-margin: what this station can hear next, and following it."""
import argparse
import sys
import warnings
from datetime import datetime, timezone
from pathlib import Path

from .hamlib import Radio, Rotator, track
from .link import ANTENNAS, PLACES
from .orbit import Orbit, orbits as load
from .passes import upcoming
from .station import Station


def clock(t):
    return datetime.fromtimestamp(t).strftime("%a %H:%M:%S")


def show(found):
    print(f"{'Rises':<13} {'Signal':<34} {'MHz':>8} {'Highest':>7} {'Heard':>7} {'Margin':>8}")
    for p in found:
        print(f"{clock(p.start):<13} {p.signal.name:<34} {p.signal.mhz:>8.3f} {p.elevation:>6.0f}° "
              f"{int(p.heard // 60):>3}m{int(p.heard % 60):02d}s {p.best:>+5.1f} dB")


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
        orbit = next(iter(load([int(args.orbit)]).values()))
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
    return 0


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
    r = commands.add_parser("refine", help="correct a satellite's orbit from recordings of its passes, and print it")
    r.add_argument("orbit", help="a catalog number, or a file with the orbit you have now")
    r.add_argument("files", nargs="+", help="recordings of the same satellite; two passes hours apart do far better than one")
    r.add_argument("--late", type=float, default=600, metavar="SECONDS", help="how far early or late to look (600)")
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
        while True:
            found = [p for p in upcoming(station, args.signals, hours=args.hours) if p.start >= after]
            if not found:
                print(f"Nothing to hear in the next {args.hours:g} hours.")
                return 0
            p = found[0]
            show([p])
            track(p, rotator, radio, on_update=lambda s: print(
                f"\r{s.azimuth:5.1f}° az {s.elevation:4.1f}° el {(p.signal.hz + s.shift) / 1e6:.5f} MHz {s.margin:+5.1f} dB ", end="", flush=True))
            print()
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
