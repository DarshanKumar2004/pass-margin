"""Turns the bytes of a frame into named readings, with the C struct from the satellite's own flight code as the description.

    found = read_fields(open("beacon.h").read(), read_frames("pass.wav"))

It follows the layout rules of the C compiler: padding, packing, bit fields, unions, enums and #define. Where the struct
starts in the frame and which byte comes first are worked out from the frames, unless they are given.
"""
import ast
import csv
import io
import math
import re
import struct as _struct
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Optional

# name: (kind, bytes)
_FIXED = {f"{u}int{n}_t": ("u" if u else "i", n // 8) for u in ("u", "") for n in (8, 16, 32, 64)}
_FIXED.update({f"{u}int_{w}{n}_t": ("u" if u else "i", n // 8) for u in ("u", "") for w in ("least", "fast") for n in (8, 64)})
_FIXED.update({f"{u}int{n}": ("u" if u else "i", n // 8) for u in ("u", "") for n in (8, 16, 32, 64)})   # as in NASA's cFS
_FIXED.update({"u8": ("u", 1), "u16": ("u", 2), "u32": ("u", 4), "u64": ("u", 8), "s8": ("i", 1), "s16": ("i", 2), "s32": ("i", 4), "s64": ("i", 8),
               "bool": ("b", 1), "_Bool": ("b", 1), "float": ("f", 4), "float32_t": ("f", 4), "float64_t": ("f", 8), "byte": ("u", 1)})
# What the chip decides: bytes in int, long and double, the widest alignment, and if an enum takes as few bytes as it can
TARGETS = {"arm": (4, 4, 8, 8, True), "esp32": (4, 4, 8, 8, False), "msp430": (2, 4, 8, 2, False), "avr": (2, 4, 4, 1, False)}
_WORDS = {"char", "short", "int", "long", "signed", "unsigned", "double"}
_IGNORE = {"const", "volatile", "extern", "static", "register", "inline", "__extension__", "alignas", "_Alignas"}
_HIDDEN = re.compile(r"^_*(pad|padding|reserved|rsvd|unused|spare|dummy)_*\d*$", re.I)
_TIME = re.compile(r"(^|_)(unix|epoch|time|timestamp|utc|clock|date)(_|$)", re.I)

_UNITS = ("V|mV|uV|µV|A|mA|uA|µA|W|mW|uW|µW|J|Wh|mWh|Ah|mAh|Hz|kHz|MHz|dB|dBm|°C|C|degC|deg C|K|mK|°F|F|degF|%|percent|s|sec|seconds|ms|us|µs|min|minutes|h|hours|"
          "deg|degrees|°|rad|mrad|deg/s|dps|°/s|mdps|rad/s|rpm|T|mT|uT|µT|nT|G|mG|gauss|g|m/s|m/s2|m/s\\^2|km|m|cm|mm|Pa|hPa|kPa|bar|mbar|lux|lx|ohm|kohm|Ω|bytes|bps|bit/s|counts|km/s")
_NUM = r"[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?"
_NOTE = re.compile(
    rf"^(?:(?P<by>[*x×/]|times\b)\s*(?P<k>{_NUM}(?:\s*/\s*{_NUM})?))?\s*(?:(?P<sign>[+-])\s*(?P<add>\d+\.?\d*|\.\d+))?\s*(?:\[?\s*(?P<unit>{_UNITS})\s*\]?)?$")
_PER = re.compile(rf"^(?P<k>{_NUM}(?:\s*/\s*{_NUM})?)\s*\[?(?P<unit>{_UNITS})?\]?\s*(?P<per>(?:per|/)\s*(?:bit|lsb|count|step|tick|digit))?\s*(?:(?P<sign>[+-])\s*(?P<add>\d+\.?\d*|\.\d+))?$", re.I)
_CLEAN = {"degC": "°C", "deg C": "°C", "C": "°C", "degF": "°F", "F": "°F", "deg/s": "°/s", "dps": "°/s", "deg": "°", "degrees": "°", "percent": "%",
          "sec": "s", "seconds": "s", "minutes": "min", "hours": "h", "uV": "µV", "uA": "µA", "uW": "µW", "uT": "µT", "us": "µs"}


class LayoutError(ValueError):
    pass


@dataclass
class Scale:
    """What a comment beside a field says about it: value = raw * k + add, in unit. must is a value it always has."""
    k: float = 1.0
    add: float = 0.0
    unit: str = ""
    must: Optional[int] = None


def _ratio(text):
    a, _, b = text.partition("/")
    return float(a) / (float(b) or math.inf) if b else float(a)


def scale(comment):
    """The scale in a comment such as "mV", "0.1 degC", "/ 20 + 3 V", "bus voltage [mV]" or "= 0x01". Other comments say nothing."""
    text = " ".join(re.sub(r"^\s*(//[/!]?|/\*[*!]?)<?|\*/\s*$", "", comment).split()).rstrip(".;,")
    m = re.match(r"^=\s*(0[xX][0-9a-fA-F]+|-?\d+)\b", text)
    if m:
        return Scale(must=int(m[1], 0))
    parts = [text, *re.findall(r"[\[(]([^\[\]()]*)[\])]", text), *re.findall(r"\bin (.*)$", text), *re.split(r"[,;:]", text)[::-1]]
    for i, part in enumerate(parts):
        found = _scale(part.strip())
        if found and (not i or found.unit):
            return found
    return Scale()


def _scale(text):
    text = re.sub(r"^(raw|value|val)\s*(?=[*x×/+-])", "", text)
    m = _NOTE.match(text)
    if m and text:
        if not (m["by"] or m["unit"]):
            return None
        k = _ratio(m["k"]) if m["k"] else 1.0
        k = 1 / k if m["by"] == "/" and k else k
    else:
        m = _PER.match(text)
        if not m or not (m["unit"] or m["per"]):
            return None
        k = _ratio(m["k"])
        if not (m["per"] or 0 < abs(k) < 1):  # "3.3 V" beside a field is what it should read, not a scale
            return None
    if not k:
        return None
    unit = m["unit"] or ""
    return Scale(k, float(m["add"] or 0) * (-1 if m["sign"] == "-" else 1), _CLEAN.get(unit, unit))


# ---- the C header

@dataclass
class Type:
    kind: str                       # u, i, f, b (true or false), c (character), s (struct), n (union)
    size: int
    align: int
    names: dict = field(default_factory=dict)      # of an enum
    members: list = field(default_factory=list)
    name: str = ""
    packed: bool = False
    open: int = 0                   # bytes of one item of an array with no length at the end


@dataclass
class Member:
    name: str
    type: Type
    at: int                         # bits from the start of the struct
    dims: tuple = ()
    bits: int = 0
    scale: Scale = field(default_factory=Scale)


_TOKEN = re.compile(r"""\s+|(?P<note>//[^\n]*|/\*.*?\*/)|(?P<text>"(?:\\.|[^"\\])*")|(?P<char>'(?:\\.|[^'\\])')
    |(?P<num>0[xX][0-9a-fA-F]+[uUlL]*|0[bB][01]+[uUlL]*|(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?[uUlLfF]*)|(?P<word>[A-Za-z_]\w*)|(?P<op><<|>>|\[\[|\]\]|<=|>=|==|!=|&&|\|\||::|.)""", re.X | re.S)


def _tokens(text, line=1):
    out = []
    for m in _TOKEN.finditer(text):
        if m.lastgroup:
            out.append((m.lastgroup, m[0], line + text.count("\n", 0, m.start())))
    return out


def _number(text):
    text = text.rstrip("uUlL")
    if text[:2] in ("0x", "0X", "0b", "0B"):
        return int(text, 0)
    if re.fullmatch(r"0[0-7]+", text):
        return int(text, 8)
    if not text.isdigit():
        raise LayoutError(f"{text} is not a whole number")
    return int(text)


class _Header:
    def __init__(self, text, target, packed, other_enums, lenient=False):
        if target not in TARGETS:
            raise LayoutError(f"Target {target} is not one of {', '.join(TARGETS)}")
        self.int, self.long, self.double, self.most, short = TARGETS[target]
        self.short = short != other_enums
        self.types, self.tags, self.consts, self.macros = {}, {}, {}, {}
        self.found, self.used, self.pack, self.stack, self.force = [], set(), 0, [], packed
        self.all = self._directives(text)
        self.i = 0
        self.left_out = []                                   # why, for what could not be read, if lenient
        while self.i < len(self.all):
            at = self.i
            try:
                self._top()
            except LayoutError as e:
                if not lenient:
                    raise
                self.left_out.append(str(e))
                self.i = at
                self._skip()

    # -- the preprocessor, as far as a header needs it
    def _directives(self, text):
        text = re.sub(r"\\\r?\n", " ", text.replace("\r\n", "\n"))
        out, live, plain, start = [], [], [], 1
        lines = text.split("\n")
        inside = False                                       # a comment that runs over several lines

        def flush(upto):
            nonlocal plain
            if plain:
                out.extend(self._expand(_tokens("\n".join(plain), upto - len(plain))))
            plain = []
        for n, one in enumerate(lines, start):
            m = None if inside else re.match(r"\s*#\s*(\w+)\s*(.*)", one)
            bare = re.sub(r"//.*|\"(?:\\.|[^\"\\])*\"", "", one) if not inside else one
            inside = bare.rfind("/*") > bare.rfind("*/") or (inside and "*/" not in bare)
            if not m:
                on = all(x[0] for x in live)
                if on:
                    plain.append(one)
                else:
                    flush(n)
                continue
            flush(n)
            word, rest = m[1], re.sub(r"//.*|/\*.*?(\*/|$)", "", m[2]).strip()
            if word in ("if", "ifdef", "ifndef"):
                yes = self._true(rest) if word == "if" else (rest.split()[0] in self.macros if rest else False) == (word == "ifdef")
                live.append([yes, yes])
            elif word in ("elif", "else") and live:
                yes = not live[-1][1] and (word == "else" or self._true(rest))
                live[-1] = [yes, live[-1][1] or yes]
            elif word == "endif" and live:
                live.pop()
            elif not all(x[0] for x in live):
                continue
            elif word == "define":
                d = re.match(r"(\w+)(\()?\s*(.*)", rest)
                if d and not d[2]:                           # one with arguments cannot size a field
                    self.macros[d[1]] = [t for t in _tokens(d[3], n) if t[0] != "note"]
            elif word == "undef":
                self.macros.pop(rest, None)
            elif word == "pragma" and rest.startswith("pack"):
                out.append(("pack", re.sub(r"\s", "", rest[4:]), n))
        flush(len(lines) + start)
        return out

    def _expand(self, tokens, within=()):
        out = []
        for t in tokens:
            if t[0] == "word" and t[1] in self.macros and t[1] not in within:
                out += [(k, v, t[2]) for k, v, _ in self._expand(self.macros[t[1]], (*within, t[1]))]
            else:
                out.append(t)
        return out

    def _true(self, text):
        text = re.sub(r"\bdefined\s*(?:\(\s*(\w+)\s*\)|(\w+))", lambda m: str(int((m[1] or m[2]) in self.macros)), text)
        try:
            return bool(self._value([t for t in self._expand(_tokens(text)) if t[0] != "note"], unknown=0))
        except LayoutError:
            return False

    def _value(self, tokens, unknown=None):
        """A constant expression. Only numbers and operators reach the evaluator."""
        words = []
        for kind, v, line in tokens:
            if kind == "num":
                words.append(str(_number(v)))
            elif kind == "char":
                words.append(str(ord(ast.literal_eval(v))))
            elif kind == "word" and v in self.consts:
                words.append(str(self.consts[v]))
            elif kind == "word" and unknown is not None:
                words.append(str(unknown))
            elif kind == "op" and v in ("+", "-", "*", "/", "%", "(", ")", "<<", ">>", "&", "|", "^", "~", "<", ">", "<=", ">=", "==", "!="):
                words.append("//" if v == "/" else v)
            elif kind == "op" and v in ("&&", "||", "!"):
                words.append({"&&": " and ", "||": " or ", "!": " not "}[v])
            else:
                raise LayoutError(f"Line {line}: {v} is not defined here")
        try:
            return int(_work(ast.parse(" ".join(words).strip(), mode="eval").body))
        except (SyntaxError, ZeroDivisionError, OverflowError, RecursionError):
            raise LayoutError(f"Line {tokens[0][2] if tokens else '?'}: cannot work out {' '.join(t[1] for t in tokens)}") from None

    # -- reading tokens
    def _skip_notes(self):
        while self.i < len(self.all) and self.all[self.i][0] in ("note", "pack"):
            if self.all[self.i][0] == "pack":
                self._pragma(self.all[self.i][1])
            self.i += 1

    def _look(self):
        self._skip_notes()
        return self.all[self.i][1] if self.i < len(self.all) else ""

    def _next(self):
        v = self._look()
        if not v:
            raise LayoutError("The header ends in the middle of a struct")
        self.i += 1
        return v

    def _line(self):
        return self.all[min(self.i, len(self.all) - 1)][2] if self.all else 0

    def _need(self, what):
        got = self._next()
        if got != what:
            self.i -= 1
            raise LayoutError(f"Line {self._line()}: expected {what} but found {got}")

    def _pragma(self, text):
        inner = text.strip("()").split(",") if text.strip("()") else []
        if inner[:1] == ["push"]:
            self.stack.append(self.pack)
            inner = inner[1:]
        elif inner[:1] == ["pop"]:
            self.pack = self.stack.pop() if self.stack else 0
            return
        elif not inner:
            self.pack = 0
        for v in inner:
            if v.isdigit():
                self.pack = int(v)

    def _until(self, *ends):
        out, deep = [], 0
        while deep or self._look() not in ends:
            v = self._next()
            deep += (v in "([{") - (v in ")]}") if len(v) == 1 else 0
            out.append(self.all[self.i - 1])
        return out

    def _attributes(self):
        """Reads __attribute__((...)) and the like, and says (packed, aligned)."""
        packed, aligned = False, 0
        while True:
            v = self._look()
            if v in ("__attribute__", "__attribute", "__declspec"):
                self._next()
                self._need("(")
                inside = self._until(")")
                self._need(")")
                words = [t[1].strip("_") for t in inside]
                packed |= "packed" in words
                if "aligned" in words:
                    at = words.index("aligned")
                    deep, value = 0, []
                    for t in inside[at + 1:]:
                        deep += (t[1] == "(") - (t[1] == ")")
                        value.append(t)
                        if not deep:
                            break
                    aligned = self._value(value) if len(value) > 2 else 8
            elif v in ("__packed", "__packed__", "PACKED", "PACKED_STRUCT", "_PACKED", "__PACKED"):
                self._next()
                packed = True
            elif v == "[[":
                self._next()
                packed |= any(t[1] == "packed" for t in self._until("]]"))
                self._need("]]")
            else:
                return packed, aligned

    def _top(self):
        v = self._look()
        if not v:
            self.i = len(self.all)
            return
        if v in (";", "}"):
            self.i += 1
            return
        if v == "typedef":
            self._next()
            self._declaration(self._typedef)
        elif v in ("struct", "union", "enum", "class") or v.startswith("__attribute"):
            keep = self.i
            try:
                self._declaration(None)
            except LayoutError:
                if any(t[1] == "{" for t in self.all[keep: self.i]) and v in ("struct", "union", "enum"):
                    raise
                self.i = keep
                self._skip()
        else:
            self._skip()

    def _skip(self):
        """Past something that is not a type: a function, a variable, extern "C" {."""
        if self._look() == "extern":
            self._next()
            if self._look().startswith('"'):
                self._next()
                if self._look() == "{":
                    self._next()
                return
        while self._look():
            v = self._next()
            if v == ";":
                return
            if v == "{":
                self._until("}")
                self._need("}")
                if self._look() != ";":
                    return

    def _typedef(self, name, type_, dims, *_):
        if dims is None:
            self.types[name] = None                          # a pointer or a function, which no frame can hold
            return
        if type_.kind in "sn" and not type_.name:
            type_.name = name
        self.types[name] = (type_, dims)

    def _declaration(self, each):
        """A type and the names that follow it, up to the semicolon."""
        type_, dims, line = self._type()
        packed, _ = self._attributes()
        if packed and type_.kind in "sn" and not type_.packed:
            self._layout(type_, True, 0)
        if each and self._look() == ";" and type_.kind in "sn" and not type_.name:
            each("", type_, dims, None, False, 0, line)      # its members belong to the struct around it
        while self._look() != ";":
            name, more, bits = self._declarator()
            packed, aligned = self._attributes()
            if packed and type_.kind in "sn" and not type_.packed:
                self._layout(type_, True, 0)
            if type_.kind in "sn" and not type_.name and not each:
                type_.name = name
            if each:
                each(name, type_, None if more is None or dims is None else (*more, *dims), bits, packed, aligned, line)
            if self._look() == "=":
                self._until(",", ";")
            if self._look() != ",":
                break
            self._next()
        self._need(";")

    def _declarator(self):
        pointer = False
        while self._look() in ("*", "const", "volatile"):
            pointer |= self._next() == "*"
        if self._look() == "(":                              # a pointer to a function
            self._until(";", ",")
            return "", None, 0
        name = self._next() if self._look() not in (":", ";", ",") else ""
        if name and not re.match(r"[A-Za-z_]", name):
            self.i -= 1
            raise LayoutError(f"Line {self._line()}: expected a name but found {name}")
        dims, bits = [], None
        while self._look() == "[":
            self._next()
            inside = self._until("]")
            self._need("]")
            dims.append(self._value(inside) if inside else 0)
            if dims[-1] < 0 or dims[-1] > 65536:
                raise LayoutError(f"Line {self._line()}: {name} has {dims[-1]} items")
        if self._look() == "(":                              # a function
            self._until(";", ",", "{")
            pointer = True
        if self._look() == ":":
            self._next()
            bits = self._value(self._until(",", ";", "__attribute__"))
        return name, None if pointer else tuple(dims), bits

    def _type(self):
        words = []
        while True:
            packed, _ = self._attributes()
            v = self._look()
            line = self._line()
            if v in _IGNORE:
                self._next()
                if v in ("alignas", "_Alignas"):
                    raise LayoutError(f"Line {line}: {v} is not supported")
            elif v in ("struct", "union", "class") and not words:
                self._next()
                return self._struct("n" if v == "union" else "s", packed), (), line
            elif v == "enum" and not words:
                self._next()
                return self._enum(packed), (), line
            elif v in _WORDS:
                words.append(self._next())
            elif words:
                break
            elif v == "void":
                self._next()
                return Type("v", 0, 1), None, line
            elif v in self.types:
                self._next()
                if self.types[v] is None:
                    return Type("v", 0, 1), None, line
                return (*self.types[v], line)
            elif v in _FIXED:
                self._next()
                return self._basic(*_FIXED[v]), (), line
            elif v in ("size_t", "uintptr_t", "time_t"):
                self._next()
                return self._basic("i" if v == "time_t" else "u", self.long if v == "time_t" else self.int), (), line
            else:
                raise LayoutError(f"Line {line}: the type {v} is not defined here. Paste its definition too")
        if "double" in words:
            return self._basic("f", self.double), (), line
        if "char" in words:
            return self._basic("u" if "unsigned" in words else "i" if "signed" in words else "c", 1), (), line
        size = 2 if "short" in words else 8 if words.count("long") > 1 else self.long if "long" in words else self.int
        return self._basic("u" if "unsigned" in words else "i", size), (), line

    def _basic(self, kind, size):
        return Type(kind, size, min(size, self.most))

    def _enum(self, packed):
        packed |= self._attributes()[0]
        if self._look() in ("class", "struct"):
            self._next()
        tag = self._next() if self._look() not in ("{", ":") else ""
        base = None
        if self._look() == ":":
            self._next()
            base = self._type()[0]
        if self._look() != "{":
            if tag in self.tags:
                return self.tags[tag]
            raise LayoutError(f"Line {self._line()}: enum {tag} is not defined here. Paste its definition too")
        self._next()
        names, value = {}, 0
        while self._look() != "}":
            name = self._next()
            if self._look() == "=":
                self._next()
                value = self._value(self._until(",", "}"))
            names.setdefault(value, name)
            self.consts[name] = value
            value += 1
            if self._look() == ",":
                self._next()
        self._need("}")
        packed |= self._attributes()[0]
        low, high = min(names, default=0), max(names, default=0)
        size = self.int if not (packed or self.short) else next(n for n in (1, 2, 4, 8) if (high < 1 << 8 * n if low >= 0 else -(1 << 8 * n - 1) <= low and high < 1 << 8 * n - 1))
        b = base or self._basic("i" if low < 0 else "u", size)
        type_ = Type(b.kind, b.size, b.align, names)
        if tag:
            self.tags[tag] = type_
            self.types.setdefault(tag, (type_, ()))
        return type_

    def _struct(self, kind, packed):
        more, aligned = self._attributes()
        packed |= more
        tag = self._next() if self._look() != "{" else ""
        more, also = self._attributes()
        packed, aligned = packed | more, max(aligned, also)
        if self._look() != "{":
            if tag in self.tags:
                return self.tags[tag]
            if self._look() == "*" or self._look() == ";" or re.match(r"[A-Za-z_]", self._look() or "-"):
                return self.tags.setdefault(tag, Type(kind, 0, 1, name=tag))
            raise LayoutError(f"Line {self._line()}: struct {tag} is not defined here. Paste its definition too")
        self._next()
        type_ = self.tags.get(tag) if tag else None
        type_ = type_ or Type(kind, 0, 1, name=tag)
        pack = self.pack
        fields = []

        def each(name, inner, dims, bits, tight, wide, line):
            if dims is None:
                raise LayoutError(f"Line {line}: {name or 'a member'} is a pointer or a function, which means nothing on the ground")
            if inner.kind in "sn" and not inner.size:
                raise LayoutError(f"Line {line}: struct {inner.name} is empty or not defined here. Paste its definition too")
            self.used.add(id(inner))
            fields.append([name, inner, dims, bits, tight, wide, Scale()])
        while self._look() != "}":
            before = len(fields)
            if self._look() == ";":
                self._next()
                continue
            if self._look() in ("static_assert", "_Static_assert"):
                self._until(";")
                continue
            # A comment on the same line, or on the lines just above, is about these fields
            above = self._above()
            self._declaration(each)
            note = self._beside() or above
            for f in fields[before:]:
                f[6] = scale(note) if note else Scale()
        self._need("}")
        more, also = self._attributes()
        type_.raw = fields
        type_.pack = pack
        self._layout(type_, packed or more, max(aligned, also))
        if tag:
            self.tags[tag] = type_
            self.types.setdefault(tag, (type_, ()))
        self.found.append(type_)
        return type_

    def _above(self):
        """A comment on a line of its own right before the next field."""
        j = self.i - 1
        if j > 0 and self.all[j][0] == "note" and self.all[j][2] > self.all[j - 1][2]:
            return self.all[j][1]
        return ""

    def _beside(self):
        if self.i < len(self.all) and self.all[self.i][0] == "note" and self.all[self.i][2] == self.all[self.i - 1][2]:
            self.i += 1
            return self.all[self.i - 1][1]
        return ""

    def _layout(self, t, packed, aligned):
        """Places the members as gcc does for a little endian chip. A big endian one places them the same, counted from the other end."""
        t.packed = packed = packed or self.force
        limit = 1 if packed else t.pack or 99
        at, end, align, out = 0, 0, 1, []
        for i, (name, inner, dims, bits, tight, wide, note) in enumerate(t.raw):
            own = 1 if tight or packed else min(inner.align, limit)
            own = max(own, wide)
            size = inner.size * 8
            if bits is not None:
                if inner.kind not in "uib" or bits > size:
                    raise LayoutError(f"{name or 'A bit field'} cannot have {bits} bits")
                if not bits:
                    at = -(-at // size) * size
                    continue
                if limit == 99 and not tight:                # any packing lets bit fields run on from each other
                    unit = 8 * inner.align
                    if at % unit + bits > size:
                        at = -(-at // unit) * unit
                if name:
                    align = max(align, min(inner.align, t.pack) if t.pack and not self.force else own)
                start, at = at, at + bits
            else:
                at = -(-at // (8 * own)) * 8 * own
                start, many = at, math.prod(dims)
                if dims and dims[0] == 0:
                    if i != len(t.raw) - 1 or t.kind == "n":
                        raise LayoutError(f"{name} has no length, which only works for the last field")
                    t.open = inner.size * math.prod(dims[1:])
                at += size * many
                align = max(align, own)
            if name or inner.kind in "sn" and bits is None:
                out.append(Member(name, inner, start, dims, bits or 0, note))
            end = max(end, at)
            if t.kind == "n":
                at = 0
        t.members, t.align = out, max(align, aligned)
        t.size = -(-end // (8 * t.align)) * t.align


def _work(n):
    two = {ast.Add: lambda a, b: a + b, ast.Sub: lambda a, b: a - b, ast.Mult: lambda a, b: a * b, ast.FloorDiv: lambda a, b: int(a / b) if abs(a) < 2 ** 50 else a // b,
           ast.Mod: lambda a, b: int(math.fmod(a, b)), ast.LShift: lambda a, b: a << min(b, 64), ast.RShift: lambda a, b: a >> b, ast.BitAnd: lambda a, b: a & b,
           ast.BitOr: lambda a, b: a | b, ast.BitXor: lambda a, b: a ^ b}
    if isinstance(n, ast.Constant) and isinstance(n.value, int):
        return n.value
    if isinstance(n, ast.BinOp) and type(n.op) in two:
        return two[type(n.op)](_work(n.left), _work(n.right))
    if isinstance(n, ast.UnaryOp):
        v = _work(n.operand)
        return {ast.USub: -v, ast.UAdd: v, ast.Invert: ~v, ast.Not: int(not v)}[type(n.op)]
    if isinstance(n, ast.BoolOp):
        v = [bool(_work(x)) for x in n.values]
        return int(all(v) if isinstance(n.op, ast.And) else any(v))
    if isinstance(n, ast.Compare) and len(n.ops) == 1:
        a, b = _work(n.left), _work(n.comparators[0])
        return int({ast.Lt: a < b, ast.Gt: a > b, ast.LtE: a <= b, ast.GtE: a >= b, ast.Eq: a == b, ast.NotEq: a != b}[type(n.ops[0])])
    raise SyntaxError


def structs(text, target="arm", packed=False, other_enums=False):
    """The structs in a C header that are not part of another one. packed leaves out all padding, other_enums sizes them as the chip's compiler does not."""
    h = _Header(text, target, packed, other_enums)
    out = [t for t in h.found if id(t) not in h.used and t.name and t.members]
    if not out:
        raise LayoutError("There is no struct in this")
    return out


# ---- reading values

@dataclass
class Field:
    name: str                       # such as eps.battery[1]
    value: object                   # a number, text or bytes, after its scale
    unit: str = ""
    raw: object = None
    label: str = ""                 # the name of an enum value, or a date
    odd: float = 0.0                # 0 to 1, how unlikely it is
    weight: int = 0                 # bytes that depend on the byte order

    def __str__(self):
        if isinstance(self.value, (bytes, bytearray)):
            return self.value.hex(" ")
        text = f"{self.value:.7g}" if isinstance(self.value, float) else str(self.value)
        return self.label or text + (f" {self.unit}" if self.unit else "")


def _bits(data, at, n, big):
    first, last = at // 8, (at + n - 1) // 8 + 1
    v = int.from_bytes(data[first:last], "big" if big else "little")
    return v >> (8 * last - at - n if big else at - 8 * first) & (1 << n) - 1


def _one(name, m, data, at, big):
    t, s = m.type, m.scale
    size = m.bits or 8 * t.size
    if t.kind == "f" and at % 8 == 0:
        raw = _struct.unpack(("<", ">")[big] + ("f" if t.size == 4 else "d"), data[at // 8: at // 8 + t.size])[0]
        a = abs(raw)
        odd = 0.0 if raw == 0 or 1e-7 < a < 1e10 else 1.0
        if raw and t.size == 4 and math.isfinite(raw):
            raw = float(f"{raw:.8g}")                        # no more digits than a float holds
    else:
        raw = _bits(data, at, size, big)
        if t.kind == "i" and raw >> size - 1:
            raw -= 1 << size
        odd = (abs(raw) if raw >= 0 else ~raw).bit_length() / size
    label = ""
    if t.names:
        label = t.names.get(raw, "")
        odd = 0.0 if label else 1.0
    elif t.kind == "b":
        label = "true" if raw else "false"
    elif t.size == 4 and not m.bits and t.kind in "ui" and s.unit in ("", "s") and s.k == 1 and _TIME.search(name.split(".")[-1].split("[")[0]):
        if 946684800 <= raw < 2 ** 31:
            label = f"{datetime.fromtimestamp(raw, timezone.utc):%Y-%m-%d %H:%M:%S} UTC"
            odd = 0.0
    value = raw
    if s.k != 1 or s.add:
        value = float(f"{raw * s.k + s.add:.12g}")
    return Field(name, value, s.unit, raw, label, odd, t.size if t.size > 1 and not (m.bits and m.bits <= 8) else 0)


def values(t, data, big=False, at=0, prefix=""):
    """The fields of struct t in data, from bit at."""
    out = []
    for m in t.members:
        name = f"{prefix}.{m.name}" if prefix and m.name else m.name or prefix
        if _HIDDEN.match(m.name or ""):
            continue
        dims = m.dims
        start = at + m.at
        if dims and dims[0] == 0:
            each = m.type.size * math.prod(dims[1:])
            dims = ((len(data) - start // 8) // each if each else 0, *dims[1:])
        many = math.prod(dims)
        if m.type.kind == "c" and dims or m.type.kind == "u" and m.type.size == 1 and not m.type.names and many > 16:
            row = dims[-1]
            for i in range(many // row if row else 0):
                b = bytes(data[start // 8 + i * row: start // 8 + (i + 1) * row])
                called = name + _index(i, dims[:-1])
                if m.type.kind == "c":
                    b = b.split(b"\0")[0]
                    text = "".join(chr(c) if 31 < c < 127 else "�" for c in b)
                    out.append(Field(called, text, raw=b, odd=text.count("�") / max(1, len(text)), label=text))
                else:
                    out.append(Field(called, b, raw=b))
            continue
        for i in range(many):
            called, where = name + _index(i, dims), start + i * m.type.size * 8
            if m.type.kind in "sn":
                out += values(m.type, data, big, where, called)
            else:
                out.append(_one(called, m, data, where, big))
    return out


def _index(i, dims):
    out = ""
    for d in reversed(dims):
        out, i = f"[{i % d}]" + out, i // d
    return out


def _musts(t, at=0):
    for m in t.members:
        if m.scale.must is not None and not m.dims and m.type.kind not in "snf":
            yield m, at + m.at
        elif m.type.kind == "s" and not m.dims:
            yield from _musts(m.type, at + m.at)


def _agrees(t, data, big):
    found = list(_musts(t))
    for m, at in found:
        size = m.bits or 8 * m.type.size
        if _bits(data, at, size, big) != m.scale.must & (1 << size) - 1:
            return None
    return bool(found)


# ---- finding where the struct is in the frames

_CASTAGNOLI = []
for _i in range(256):
    for _ in range(8):
        _i = _i >> 1 ^ (0x82F63B78 if _i & 1 else 0)
    _CASTAGNOLI.append(_i)


def crc32c(data):
    c = 0xFFFFFFFF
    for b in data:
        c = c >> 8 ^ _CASTAGNOLI[(c ^ b) & 255]
    return c ^ 0xFFFFFFFF


def _payload(frame):
    """(bytes, places the struct may start, places it may end). A CubeSat Space Protocol header is 4 bytes, its checksum 4 more."""
    data = getattr(frame, "payload", frame)
    if getattr(frame, "calls", None) or len(data) < 8:
        return data, (0,), (len(data),)
    last = int.from_bytes(data[-4:], "big")
    if last in (crc32c(data[4:-4]), crc32c(data[:-4])):
        return data, (4, 0), (len(data) - 4, len(data))
    return data, (4, 0) if getattr(frame, "way", "").endswith(("AX100", "RS")) else (0, 4), (len(data),)


@dataclass
class Row:
    frame: object
    struct: str
    start: int
    left: int                       # bytes after the struct that it does not describe
    fields: list


@dataclass
class Found:
    rows: list
    order: str                      # "little" or "big"
    sure: bool                      # False if the byte order made little difference
    note: str                       # what had to be assumed for the struct to fit, if anything
    missed: int                     # frames that none of the structs describe

    @property
    def names(self):
        return list(dict.fromkeys(f.name for r in self.rows for f in r.fields))

    def latest(self):
        """The newest value of each field, by struct."""
        out = {}
        for r in self.rows:
            for f in r.fields:
                out[r.struct, f.name] = f
        return out

    def csv(self, head=True):
        """One line for each value: time, struct, field, value, unit, raw."""
        out = io.StringIO()
        w = csv.writer(out, lineterminator="\n")
        if head:
            w.writerow(("time", "struct", "field", "value", "unit", "meaning"))
        for r in self.rows:
            t = getattr(r.frame, "time", None)
            when = datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z" if t else f"{getattr(r.frame, 'at', 0):.3f}"
            for f in r.fields:
                value = f.value.hex() if isinstance(f.value, bytes) else f.value
                w.writerow((when, r.struct, f.name, _safe(value), f.unit, f.label if f.label != value else ""))
        return out.getvalue()


def _safe(v):
    """Text from a radio must not run as a formula in a spreadsheet."""
    return "'" + v if isinstance(v, str) and v[:1] in "=+-@\t" and v else v


def _match(types, frames, big, skip, strict):
    """For each frame, the best struct in it: (cost, weight, type, data, start, left, exact)."""
    every = []
    for f in frames:
        data, starts, ends = _payload(f)
        if skip is not None:
            starts = (skip,)
        options = []
        for t in types:
            for rank, s in enumerate(starts):
                for e in ends:
                    left = e - s - t.size
                    if left < 0 or s < 0:
                        continue
                    exact = left == 0 and skip is None or bool(t.open) and left % t.open == 0
                    body = data[s:e]
                    must = _agrees(t, body, big)
                    if must is None or strict and not exact and not must:
                        continue
                    fields = values(t, body, big)
                    weight = sum(x.weight for x in fields)
                    odd = sum(x.odd * x.weight for x in fields)
                    text = sum(x.odd for x in fields if not x.weight)
                    options.append(((not must, not exact, (odd + text) / max(1, weight) + 0.02 * rank, left), odd, weight, t, s, 0 if t.open else left, fields))
        every.append(min(options, key=lambda o: o[0]) if options else None)
    # Where some frames are just as long as the struct, longer ones that begin alike are something else
    whole = {id(m[3]) for m in every if m and not m[0][1]}
    return [m if m and (id(m[3]) not in whole or not m[0][1]) else None for m in every]


def _unlikely(found):
    """How odd the values are, from 0 to 1: numbers that nearly fill their field, dates far away, and big jumps from frame to frame."""
    odd, weight, before = 0.0, 0, {}
    for m in found:
        odd, weight = odd + m[1], weight + m[2]
        for f in m[6]:
            if f.weight and isinstance(f.raw, int):
                key = m[3].name, f.name
                if before.get(key, f.raw) != f.raw:
                    odd += f.weight * min(1, abs(f.raw - before[key]).bit_length() / (8 * f.weight))
                    weight += f.weight
                before[key] = f.raw
    return odd / max(1, weight)


def read_fields(header, frames, order=None, skip=None, name=None, target="arm"):
    """Reads frames, or plain bytes, with the structs in a C header. order is "little" or "big", skip the bytes before the struct."""
    if order not in (None, "little", "big"):
        raise LayoutError('The byte order is "little" or "big"')
    frames = list(frames)
    if not frames:
        raise LayoutError("There are no frames to read")
    kinds = []
    for packed, other, note in ((False, False, ""), (False, True, "It only fits if the compiler gave each enum {} size."), (True, False, "It only fits without the padding a compiler adds, as in a packed struct."),
                                (True, True, "It only fits without the padding a compiler adds, and with {} size for each enum.")):
        types = [t for t in structs(header, target, packed, other) if not name or t.name == name]
        if not types:
            raise LayoutError(f"There is no struct {name} in this")
        if all([t.size for t in types] != [t.size for t in k[0]] for k in kinds):
            kinds.append((types, note.format("the full int" if TARGETS[target][4] else "the smallest")))
    # An exact fit counts for more than one with bytes left over, and the header as written for more than one read another way
    for strict, (types, note) in [(True, k) for k in kinds] + [(False, k) for k in kinds]:
        if strict and skip is not None:
            continue
        tries = {o: _match(types, frames, o == "big", skip, strict) for o in ((order,) if order else ("little", "big"))}
        tries = {o: m for o, m in tries.items() if any(m)}
        if tries:
            break
    else:
        sizes = ", ".join(f"{t.name} is {t.size} bytes" for t in kinds[0][0])
        longest = max(len(_payload(f)[0]) for f in frames)
        raise LayoutError(f"No frame fits. {sizes}, and the longest frame holds {longest}."
                          + (" None begins with the values the header asks for." if any(t.size <= longest for t in kinds[0][0]) else ""))
    cost = {o: (-sum(m is not None for m in ms), _unlikely([m for m in ms if m])) for o, ms in tries.items()}
    best = min(cost, key=cost.get)
    other = [c for o, c in cost.items() if o != best]
    rows = [Row(f, m[3].name, m[4], m[5], m[6]) for f, m in zip(frames, tries[best]) if m]
    sure = bool(order) or not other or other[0][0] > cost[best][0] or other[0][1] - cost[best][1] > 0.08 or not any(m and m[2] for m in tries[best])
    return Found(rows, best, sure, note, len(frames) - len(rows))

