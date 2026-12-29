"""Says when a satellite's readings stop looking like they used to.

    report = watch(open("readings.csv").read())
    for f in report.findings: print(f)

Nothing is set by hand, no limits and no labels: each pass is judged against the passes before it. A pass with many samples
is judged by the shape of each reading. Every pass is judged by how the readings fit together, so one sensor that is wrong
stands out from a satellite that is simply warmer.
"""
import csv
import io
import math
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone

import numpy as np

LEAST = 20          # passes to learn from before judging
DENSE = 12          # samples in a pass that make a shape
SURE = 2            # one pass this far over the limit is enough to say so, less needs two of three passes
SETTLED = 20         # passes in a row after which something odd is taken as how it is now
_WHAT = ("level", "level", "level", "level", "level", "range", "noise", "noise", "jump", "noise", "noise", "outliers", "outliers", "stuck", "noise", "wave", "jump")
_SAYS = {"level": ("reads higher than it used to", "reads lower than it used to"), "range": ("moves more than it used to", "moves less than it used to"),
         "noise": ("is noisier than it used to be", "is smoother than it used to be"), "jump": ("jumps in a way it did not before", "changes in smaller steps than before"),
         "outliers": ("spends its time at other values than it used to", "spends its time at other values than it used to"),
         "stuck": ("stands still for longer than it used to", "stands still less than it used to"), "wave": ("goes up and down more often than it used to", "goes up and down less often than it used to")}


@dataclass
class Finding:
    field: str
    kind: str                       # level, range, noise, jump, outliers, stuck, wave, apart, still, state, back or count
    since: float                    # Unix seconds
    until: float
    passes: int                     # how many passes in a row
    size: float                     # 1 is just worth a look, 3 is far out
    text: str
    ongoing: bool = False           # still so in the newest pass
    told: float = 0                 # when it could first be said for sure

    def __str__(self):
        when = f"{datetime.fromtimestamp(self.since, timezone.utc):%Y-%m-%d %H:%M}"
        return f"{when}  {self.field} {self.text}" + (f", for {self.passes} passes" if self.passes > 1 else "") + (", still" if self.ongoing and self.passes > 1 else ", and since then that is taken as normal" if self.passes >= SETTLED and self.kind != "still" else "")


@dataclass
class Report:
    findings: list
    passes: int
    judged: int                     # passes that had enough before them to be judged
    fields: int
    ignored: list = field(default_factory=list)     # fields it can't judge

    @property
    def now(self):
        """What is wrong in the newest pass."""
        return [f for f in self.findings if f.ongoing]


# ---- reading a table

def _time(text):
    text = text.strip()
    if re.fullmatch(r"-?\d+(\.\d*)?", text):
        v = float(text)
        return v / 1000 if v > 1e11 else v
    try:
        t = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    return (t if t.tzinfo else t.replace(tzinfo=timezone.utc)).timestamp()


def table(text):
    """{field: [(time, value)]} from the CSV this package writes, or from any CSV with a time column. Values are numbers, or text for states."""
    rows = list(csv.reader(io.StringIO(text.lstrip("\ufeff")), delimiter=max(",;\t", key=text[:2000].count)))
    if len(rows) < 2:
        raise ValueError("There is nothing in this table")
    head = [h.strip().lower() for h in rows[0]]
    at = next((i for i, h in enumerate(head) if re.search(r"time|date|utc|epoch", h)), None)
    if at is None:
        raise ValueError("The table needs a column with the time")
    out, units, owner = {}, {}, {}
    long = next((i for i, h in enumerate(head) if h in ("field", "channel", "name", "parameter", "sensor")), None)
    value = next((i for i, h in enumerate(head) if h == "value"), None)
    for r in rows[1:]:
        t = _time(r[at]) if at < len(r) else None
        if t is None:
            continue
        if long is not None and value is not None:
            if len(r) > max(long, value):
                name = r[long].strip()
                if "struct" in head:
                    kind = r[head.index("struct")]
                    if owner.setdefault(name, kind) != kind:     # two structs with a field of the same name
                        name = f"{kind}.{name}"
                meaning = r[head.index("meaning")] if "meaning" in head and len(r) > head.index("meaning") else ""
                cells = [(name, meaning if meaning and not meaning.endswith("UTC") else r[value])]
                if "unit" in head and len(r) > head.index("unit"):
                    units[name] = r[head.index("unit")]
        else:
            cells = [(rows[0][i].strip(), v) for i, v in enumerate(r[:len(head)]) if i != at]
        for name, v in cells:
            v = v.strip()
            if not v or v.lower() in ("nan", "null", "none"):
                continue
            try:
                n = float(v)
                if not math.isfinite(n):
                    continue
                v = n
            except ValueError:
                pass
            out.setdefault(name, []).append((t, v))
    if not out:
        raise ValueError("No row in this table has a time that can be read")
    return {k: sorted(v, key=lambda p: p[0]) for k, v in out.items()}, units


def split(times):
    """Where each pass begins. A gap of over 20 minutes parts two passes. Without gaps, 200 samples are taken together."""
    times = np.unique(times)
    starts = times[np.r_[True, np.diff(times) > 1200]]
    if len(starts) < LEAST and len(times) > 200 * LEAST:
        starts = times[::200]
    return starts


# ---- one model for both questions: a row of numbers against the rows before it

def shape(x):
    """What a run of samples looks like, as 17 numbers. The names of them are in _WHAT."""
    d = np.diff(x)
    dd = np.diff(d)
    s = x.std() + 1e-30
    k = max(1, len(x) // 20)
    c = np.r_[0, np.cumsum(x)]
    m = (c[k:] - c[:-k]) / k
    z = (x - x.mean()) / s
    tiny = 1e-12
    a = np.abs(d)

    def peaks(v):
        return ((v[1:-1] > v[:-2]) & (v[1:-1] > v[2:]))
    return np.array([*np.quantile(x, (0, .1, .5, .9, 1)), x.std(), math.log(d.std() + tiny), math.log(dd.std() + tiny), math.log(a.max() + tiny),
                     math.log((d.std() + tiny) / (s + tiny)), math.log((dd.std() + tiny) / (d.std() + tiny)), (z ** 3).mean(), (z ** 4).mean(),
                     (a < tiny).mean(), peaks(x).mean(), peaks(m).sum(), a.max() / (a.mean() + 1e-30)])


class Model:
    """What is usual for rows of numbers, and how each number follows from the others."""
    def __init__(self, a):
        n, k = a.shape
        self.middle = np.median(a, 0)
        self.scale = np.maximum(np.maximum(1.4826 * np.median(np.abs(a - self.middle), 0), .3 * a.std(0)), 1e-12)
        self.mean, self.p = self._fit(self._z(a))
        fold, out = np.arange(n) % 10, np.zeros(n)
        for f in range(10):                                  # each row judged by a model that has not seen it
            if (fold == f).any():
                out[fold == f] = self._far(self._z(a[fold == f]), *self._fit(self._z(a[fold != f])))
        self.usual = np.median(out)
        self.limit = max(1.1 * np.quantile(out, .98), 1.5 * self.usual)

    def _z(self, a):
        return np.clip((a - self.middle) / self.scale, -20, 20)

    def _fit(self, z):
        m = z.mean(0)
        return m, np.linalg.inv((z - m).T @ (z - m) / max(1, len(z) - 1) + .3 * np.eye(z.shape[1]))

    @staticmethod
    def _far(z, m, p):
        return np.sqrt(np.einsum("ij,jk,ik->i", z - m, p, z - m))

    def judge(self, row):
        """(how far out, where 1 is the limit; how odd each number is given the others; what the others say it should be)"""
        z = self._z(row[None])[0]
        far = self._far(z[None], self.mean, self.p)[0]
        pull = self.p @ (z - self.mean)
        own = np.diag(self.p)
        return (far - self.usual) / (self.limit - self.usual), pull / np.sqrt(own), self.middle + self.scale * (z - pull / own)


class Others:
    """How each reading follows from the others, learned from whole passes, each a block with one line for each moment."""
    def __init__(self, blocks):
        a = np.concatenate(blocks)
        some = [np.unique(c) for c in a.T]
        step = np.array([np.diff(c).min() if len(c) > 1 else 0 for c in some])      # the finest step this reading makes
        self.middle, self.scale = a.mean(0), np.maximum(np.maximum(a.std(0), step), 1e-12)
        fold = np.arange(len(blocks)) % 5
        self.w = self._fit(blocks)
        s = np.zeros((len(blocks), 2, a.shape[1]))
        for f in range(5):                                   # each pass judged by a model that has not seen it
            w = self._fit([b for b, g in zip(blocks, fold) if g != f])
            for i in np.flatnonzero(fold == f):
                s[i] = self._sum(blocks[i], w)
        self.usual = np.median(s, 0)
        self.limit = 1.3 * np.abs(s - self.usual).max(0) + .02

    def _fit(self, blocks):
        z = (np.concatenate(blocks) - self.middle) / self.scale
        p = np.linalg.inv(z.T @ z / len(z) + .003 * np.eye(z.shape[1]))
        return p / np.diag(p)                                # z @ this = each reading less what the others make of it

    def _sum(self, block, w):
        r = np.clip((block - self.middle) / self.scale, -20, 20) @ w
        return np.array([r.mean(0), r.std(0)])

    def judge(self, block):
        """(size, where 1 is the limit; which reading; what it reads; what the others make of it; whether it is its noise)"""
        s = self._sum(block, self.w)
        far = (s - self.usual) / self.limit
        far[1] = np.maximum(far[1], 0)
        far = np.abs(far)
        kind, top = np.unravel_index(np.argmax(far), far.shape)
        off = 0.0
        if kind == 0:                                        # one wrong reading also spoils what is made of the others: which one explains it all?
            mark = self.w / self.limit[0]                    # how each reading, one unit off, would show in all of them
            long = np.sqrt((mark ** 2).sum(1))
            match = mark @ ((s[0] - self.usual[0]) / self.limit[0]) / long
            top = np.argmax(np.abs(match))
            off = match[top] / long[top] * self.scale[top]
        reads = float(block[:, top].mean())
        return float(far.max()), int(top), reads, float(reads - off), kind == 1


def _frames(data, fields, starts):
    """For each pass a block of the readings at each moment (at most 60), each reading held until the next. None where one is missing."""
    all_t = np.unique(np.concatenate([[t for t, _ in data[k]] for k in fields]))
    cut = np.searchsorted(all_t, np.r_[starts, np.inf])
    held = []
    for k in fields:
        t, v = np.array([p[0] for p in data[k]]), np.array([p[1] for p in data[k]])
        at = np.searchsorted(t, all_t, "right") - 1
        begin = np.searchsorted(t, np.repeat(starts, np.diff(cut)) if cut[0] == 0 else starts)
        at = np.maximum(at, begin)                           # before its first reading in this pass, that first one
        fine = at < len(t)
        end = np.repeat(np.r_[starts[1:], np.inf], np.diff(cut))
        at = np.minimum(at, len(t) - 1)
        held.append(np.where(fine & (t[at] < end), v[at], np.nan))
    a = np.stack(held, 1)
    for i, j in zip(cut[:-1], cut[1:]):
        b = a[i:j]
        if len(b) > 60:
            b = b[(np.arange(60) * len(b)) // 60]
        yield None if not len(b) or np.isnan(b).any() else b


class _Kept:
    """Passes judged good so far, and a model that is worked out again each time they have grown by a tenth."""
    def __init__(self, model=None):
        self.make = model or (lambda rows: Model(np.array(rows)))
        self.rows, self.model, self.at = [], None, 0

    def add(self, row):
        self.rows.append(row)

    def ready(self):
        n = len(self.rows)
        if n < LEAST:
            return None
        if self.model is None or n >= 1.1 * self.at:
            self.model, self.at = self.make(self.rows[-1000:]), n
        return self.model


def _number(v, unit=""):
    if isinstance(v, str):
        return v
    return (f"{v:.4g}" if abs(v) < 1e4 else f"{v:.0f}") + (f" {unit}" if unit else "")


def _kind(values):
    """What a field is, from all its values: text or a few whole numbers (state), other text (text),
    one that only goes up (up), or a measurement."""
    if any(isinstance(v, str) for v in values):
        return "state" if len(set(values)) <= 12 else "text"
    a = np.array(values)
    some = np.unique(a)
    if len(some) <= 6 and (some == np.round(some)).all():
        return "state"
    d = np.diff(a)
    if (a == np.round(a)).all() and (d > 0).sum() >= 5 and (d < 0).sum() <= .05 * (d != 0).sum() and (len(some) > 20 or (d < 0).sum() == 0):
        return "up"
    return "measure"


def watch(data, units=None, since=None, healthy=None):
    """Judges each pass against the ones before it. data is CSV text, or {field: [(time, value)]}. since leaves out what came before that Unix time.
    healthy = a Unix time up to which the satellite is known to have been well: it learns from all of that, and from nothing after it."""
    if isinstance(data, str):
        data, units = table(data)
    units = units or {}
    if since is not None:
        data = {k: [p for p in v if p[0] >= since] for k, v in data.items()}
    data = {k: v for k, v in data.items() if v}
    if not data:
        raise ValueError("There are no readings")
    starts = split(np.concatenate([[t for t, _ in v] for v in data.values()]))
    kinds = {k: _kind([v for _, v in p]) for k, p in data.items()}
    n = len(starts)
    parts = {}                                               # field: a list of the samples of each pass
    for k, p in data.items():
        t = np.array([q[0] for q in p])
        cut = np.searchsorted(t, np.r_[starts, np.inf])
        parts[k] = [[v for _, v in p[a:b]] for a, b in zip(cut[:-1], cut[1:])]
    free = 0 if healthy is None else max(LEAST, int(np.searchsorted(starts, healthy)))      # passes taken as good
    marks = []                                               # (pass, field, kind, size, text)

    for k, kind in kinds.items():
        if kind == "state":
            seen, passes = set(), 0
            for i, vs in enumerate(parts[k]):
                new = [v for v in dict.fromkeys(vs) if v not in seen]
                if new and passes >= LEAST and not isinstance(before, str) and new == [before + 1] and new[0] > max(seen):
                    marks.append((i, k, "count", .5, f"went up from {_number(before)} to {_number(new[0])}"))
                elif new and passes >= LEAST:
                    was = _number(before, units.get(k, ""))
                    marks.append((i, k, "state", 2.0, f"is {_number(new[0], units.get(k, ''))} for the first time, it was {was}"))
                seen.update(vs)
                if vs:
                    before, passes = vs[-1], passes + 1
        elif kind == "up":
            last, steps = None, np.abs(np.diff([v for _, v in data[k]]))
            least = 3 * np.median(steps[steps > 0])          # frames in the wrong order are no restart
            for i, vs in enumerate(parts[k]):
                for v in vs:
                    if last is not None and (v < last - least or v < last / 2):
                        marks.append((i, k, "back", 1.5, f"went back from {_number(last)} to {_number(v)}, as after a restart"))
                    last = v
        elif kind == "measure":                              # one that moved in every pass and has stopped
            moved, still = [], []
            for i, vs in enumerate(parts[k]):
                if len(vs) < 3:
                    continue
                stuck = min(vs) == max(vs)
                still = still + [i] if stuck else []
                if len(still) >= 3 and len(moved) >= LEAST and np.mean(moved) > .95:
                    text = f"has stood still at {_number(float(vs[0]), units.get(k, ''))}"
                    marks += [(j, k, "still", .5, text) for j in (still[:2] if len(still) == 3 else ())] + [(i, k, "still", 2 + len(still) / 4, text)]
                else:
                    moved.append(not stuck)

    measures = [k for k, kind in kinds.items() if kind == "measure"]
    # -- the shape of each reading, where a pass has enough samples
    dense = [k for k in measures if np.median([len(v) for v in parts[k] if v]) >= DENSE]
    for k in dense:
        kept, run = _Kept(), []
        for i, vs in enumerate(parts[k]):
            if len(vs) < DENSE:
                continue
            row = shape(np.array(vs))
            model, size = kept.ready() if i >= free else None, 0
            if model:
                size, apart, _ = model.judge(row)
                if size > 1:
                    top = int(np.argmax(np.abs(apart)))
                    marks.append((i, k, _WHAT[top], size, _SAYS[_WHAT[top]][int(apart[top] < 0)]))
            _keep(kept, run, row, size, free and i >= free)
    # -- how the readings fit together
    fit = [k for k in measures if sum(bool(v) for v in parts[k]) >= .8 * n]
    if fit:
        kept, run = _Kept(Others), []
        for i, rows in enumerate(_frames(data, fit, starts)):
            if rows is None:
                continue
            model, size = kept.ready() if i >= free else None, 0
            if model:
                size, top, reads, should, noisy = model.judge(rows)
                if size > 1:
                    u = units.get(fit[top], "")
                    who = "the other readings point" if len(fit) > 1 else "earlier passes point"
                    marks.append((i, fit[top], "apart", size, "jumps about more than the other readings explain" if noisy else
                                  f"reads {_number(reads, u)}, where {who} to about {_number(should, u)}"))
            _keep(kept, run, rows, size, free and i >= free)
    return Report(_join(marks, starts, data, n), n, max(0, n - LEAST), len(data), [k for k in kinds if kinds[k] == "text" or kinds[k] == "measure" and k not in dense and k not in fit])


def _keep(kept, run, row, size, closed):
    """Odd passes teach nothing, until there are so many in a row that this is how it is now. A single one just over the limit was chance."""
    if closed:
        return
    if size <= 1:
        if len(run) == 1 and run[0][1] < SURE:
            kept.add(run[0][0])
        run.clear()
        kept.add(row)
        return
    run.append((row, size))
    if len(run) == SETTLED:
        for r, _ in run:
            kept.add(r)
        kept.at = 0
        run.clear()


def _sure(f):
    return f.passes > 1 and f.kind != "still" or f.size >= SURE or f.kind in ("state", "back", "count")


def _join(marks, starts, data, n):
    """One finding for each stretch of passes in which the same reading is odd."""
    out = []
    last = max(v[-1][0] for v in data.values())
    for name in dict.fromkeys(m[1] for m in marks):
        for group in ({"state"}, {"back"}, {"count"}, {"still"}, {"apart"}, set(_SAYS)):
            open_ = None
            for i, _, kind, size, text in sorted((m for m in marks if m[1] == name and m[2] in group), key=lambda m: m[0]):
                end = float(starts[i + 1]) if i + 1 < n else last
                if open_ and i - open_[1] <= 2 and kind not in ("state", "back", "count"):
                    f = open_[0]
                    f.until, f.passes = end, f.passes + 1
                    if size > f.size:
                        f.size, f.text, f.kind = size, text, kind
                    open_ = f, i
                else:
                    f = Finding(name, kind, float(starts[i]), end, 1, size, text)
                    out.append(f)
                    open_ = f, i
                f.ongoing = i == n - 1
                if not f.told and _sure(f):
                    f.told = float(starts[i])
    return sorted((f for f in out if f.told), key=lambda f: (f.since, -f.size))
