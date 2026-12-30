"""Which satellites a ground station will hear next, and following them."""
from .hamlib import HamlibError, Radio, Rotator, track
from .fields import read_fields, structs
from .loop import Recorder, add, check, corrected, describe, learn, readings, use
from .onboard import onboard
from .orbit import Orbit, orbits
from .passes import Pass, Sample, Signal, known, passes, signal, signals, upcoming
from .station import Station, gps


def __getattr__(name):  # these need numpy, which the rest does not
    if name in ("identify", "kiss", "open_recording", "read_frames", "refine", "watch"):
        import importlib
        value = getattr(importlib.import_module({"refine": "pass_margin.refine", "watch": "pass_margin.watch", "read_frames": "pass_margin.frames", "kiss": "pass_margin.frames"}.get(name, "pass_margin.identify")), name)
        globals()[name] = value
        return value
    raise AttributeError(f"module 'pass_margin' has no attribute {name!r}")


__all__ = ["HamlibError", "Orbit", "Pass", "Radio", "Recorder", "Rotator", "Sample", "Signal", "Station",
           "add", "check", "corrected", "describe", "gps", "identify", "kiss", "known", "learn", "onboard", "open_recording", "orbits", "passes", "read_fields", "read_frames", "readings", "refine", "signal", "signals", "structs", "track", "upcoming", "use", "watch"]
