"""Run every registered analyzer over one trace and collect their widgets."""
import os
import time

from . import analyzers  # noqa: F401  (registers the analyzers)
from .core import REGISTRY, Context, parse_fields
from .reader import Trace, read_meta


def run(path, opts, log=print):
    trace = Trace(path, opts.trace_cmd)
    t_start = time.time()
    first, last = trace.bounds()
    t0 = first + int((opts.start or 0) * 1e9)
    t1 = first + int(opts.end * 1e9) if opts.end else last
    t1 = min(max(t1, t0 + 1), last)
    ctx = Context(t0, t1, opts, read_meta(path), trace.buffer_stats())
    ctx.event_system = trace.event_systems()

    only = set(opts.modules.split(",")) if opts.modules else None
    active = [cls(ctx) for cls in sorted(REGISTRY, key=lambda c: c.order)
              if only is None or cls.name in only or cls.name == "events"]
    events = next(a for a in active if a.name == "events")
    dispatch = {}
    marks = {}
    # analyzers that want the user trace_marker text (e.g. "KMS_STEP A begin")
    umarks = [a.user_mark for a in active if hasattr(a, "user_mark")]
    for a in active:
        for name, fn in a.handlers().items():
            dispatch.setdefault(name, []).append(fn)
        for kind, fn in a.marker_handlers().items():
            marks.setdefault(kind, []).append(fn)

    n = 0
    errors = {}
    cpus = ctx.cpus
    comm = ctx.comm
    any_event = events.any_event
    raw = ctx.raw.add if ctx.raw else None
    for ev in trace.events():
        if ev.ts < t0 or ev.ts > t1:
            continue
        n += 1
        if raw:
            if ev.name == "print":
                i = ev.rest.find("buf=")      # drop the "ip=tracing_mark_write (0x...)" prefix
                raw(ev, ev.rest[i + 4:] if i >= 0 else ev.rest)
            else:
                raw(ev)
        cpus.add(ev.cpu)
        if ev.pid and ev.comm != "<...>":
            comm[ev.pid] = ev.comm
        if ev.name == "print":
            _marker(ctx, ev, marks, events, umarks)
            continue
        hs = dispatch.get(ev.name)
        any_event(ev, hs is not None)
        if hs:
            for h in hs:
                try:
                    h(ev)
                except (KeyError, ValueError, IndexError) as e:
                    # field layout differs on this kernel: skip the event, keep going
                    key = (h.__qualname__, ev.name)
                    if key not in errors:
                        log("warning: %s on %s: %r (rest: %s)" % (h.__qualname__, ev.name, e,
                                                                  ev.rest[:120]))
                    errors[key] = errors.get(key, 0) + 1
    for a in active:
        a.finish()
    log("parsed %d events in %.1fs" % (n, time.time() - t_start))
    for (h, name), cnt in errors.items():
        log("warning: %s skipped %d %s events" % (h, cnt, name))

    modules = []
    headline = []
    for a in active:
        if not a.has_data():
            continue
        headline += [dict(zip(("label", "value", "fmt", "note"), t), module=a.name)
                     for t in a.headline()]
        modules.append({"name": a.name, "title": a.title, "widgets": a.result()})
    return {
        "trace": os.path.abspath(path),
        "duration": (t1 - t0) / 1e9,
        "t0": t0 / 1e9,
        "ncpu": len(ctx.cpus),
        "meta": ctx.meta,
        "headline": headline,
        "modules": modules,
        "warnings": ["%s skipped %d %s events" % (h, c, n) for (h, n), c in errors.items()],
    }


def _marker(ctx, ev, marks, events, umarks=()):
    rest = ev.rest
    i = rest.find("buf=")
    text = rest[i + 4:] if i >= 0 else rest
    if not text.startswith("sysperf "):
        events.any_event(ev, True)
        events.user_marker(ev, text)
        if len(ctx.user_marks) < 2000:
            ctx.user_marks.append([(ev.ts - ctx.t0) // 1000, text.strip()[:120]])
        for h in umarks:
            h(ev, text.strip())
        return
    kind, _, body = text[8:].partition(" ")
    f = parse_fields(body)
    if kind == "cpu":
        ctx.cpu_info[int(f["cpu"])] = f
    elif kind == "idle":
        ctx.idle_names[int(f["cpu"])] = f.get("names", "").split(",")
    for h in marks.get(kind, ()):
        h(ev, f)
