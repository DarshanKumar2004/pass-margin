"""pass-margin: what this station can hear next, and following it."""
import argparse
import sys
import warnings
from datetime import datetime

from .hamlib import Radio, Rotator, track
from .link import ANTENNAS, PLACES
from .passes import upcoming
from .station import Station


def clock(t):
    return datetime.fromtimestamp(t).strftime("%a %H:%M:%S")


def show(found):
    print(f"{'Rises':<13} {'Signal':<34} {'MHz':>8} {'Highest':>7} {'Heard':>7} {'Margin':>8}")
    for p in found:
        print(f"{clock(p.start):<13} {p.signal.name:<34} {p.signal.mhz:>8.3f} {p.elevation:>6.0f}° "
              f"{int(p.heard // 60):>3}m{int(p.heard % 60):02d}s {p.best:>+5.1f} dB")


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
