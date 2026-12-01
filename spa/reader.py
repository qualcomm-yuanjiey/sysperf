"""Stream events out of a trace.dat through `trace-cmd report -t -R`."""
import os
import re
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
HOST_INSTALL = os.path.realpath(os.path.join(HERE, "..", "..", "host-install"))

#   comm-pid  [cpu] flags  sec.nsec: event:  fields
# (trace-cmd 3.3 -R glues the raw flags to the cpu: "[004]-0x1  sec.nsec: ...")
LINE_RE = re.compile(r"^\s*(.*?)-(\d+)\s+\[(\d+)\]\S*\s+(?:\S+\s+)?(\d+)\.(\d+):\s+(\w+):\s*(.*)$")


def parse_fields(s):
    """'a=1 b=x y c=2' -> {'a': '1', 'b': 'x y', 'c': '2'} (values may hold spaces)."""
    d = {}
    key = None
    for tok in s.split():
        k, eq, v = tok.partition("=")
        if eq and k.isidentifier():
            d[k] = v
            key = k
        elif key:
            d[key] += " " + tok
    return d


class Event:
    __slots__ = ("ts", "cpu", "pid", "comm", "name", "rest", "_f")

    def __init__(self, ts, cpu, pid, comm, name, rest):
        self.ts = ts
        self.cpu = cpu
        self.pid = pid
        self.comm = comm
        self.name = name
        self.rest = rest
        self._f = None

    @property
    def f(self):
        if self._f is None:
            self._f = parse_fields(self.rest)
        return self._f


def find_trace_cmd(explicit=None):
    """Return (argv0, env) for a host trace-cmd."""
    env = dict(os.environ)
    if explicit:
        return explicit, env
    local = os.path.join(HOST_INSTALL, "bin", "trace-cmd")
    if os.access(local, os.X_OK):
        libs = [os.path.join(HOST_INSTALL, d) for d in ("lib", "lib64")]
        env["LD_LIBRARY_PATH"] = ":".join(libs + [env.get("LD_LIBRARY_PATH", "")])
        return local, env
    path = shutil.which("trace-cmd")
    if not path:
        sys.exit("trace-cmd not found on the host, use --trace-cmd")
    return path, env


class Trace:
    """A trace.dat (or the saved text of `trace-cmd report -t -R`)."""

    def __init__(self, path, trace_cmd=None):
        self.path = path
        self.text = not path.endswith(".dat")
        self.tc, self.env = (None, None) if self.text else find_trace_cmd(trace_cmd)

    def _run(self, *args):
        cmd = [self.tc, "report", "-i", self.path] + list(args)
        return subprocess.run(cmd, env=self.env, capture_output=True, text=True,
                              errors="replace").stdout

    def _popen(self, *args):
        cmd = [self.tc, "report", "-i", self.path] + list(args)
        return subprocess.Popen(cmd, env=self.env, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, text=True, errors="replace",
                                bufsize=1 << 20)

    def bounds(self):
        """(first_ts_ns, last_ts_ns) over all CPUs."""
        if self.text:
            first = last = None
            for ev in self.events():
                if first is None:
                    first = ev.ts
                last = ev.ts
            return first or 0, last or 0
        lo = [float(x) for x in re.findall(r"First event:\s*([\d.]+)", self._run("--first-event"))]
        hi = [float(x) for x in re.findall(r"Last event:\s*([\d.]+)", self._run("--last-event"))]
        if not lo or not hi:
            sys.exit(f"{self.path}: no events")
        # --first/last-event print microseconds; widen to cover the truncation
        return int(min(lo) * 1e9), int(max(hi) * 1e9) + 1000

    def buffer_stats(self):
        """Per-CPU overrun/dropped counters saved at the end of trace-cmd record."""
        if self.text:
            return {}
        out = self._run("--stat")
        stats = {}
        cpu = None
        for line in out.splitlines():
            m = re.match(r"\s*CPU:\s*(\d+)", line)
            if m:
                cpu = int(m.group(1))
                stats[cpu] = {}
                continue
            m = re.match(r"\s*(overrun|commit overrun|dropped events):\s*(\d+)", line)
            if m and cpu is not None:
                stats[cpu][m.group(1)] = int(m.group(2))
        return stats

    def event_systems(self):
        """{event name: system} of every event format stored in the trace (trace-cmd report -E)."""
        if self.text:
            return {}
        out = {}
        for line in self._run("-E").splitlines():
            sysname, sep, name = line.strip().partition(":")
            if sep and name and name not in out:
                out[name] = sysname
        return out

    def events(self):
        if self.text:
            fh = open(self.path, errors="replace")
            proc = None
        else:
            proc = self._popen("-t", "-R")
            fh = proc.stdout
        match = LINE_RE.match
        try:
            for line in fh:
                m = match(line)
                if not m:
                    continue
                comm, pid, cpu, sec, frac, name, rest = m.groups()
                ts = int(sec) * 1000000000 + int(frac.ljust(9, "0")[:9])
                yield Event(ts, int(cpu), int(pid), comm, name, rest)
        finally:
            fh.close()
            if proc:
                proc.wait()


def read_meta(trace_path):
    """meta.txt written by sysperf-record.sh next to trace.dat."""
    meta = {}
    p = os.path.join(os.path.dirname(os.path.abspath(trace_path)), "meta.txt")
    if os.path.exists(p):
        for line in open(p, errors="replace"):
            k, eq, v = line.rstrip("\n").partition("=")
            if eq:
                meta[k] = v
    return meta
