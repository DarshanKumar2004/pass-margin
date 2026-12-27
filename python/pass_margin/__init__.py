"""Which satellites a ground station will hear next, and following them."""
from .hamlib import HamlibError, Radio, Rotator, track
from .loop import Recorder, add, corrected, learn, use
from .orbit import Orbit, orbits
from .passes import Pass, Sample, Signal, known, passes, signal, signals, upcoming
from .station import Station, gps



def __getattr__(name):  # these need numpy, which the rest does not
    if name in ("identify", "kiss", "open_recording", "read_frames", "refine"):
        import importlib
        value = getattr(importlib.import_module({"refine": "pass_margin.refine", "read_frames": "pass_margin.frames", "kiss": "pass_margin.frames"}.get(name, "pass_margin.identify")), name)
        globals()[name] = value
        return value
    raise AttributeError(f"module 'pass_margin' has no attribute {name!r}")


__all__ = ["HamlibError", "Orbit", "Pass", "Radio", "Recorder", "Rotator", "Sample", "Signal", "Station",
           "add", "corrected", "gps", "identify", "kiss", "known", "learn", "open_recording", "orbits", "passes", "read_frames", "refine", "signal", "signals", "track", "upcoming", "use"]
