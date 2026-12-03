"""CPU frequency (cpufreq) and idle states (cpuidle)."""
from ..core import (Analyzer, register, tiles, tile, table, line, stack, step_points, NS_PER_MS)

IDLE_EXIT = 4294967295      # (u32)-1 = PWR_EVENT_EXIT


@register
class Freq(Analyzer):
    name = "freq"
    title = "CPU 频率"
    order = 30

    def __init__(self, ctx):
        super().__init__(ctx)
        self.cur = {}           # cpu -> (khz, since)
        self.tis = {}           # cpu -> {khz: ns}
        self.changes = {}       # cpu -> [(t_s, mhz)]
        self.limits = {}        # cpu -> (min, max) last seen
        self.nchanges = 0
        self.pairs = {}         # cpu -> {(from khz, to khz): n}
        self.dwell = {}         # cpu -> [n < 1 ms, n < 10 ms, n >= 10 ms] residency before a change

    def has_data(self):
        return bool(self.changes)

    def _set(self, cpu, khz, ts):
        c = self.cur.get(cpu)
        if c:
            if c[0] == khz:
                return
            d = self.tis.setdefault(cpu, {})
            d[c[0]] = d.get(c[0], 0) + ts - c[1]
            pr = self.pairs.setdefault(cpu, {})
            pr[(c[0], khz)] = pr.get((c[0], khz), 0) + 1
            dw = self.dwell.setdefault(cpu, [0, 0, 0])
            dt = ts - c[1]
            dw[0 if dt < NS_PER_MS else 1 if dt < 10 * NS_PER_MS else 2] += 1
        self.cur[cpu] = (khz, ts)
        self.changes.setdefault(cpu, []).append((self.ctx.rel(ts), khz / 1000))

    def mark_cpu(self, ev, f):
        if "cur" in f and int(f["cpu"]) not in self.cur:
            self._set(int(f["cpu"]), int(f["cur"]), ev.ts)

    def on_cpu_frequency(self, ev):
        self.nchanges += 1
        self._set(int(ev.f["cpu_id"]), int(ev.f["state"]), ev.ts)

    def on_cpu_frequency_limits(self, ev):
        f = ev.f
        self.limits[int(f["cpu_id"])] = (int(f["min_freq"]), int(f["max_freq"]))

    def finish(self):
        for cpu, (khz, since) in self.cur.items():
            d = self.tis.setdefault(cpu, {})
            d[khz] = d.get(khz, 0) + self.ctx.t1 - since

    def _policies(self):
        """{policy first cpu: [cpus]} from the sysperf cpu markers, else one per cpu."""
        pol = {}
        for cpu in sorted(self.tis):
            p = self.ctx.cpu_info.get(cpu, {}).get("policy", cpu)
            pol.setdefault(int(p), []).append(cpu)
        return pol

    def _avg(self, cpu):
        d = self.tis.get(cpu, {})
        tot = sum(d.values())
        return sum(k * v for k, v in d.items()) / tot / 1000 if tot else 0

    def headline(self):
        pol = self._policies()
        return [tile("平均频率 p%d" % p, self._avg(cpus[0]), "f0", "MHz")
                for p, cpus in list(pol.items())[:3]]

    def result(self):
        ctx = self.ctx
        pol = self._policies()
        out = [tiles([tile("频率切换", self.nchanges, "int", "cpu_frequency 事件")] +
                     [tile("policy%d 平均" % p, self._avg(cpus[0]), "f0",
                           "MHz，cpu%s" % ",".join(map(str, cpus))) for p, cpus in pol.items()])]
        series = []
        for p, cpus in pol.items():
            series.append(("policy%d" % p, step_points(self.changes.get(cpus[0], []),
                                                       ctx.rel(ctx.t1))))
        out.append(line("频率随时间变化（每个 policy 取第一个 CPU）", "MHz", series[:8], step=True,
                        fmt="f0"))
        secs = ctx.window / 1e9
        rows = []
        for p, cpus in pol.items():
            dw = self.dwell.get(cpus[0], [0, 0, 0])
            n = sum(dw)
            top = sorted(self.pairs.get(cpus[0], {}).items(), key=lambda kv: -kv[1])[:3]
            rows.append(["policy%d" % p, n, n / secs, 100.0 * dw[0] / n if n else 0,
                         100.0 * dw[1] / n if n else 0,
                         "  ".join("%d->%d x%d" % (a / 1000, b / 1000, k) for (a, b), k in top)])
        out.append(table("频率切换速率（每个 policy 取第一个 CPU）", [
            ("pol", "Policy", "str"), ("n", "切换", "int"), ("rate", "次/秒", "f1"),
            ("lt1", "停留 <1ms %", "f1"), ("lt10", "1-10ms %", "f1"), ("top", "最多的切换", "str")],
            rows, sort=None,
            note="几千次/秒、大部分停留不到 1 ms、集中在两个频点之间来回切换，就是 DVFS 乒乓"
                 "（例如 schedutil 在没有 uclamp 时，只要有 RT 任务可运行就选最高频）"))
        rows = []
        for p, cpus in pol.items():
            d = self.tis.get(cpus[0], {})
            tot = sum(d.values()) or 1
            for khz in sorted(d, reverse=True):
                rows.append(["policy%d" % p, khz / 1000, d[khz] / NS_PER_MS, d[khz] / tot * 100])
        out.append(table("各频点停留时间", [
            ("pol", "Policy", "str"), ("mhz", "频率 MHz", "f0"), ("ms", "时间 ms", "f2"),
            ("pct", "占比", "pct")], rows, sort=None, limit=100))
        if self.limits:
            out.append(table("频率限制（最后一次 cpu_frequency_limits）", [
                ("cpu", "CPU", "id"), ("min", "min MHz", "f0"), ("max", "max MHz", "f0")],
                [[c, mn / 1000, mx / 1000] for c, (mn, mx) in sorted(self.limits.items())]))
        return out


@register
class Idle(Analyzer):
    name = "idle"
    title = "CPU Idle"
    order = 35

    def __init__(self, ctx):
        super().__init__(ctx)
        self.cur = {}           # cpu -> (state or None for running, since)
        self.res = {}           # cpu -> {state: ns}
        self.count = {}         # cpu -> {state: entries}

    def has_data(self):
        return bool(self.count)

    def on_cpu_idle(self, ev):
        f = ev.f
        cpu = int(f["cpu_id"])
        state = int(f["state"])
        state = None if state == IDLE_EXIT else state
        c = self.cur.get(cpu)
        r = self.res.setdefault(cpu, {})
        if c:
            r[c[0]] = r.get(c[0], 0) + ev.ts - c[1]
        elif state is not None:
            # entering idle: the cpu was running since the trace start
            r[None] = r.get(None, 0) + ev.ts - self.ctx.t0
        if state is not None:
            cnt = self.count.setdefault(cpu, {})
            cnt[state] = cnt.get(state, 0) + 1
        self.cur[cpu] = (state, ev.ts)

    def finish(self):
        for cpu, (state, since) in self.cur.items():
            r = self.res.setdefault(cpu, {})
            r[state] = r.get(state, 0) + self.ctx.t1 - since

    def _state_name(self, cpu, s):
        if s is None:
            return "运行"
        names = self.ctx.idle_names.get(cpu)
        return names[s] if names and s < len(names) else "state%d" % s

    def result(self):
        ctx = self.ctx
        cpus = sorted(self.res)
        states = sorted({s for r in self.res.values() for s in r if s is not None})
        series = [("运行", [self.res[c].get(None, 0) / ctx.window * 100 for c in cpus])]
        for s in states[:7]:
            series.append((self._state_name(cpus[0], s),
                           [self.res[c].get(s, 0) / ctx.window * 100 for c in cpus]))
        out = [stack("各 CPU 运行 / idle 状态占比", "%", [ctx.cpu_label(c) for c in cpus], series,
                     note="运行 = 不在 idle 状态（包括中断）")]
        rows = []
        for c in cpus:
            for s in states:
                n = self.count.get(c, {}).get(s, 0)
                ns = self.res[c].get(s, 0)
                rows.append([c, self._state_name(c, s), n, ns / NS_PER_MS, ns / n / 1000 if n else 0,
                             n / (ctx.window / 1e9)])
        out.append(table("Idle 状态", [
            ("cpu", "CPU", "id"), ("state", "状态", "str"), ("n", "进入次数", "int"),
            ("ms", "停留 ms", "f2"), ("avg", "平均停留 us", "f1"), ("rate", "次/秒", "f1")],
            rows, sort=None, limit=100))
        return out
