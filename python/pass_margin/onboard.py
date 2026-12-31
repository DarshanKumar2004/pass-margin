"""Writes the C code that lets a satellite watch its own readings, from the struct in its flight code.

    code = onboard(open("beacon.h").read(), "beacon.h")
    code.source        # beacon_watch.h, which goes beside watch.h
"""
import fnmatch
import math
import re
from dataclasses import dataclass
from pathlib import Path

from .fields import _HIDDEN, _TIME, _index, LayoutError, structs

HEADER = Path(__file__).with_name("watch.h")                 # the same file as onboard/watch.h


@dataclass
class Code:
    name: str                       # of the struct, without _t
    source: str
    fields: list                    # what is watched
    left_out: dict                  # {name: why}
    memory: int                     # bytes of a watch_t with both copies

    @property
    def file(self):
        return f"{self.name}_watch.h"


def _walk(t, path=""):
    """(name, member, type) of every single value in a struct."""
    for m in t.members:
        name = f"{path}.{m.name}" if path and m.name else m.name or path
        if _HIDDEN.match(m.name or ""):
            continue
        if m.type.kind == "n":
            yield name or "union", m, "it is a union, so it is not always the same reading"
            continue
        if m.type.kind == "c" or (m.dims and m.dims[0] == 0) or (m.type.kind == "u" and m.type.size == 1 and math.prod(m.dims) > 16):
            yield name, m, "text or bytes"
            continue
        for i in range(math.prod(m.dims)):
            called = name + _index(i, m.dims)
            if m.type.kind == "s":
                yield from _walk(m.type, called)
                continue
            why = ""
            if m.scale.must is not None:
                why = "always the same"
            elif m.type.names:
                why = "a state, not a measurement"
            elif m.type.kind == "b" or m.bits == 1:
                why = "on or off, not a measurement"
            elif m.type.kind in "ui" and (m.type.size == 8 or m.type.size >= 4 and _TIME.search(m.name)):
                why = "a time or a long counter"
            yield called, m, why


def choose(found, only):
    """({name: member}, {name: why}) of what to watch and what is left out, from (name, member, why) of every value."""
    chosen, left = {}, {}
    for called, member, why in found:
        plain = re.sub(r"\[\d+\]", "", called)
        asked = any(p in (called, plain) or fnmatch.fnmatchcase(plain, p) or plain.startswith(p + ".") for p in only)
        if only and not asked:
            left[called] = "not asked for"
        elif why and (called not in only and plain not in only or why.startswith(("text", "it is a union"))):
            left[called] = why
        else:
            chosen[called] = member
    return chosen, left


def memory(k):
    """Bytes of a watch_t for k readings."""
    state = -(-(34 + k) // 4) * 4 + 4 * (k * (k + 1) // 2 + k * k + 21 * k)
    return 2 * (state + 4) + 12


def onboard(header, include=None, name=None, only=(), target="arm"):
    """The Code for the struct in a C header. only = names to watch, where temp is all of temp[0], temp[1] and so on, and * stands for anything."""
    found = [t for t in structs(header, target) if name in (None, t.name)]
    if not found:
        raise LayoutError(f"There is no struct {name} in this")
    if len(found) > 1:
        raise LayoutError("Say which struct with --struct-name: " + ", ".join(t.name for t in found))
    t = found[0]
    chosen, left = choose(_walk(t), only)
    fields = list(chosen)
    if len(fields) < 2:
        raise LayoutError("This needs at least two measurements, to judge one by the other")
    short = re.sub(r"_t$", "", t.name)
    lines = ",\n".join(f"        (float)b->{f}" for f in fields)
    names = ",\n".join(f'    "{f}"' for f in fields)
    k = len(fields)
    source = f'''/* Watches the readings in {t.name}. Written by: pass-margin onboard
 *
 *     static watch_t watch;                            // zeros, or memory that outlives a reset
 *     watch_event_t e;
 *     if ({short}_watch(&watch, &{short}, &e))         // at a steady pace, such as once a minute
 *         ...                                          // {short}_watch_names[e.field] is wrong
 *
 * Values are as in the struct, before any scale. Put e.field in your beacon, and the ground knows between passes.
 */
#ifndef {short.upper()}_WATCH_H
#define {short.upper()}_WATCH_H
{f'#include "{include}"' if include else f"/* include the header with {t.name} before this one */"}
#define WATCH_FIELDS {k}
#include "watch.h"

static const char *const {short}_watch_names[WATCH_FIELDS] = {{
{names}
}};

/* Returns 1 and fills e while something is wrong. */
static inline int {short}_watch(watch_t *w, const {t.name} *b, watch_event_t *e) {{
    const float x[WATCH_FIELDS] = {{
{lines}
    }};
    return watch_step(w, x, e);
}}
#endif
'''
    return Code(short, source, fields, left, memory(k))
