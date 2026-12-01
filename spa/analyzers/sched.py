"""CPU scheduling: utilization, per-thread runtime, wakeup / preemption latency, timeline."""
import os
from array import array

from ..core import (Analyzer, Stat, TopN, register, tiles, tile, table, bars, hist, heatmap,
                    lat_hist, percentile, NS_PER_MS, NS_PER_S)

# sched_switch prev_state as recorded by the kernel (__trace_sched_switch_state):
# 0 running, 1 << (task_state_index - 1) otherwise, TASK_REPORT_MAX (0x100) when preempted
STATE_BITS = ((0x1, "S"), (0x2, "D"), (0x4, "T"), (0x8, "t"), (0x10, "X"), (0x20, "Z"),
              (0x40, "P"), (0x80, "I"))


def decode_state(v):
    try:
        n = int(v, 0)
    except ValueError:          # textual form, e.g. "R+", "S", "D|K"
        v = v.strip()
        return "R" if not v or v[0] == "R" else v[0]
    if n == 0 or n & 0x100:
        return "R"
    for bit, ch in STATE_BITS:
        if n & bit:
            return ch
    return "?"


class Task:
    __slots__ = ("pid", "run", "nsw", "ninv", "wake", "rq", "d_ns", "s_ns", "dwait", "migr",
                 "idx")

    def __init__(self, pid):
        self.pid = pid
        self.run = 0
        self.nsw = 0
        self.ninv = 0
        self.wake = Stat()
        self.rq = Stat()
        self.d_ns = 0
        self.s_ns = 0
        self.dwait = Stat()
        self.migr = 0
        self.idx = -1


@register
class Sched(Analyzer):
    name = "sched"
    title = "CPU / 调度"
    order = 10

    def __init__(self, ctx):
        super().__init__(ctx)
        self.tasks = {}
        self.cur = {}             # cpu -> (pid, since)
        self.pending = {}         # pid -> (wake ts, waker pid, waker comm)
        self.preempted = {}       # pid -> ts switched out while runnable
        self.blocked = {}         # pid -> (state, ts)
        self.busy = {}            # cpu -> ns
        self.busy_b = {}          # cpu -> per-bucket busy ns
        self.nswitch = 0
        self.nwake = 0
        self.wake_lat = array("q")
        self.rq_lat = array("q")
        self.top_wake = TopN(ctx.opts.top)
        self.top_rq = TopN(ctx.opts.top)
        self.top_d = TopN(ctx.opts.top)
        self.slices = {}          # cpu -> flat [start_us, dur_us, task_idx, ...]
        self.nslices = 0
        self.truncated = False
        self.task_list = []       # idx -> pid
        self.forks = 0
        self.exits = 0

    def task(self, pid):
        t = self.tasks.get(pid)
        if t is None:
            t = self.tasks[pid] = Task(pid)
        return t

    def has_data(self):
        return self.nswitch > 0

    # ---- events ----

    def on_sched_switch(self, ev):
        f = ev.f
        ts = ev.ts
        cpu = ev.cpu
        ctx = self.ctx
        prev = int(f["prev_pid"])
        nxt = int(f["next_pid"])
        if prev:
            ctx.comm[prev] = f["prev_comm"]
        if nxt:
            ctx.comm[nxt] = f["next_comm"]
        self.nswitch += 1

        cur = self.cur.get(cpu)
        since = cur[1] if cur and cur[0] == prev else ctx.t0
        if prev:
            self._ran(cpu, prev, since, ts)
            t = self.task(prev)
            t.nsw += 1
            self.pending.pop(prev, None)
            if decode_state(f["prev_state"]) == "R":
                t.ninv += 1
                self.preempted[prev] = ts
            else:
                self.blocked[prev] = (decode_state(f["prev_state"]), ts)
        if nxt:
            t = self.task(nxt)
            w = self.pending.pop(nxt, None)
            if w is not None:
                lat = ts - w[0]
                t.wake.add(lat)
                self.wake_lat.append(lat)
                self.top_wake.add(lat, (ctx.rel(w[0]), nxt, ctx.comm_of(nxt), cpu, w[2], w[1]))
            else:
                p = self.preempted.pop(nxt, None)
                if p is not None:
                    lat = ts - p
                    t.rq.add(lat)
                    self.rq_lat.append(lat)
                    self.top_rq.add(lat, (ctx.rel(p), nxt, ctx.comm_of(nxt), cpu))
        self.cur[cpu] = (nxt, ts)

    def _ran(self, cpu, pid, start, end):
        if end <= start:
            return
        d = end - start
        t = self.task(pid)
        t.run += d
        self.busy[cpu] = self.busy.get(cpu, 0) + d
        b = self.busy_b.get(cpu)
        if b is None:
            b = self.busy_b[cpu] = [0] * self.ctx.nbuckets
        self.ctx.add_span(b, start, end)
        if self.nslices >= self.ctx.opts.max_slices:
            self.truncated = True
            return
        if t.idx < 0:
            t.idx = len(self.task_list)
            self.task_list.append(pid)
        s = self.slices.get(cpu)
        if s is None:
            s = self.slices[cpu] = array("q")
        su = (start - self.ctx.t0) // 1000
        s.extend((su, max((end - self.ctx.t0) // 1000 - su, 1), t.idx))
        self.nslices += 1

    def _wake(self, ev):
        f = ev.f
        pid = int(f["pid"])
        if pid in self.pending:
            return
        ts = ev.ts
        self.nwake += 1
        self.ctx.comm.setdefault(pid, f.get("comm", ""))
        self.pending[pid] = (ts, ev.pid, ev.comm)
        b = self.blocked.pop(pid, None)
        if b:
            state, since = b
            d = ts - since
            t = self.task(pid)
            if state == "D":
                t.d_ns += d
                t.dwait.add(d)
                self.top_d.add(d, (self.ctx.rel(since), pid, self.ctx.comm_of(pid), ev.comm, ev.pid))
            else:
                t.s_ns += d

    on_sched_waking = _wake
    on_sched_wakeup = _wake
    on_sched_wakeup_new = _wake

    def on_sched_migrate_task(self, ev):
        self.task(int(ev.f["pid"])).migr += 1

    def on_sched_process_fork(self, ev):
        self.forks += 1

    def on_sched_process_exit(self, ev):
        self.exits += 1

    def on_task_newtask(self, ev):
        self.ctx.comm[int(ev.f["pid"])] = ev.f.get("comm", "")

    def on_task_rename(self, ev):
        # older kernels do not record the pid: the renamed task is current
        self.ctx.comm[int(ev.f.get("pid", ev.pid))] = ev.f.get("newcomm", "")

    def on_sched_process_exec(self, ev):
        self.ctx.comm[int(ev.f["pid"])] = os.path.basename(ev.f.get("filename", ""))[:15]

    def finish(self):
        end = self.ctx.t1
        for cpu, (pid, since) in self.cur.items():
            if pid:
                self._ran(cpu, pid, since, end)

    # ---- report ----

    def _cpus(self):
        return sorted(set(self.busy_b) | set(self.cur) | self.ctx.cpus)

    def headline(self):
        win = self.ctx.window
        cpus = self._cpus()
        util = sum(self.busy.values()) / (win * max(len(cpus), 1)) * 100
        lat = sorted(self.wake_lat)
        return [
            tile("CPU 平均利用率", util, "pct", "%d CPUs" % len(cpus)),
            tile("上下文切换", self.nswitch / (win / NS_PER_S), "f0", "次/秒"),
            tile("唤醒延迟 p99", percentile(lat, 99) / 1000, "us",
                 "max %.0f us" % (lat[-1] / 1000 if lat else 0)),
        ]

    def result(self):
        ctx = self.ctx
        win = ctx.window
        cpus = self._cpus()
        wake = sorted(self.wake_lat)
        rq = sorted(self.rq_lat)
        busiest = max(cpus, key=lambda c: self.busy.get(c, 0)) if cpus else 0

        out = [tiles([
            tile("采集时长", win / NS_PER_S, "s"),
            tile("CPU 平均利用率", sum(self.busy.values()) / (win * max(len(cpus), 1)) * 100, "pct"),
            tile("最忙 CPU", self.busy.get(busiest, 0) / win * 100, "pct", ctx.cpu_label(busiest)),
            tile("上下文切换", self.nswitch / (win / NS_PER_S), "f0", "次/秒"),
            tile("唤醒延迟 p50 / p99", "%.0f / %.0f us" % (percentile(wake, 50) / 1000,
                                                       percentile(wake, 99) / 1000), "str",
                 "%d 次唤醒" % len(wake)),
            tile("最大唤醒延迟", (wake[-1] if wake else 0) / 1000, "us", self._worst(self.top_wake)),
            tile("最大抢占等待", (rq[-1] if rq else 0) / 1000, "us", self._worst(self.top_rq)),
            tile("fork / exit", "%d / %d" % (self.forks, self.exits), "str",
                 "%.1f fork/s" % (self.forks / (win / NS_PER_S))),
        ])]

        bns = ctx.bucket_ns()
        out.append(heatmap("CPU 利用率随时间变化", "%", [ctx.cpu_label(c) for c in cpus],
                           [[round(v / bns * 100, 1) for v in self.busy_b.get(c, [0] * ctx.nbuckets)]
                            for c in cpus],
                           0, bns / NS_PER_S, vmax=100,
                           note="每格 %.1f ms，颜色越深越忙" % (bns / NS_PER_MS)))
        out.append(bars("各 CPU 利用率", "%", [
            (ctx.cpu_label(c), round(self.busy.get(c, 0) / win * 100, 2),
             "%.1f ms busy" % (self.busy.get(c, 0) / NS_PER_MS)) for c in cpus], max_value=100))
        out.append(self._timeline(cpus))

        rows = []
        for t in self.tasks.values():
            if not t.run and not t.wake.n and not t.d_ns:
                continue
            rows.append([t.pid, ctx.comm_of(t.pid), t.run / NS_PER_MS, t.run / win * 100, t.nsw,
                         t.ninv, t.wake.n, t.wake.avg / 1000, t.wake.max / 1000, t.rq.avg / 1000,
                         t.rq.max / 1000, t.d_ns / NS_PER_MS, t.dwait.max / NS_PER_MS, t.migr])
        out.append(table("线程", [
            ("pid", "PID", "id"), ("comm", "名称", "str"), ("run", "运行 ms", "f2"),
            ("cpu", "CPU%", "pct"), ("sw", "切换", "int"), ("inv", "被抢占", "int"),
            ("wk", "唤醒", "int"), ("wavg", "唤醒延迟均值 us", "f1"), ("wmax", "唤醒延迟最大 us", "f1"),
            ("ravg", "抢占等待均值 us", "f1"), ("rmax", "抢占等待最大 us", "f1"),
            ("d", "D 状态 ms", "f2"), ("dmax", "单次 D 最大 ms", "f2"), ("mig", "迁移", "int")],
            rows, sort="run", wid="threads",
            note="CPU% 按单核计（100% = 占满一个 CPU）；唤醒延迟 = waking 到真正上 CPU；"
                 "抢占等待 = 被抢占（R）到再次上 CPU"))

        by = {}
        for t in self.tasks.values():
            c = ctx.comm_of(t.pid)
            g = by.setdefault(c, [c, 0, 0, 0, 0, 0])
            g[1] += 1
            g[2] += t.run
            g[3] += t.nsw
            g[4] = max(g[4], t.wake.max)
            g[5] += t.d_ns
        rows = [[c, n, r / NS_PER_MS, r / win * 100, sw, wm / 1000, d / NS_PER_MS]
                for c, n, r, sw, wm, d in by.values() if r or d]
        out.append(table("按名称汇总", [
            ("comm", "名称", "str"), ("n", "线程数", "int"), ("run", "运行 ms", "f2"),
            ("cpu", "CPU%", "pct"), ("sw", "切换", "int"), ("wmax", "唤醒延迟最大 us", "f1"),
            ("d", "D 状态 ms", "f2")], rows, sort="run"))

        out.append(hist("唤醒延迟分布", "次", lat_hist(wake),
                        note="共 %d 次；p50 %.1f us，p90 %.1f us，p99 %.1f us" % (
                            len(wake), percentile(wake, 50) / 1000, percentile(wake, 90) / 1000,
                            percentile(wake, 99) / 1000)))
        out.append(table("最大唤醒延迟 Top %d" % ctx.opts.top, [
            ("t", "时间 s", "f6"), ("pid", "PID", "id"), ("comm", "名称", "str"),
            ("cpu", "CPU", "id"), ("lat", "延迟 us", "f1"), ("waker", "唤醒者", "str")],
            [[p[0], p[1], p[2], p[3], v / 1000, "%s-%d" % (p[4], p[5])]
             for v, p in self.top_wake.items()], sort="lat"))
        if rq:
            out.append(hist("抢占等待分布", "次", lat_hist(rq)))
            out.append(table("最大抢占等待 Top %d" % ctx.opts.top, [
                ("t", "时间 s", "f6"), ("pid", "PID", "id"), ("comm", "名称", "str"),
                ("cpu", "CPU", "id"), ("lat", "等待 us", "f1")],
                [[p[0], p[1], p[2], p[3], v / 1000] for v, p in self.top_rq.items()], sort="lat"))
        if self.top_d.h:
            out.append(table("最长 D 状态（不可中断睡眠）Top %d" % ctx.opts.top, [
                ("t", "开始 s", "f6"), ("pid", "PID", "id"), ("comm", "名称", "str"),
                ("d", "时长 ms", "f3"), ("waker", "唤醒者", "str")],
                [[p[0], p[1], p[2], v / NS_PER_MS, "%s-%d" % (p[3], p[4])]
                 for v, p in self.top_d.items()], sort="d",
                note="通常是在等 IO、锁或硬件完成"))
        return out

    def _worst(self, top):
        it = top.items()
        if not it:
            return ""
        p = it[0][1]
        return "%s-%d @ %.3fs" % (p[2], p[1], p[0])

    def _timeline(self, cpus):
        ctx = self.ctx
        groups = {}
        for t in self.tasks.values():
            c = ctx.comm_of(t.pid)
            groups[c] = groups.get(c, 0) + t.run
        top = [c for c, _ in sorted(groups.items(), key=lambda kv: -kv[1])[:7]]
        tasks = [[pid, ctx.comm_of(pid)] for pid in self.task_list]
        lanes = [{"label": ctx.cpu_label(c), "cpu": c, "slices": list(self.slices.get(c, []))}
                 for c in cpus]
        return {"type": "timeline", "title": "CPU 时间线", "tasks": tasks, "top": top,
                "lanes": lanes, "overlays": ctx.overlays, "end_us": ctx.window // 1000,
                "events": ctx.raw.export(ctx.event_system) if ctx.raw else None,
                "markers": ctx.user_marks,
                "note": ("颜色 = 运行时间最长的 7 个名称，其余名称各取一个较浅的颜色；下方「当前视图 / 区间内 Top」列出视图里各名称的运行时间；竖线 = trace_marker 打点"
                         + ("；切片数超过 --max-slices，后面的已截断" if self.truncated else ""))}
