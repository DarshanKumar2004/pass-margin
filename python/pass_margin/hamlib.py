"""Follows a pass with a rotator and a receiver, through Hamlib's rotctld and rigctld. It only receives: it never sets a transmit frequency."""
import socket
import time


class HamlibError(OSError):
    pass


class _Daemon:
    def __init__(self, address, timeout=5.0):
        host, _, port = str(address).rpartition(":")
        self.socket = socket.create_connection((host or "localhost", int(port)), timeout=timeout)
        self.lines = self.socket.makefile("r", encoding="ascii", newline="\n")

    def send(self, command):
        self.socket.sendall((command + "\n").encode("ascii"))
        reply = self.lines.readline().strip()
        if reply != "RPRT 0":
            raise HamlibError(f"Hamlib answered {reply or 'nothing'!r} to {command!r}")

    def close(self):
        self.lines.close()
        self.socket.close()


class Rotator(_Daemon):
    """rotctld. az_range is how far the rotator can turn, such as (0, 450) or (-180, 180)."""

    def __init__(self, address="localhost:4533", az_range=(0, 360), step=1.0):
        low, high = az_range
        if high - low < 360:
            raise ValueError("The azimuth range must cover at least 360 degrees.")
        super().__init__(address)
        self.az_range, self.step, self.last = az_range, step, None

    def plan(self, azimuths):
        """Azimuths for a pass that stay in range, without a turn all the way round if the range allows it."""
        low, high = self.az_range
        path = []
        for a in azimuths:
            path.append(a if not path else path[-1] + (a - path[-1] + 180) % 360 - 180)
        for turn in (0, 360, -360, 720, -720):
            if all(low <= a + turn <= high for a in path):
                return [a + turn for a in path]
        return [low + (a - low) % 360 for a in path]

    def point(self, azimuth, elevation):
        elevation = max(0.0, min(90.0, elevation))
        if self.last and abs(azimuth - self.last[0]) < self.step and abs(elevation - self.last[1]) < self.step:
            return
        self.send(f"P {azimuth:.1f} {elevation:.1f}")
        self.last = azimuth, elevation

    def stop(self):
        self.send("S")


class Radio(_Daemon):
    """rigctld. Sets the receive frequency of the current VFO."""

    def __init__(self, address="localhost:4532", step=None):
        super().__init__(address)
        self.step, self.last = step, None

    def tune(self, hz, step=50.0):
        if self.last is not None and abs(hz - self.last) < (self.step or step):
            return
        self.send(f"F {round(hz)}")
        self.last = hz


def track(p, rotator=None, radio=None, every=1.0, lead=60.0, on_update=None, clock=time.time, sleep=time.sleep):
    """Follows one pass from upcoming() or passes() until it sets. Blocks. Points at the rise lead seconds early."""
    times = [p.start]
    while times[-1] + every < p.end:
        times.append(times[-1] + every)
    times.append(p.end)
    points = [s for s in (p.at(t) for t in times) if s]
    turned = rotator.plan([s.azimuth for s in points]) if rotator else [s.azimuth for s in points]
    fine = 10.0 if p.signal.mode == "ssb" else 50.0
    try:
        while clock() < p.start - lead:
            sleep(min(30.0, p.start - lead - clock()))
        for s, azimuth in zip(points, turned):
            if s.time < clock() - every:  # late, or joined partway: skip to now
                continue
            if rotator:
                rotator.point(azimuth, s.elevation)
            if radio:
                radio.tune(p.signal.hz + s.shift, fine)
            if on_update:
                on_update(s)
            wait = s.time + every - clock()
            if wait > 0:
                sleep(wait)
    finally:
        if rotator:
            rotator.stop()
