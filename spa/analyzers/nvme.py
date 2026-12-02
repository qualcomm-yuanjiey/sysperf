"""NVMe command latency per step / queue / opcode, wake-up cost after idle (APST), and the
PCIe view: device and link snapshot, AER counter deltas, link / hotplug / LTSSM events and
the reset / error recovery call sequence (kprobes).

Steps are cut by trace_marker lines "<TAG>_STEP <name> begin" ... "<TAG>_STEP <name> end"
(e.g. FIO_STEP), as in the kms module. A command belongs to the step it was submitted in.
"""
import re
from array import array

from ..core import (Analyzer, Stat, TopN, register, tiles, tile, table, line, hist, lat_hist,
                    percentile, rate_points, step_points, NS_PER_MS, NS_PER_S)

STEP_RE = re.compile(r"^(\w*STEP)\s+(\S+)\s+(begin|end|fail)\b")

IO_OPS = {0x00: "flush", 0x01: "write", 0x02: "read", 0x04: "write_uncor", 0x05: "compare",
          0x08: "write_zeroes", 0x09: "dsm", 0x0c: "verify", 0x0d: "resv_register",
          0x0e: "resv_report", 0x11: "resv_acquire", 0x15: "resv_release", 0x19: "copy"}
ADMIN_OPS = {0x00: "delete_sq", 0x01: "create_sq", 0x02: "get_log_page", 0x04: "delete_cq",
             0x05: "create_cq", 0x06: "identify", 0x08: "abort", 0x09: "set_features",
             0x0a: "get_features", 0x0c: "async_event", 0x0d: "ns_mgmt", 0x10: "fw_commit",
             0x11: "fw_download", 0x14: "self_test", 0x15: "ns_attach", 0x18: "keep_alive",
             0x19: "directive_send", 0x1a: "directive_recv", 0x7c: "dbbuf_config",
             0x80: "format_nvm", 0x81: "security_send", 0x82: "security_recv", 0x84: "sanitize"}

# enum pci_bus_speed (include/linux/pci.h)
PCIE_SPEED = {0x14: "2.5", 0x15: "5.0", 0x16: "8.0", 0x17: "16.0", 0x18: "32.0", 0x19: "64.0",
              0xff: "unknown"}
# enum pcie_link_change_reason (drivers/pci/pci.h)
LINK_REASON = ["retrain", "add_bus", "bwctrl_enable", "bwctrl_irq", "hotplug"]
HP_EVENT = ["LINK_UP", "LINK_DOWN", "CARD_PRESENT", "CARD_NOT_PRESENT"]
LNKSTA_FLAGS = [(0x0800, "LT"), (0x2000, "DLLLA"), (0x4000, "LBMS"), (0x8000, "LABS")]

GAP_MIN_NS = NS_PER_MS          # idle gaps shorter than this are normal queueing, not wake-ups
NVME_AQ_DEPTH = 32


def num(v):
    return int(v, 0)


def op_name(qid, op):
    if qid == 0:
        return "admin " + ADMIN_OPS.get(op, "0x%02x" % op)
    return IO_OPS.get(op, "0x%02x" % op)


def speed(v):
    return PCIE_SPEED.get(num(v), v) if v not in (None, "") else ""


def lnksta(v):
    v = num(v)
    return "|".join(n for b, n in LNKSTA_FLAGS if v & b) or "-"


class Step:
    def __init__(self, name, tag, t0):
        self.name = name
        self.tag = tag
        self.t0 = t0
        self.t1 = None
        self.failed = False
        self.lat = array("q")
        self.cross = 0

    def add(self, d, cross):
        self.lat.append(d)
        self.cross += cross


class Probes:
    """Pair "<prefix><f>" / "<prefix><f>_ret" kprobes on the same thread into calls."""

    def __init__(self, ctx, prefix, funcs):
        self.ctx = ctx
        self.prefix = prefix
        self.funcs = funcs
        self.open = {}
        self.calls = []         # [t_s, func, dur_ms, ret, who, cpu]
        self.stats = {}

    def handlers(self, h):
        p = self.prefix
        for f in self.funcs:
            h[p + f] = lambda ev, f=f: self.open.setdefault((ev.pid, f), []).append(ev.ts)
            h[p + f + "_ret"] = lambda ev, f=f: self._ret(ev, f)

    def _ret(self, ev, f):
        st = self.open.get((ev.pid, f))
        if not st:
            return
        ts = st.pop()
        d = ev.ts - ts
        self.stats.setdefault(f, Stat()).add(d, self.ctx.rel(ts))
        if len(self.calls) < 5000:
            self.calls.append([self.ctx.rel(ts), f, d / NS_PER_MS, ev.f.get("ret", ""),
                               "%s-%d" % (ev.comm, ev.pid), ev.cpu])

    def widgets(self, what):
        if not self.stats:
            return []
        return [table("%s 函数汇总" % what, [
            ("f", "函数", "str"), ("n", "次数", "int"), ("avg", "平均 ms", "f3"),
            ("max", "最大 ms", "f3"), ("at", "最大值时刻 s", "f6")],
            [[f, s.n, s.avg / NS_PER_MS, s.max / NS_PER_MS, s.max_at]
             for f, s in self.stats.items()], sort="n"),
            table("%s 调用序列" % what, [
                ("t", "开始 s", "f6"), ("f", "函数", "str"), ("d", "耗时 ms", "f3"),
                ("ret", "返回值", "str"), ("who", "线程", "str"), ("cpu", "CPU", "id")],
                self.calls, sort=None, desc=False, limit=500,
                note="kprobe 入口 / 返回在同一线程上配对")]


@register
class Nvme(Analyzer):
    name = "nvme"
    title = "NVMe"
    order = 55

    PROBES = ["nvme_timeout", "nvme_reset_work", "nvme_dev_disable", "nvme_disable_ctrl",
              "nvme_enable_ctrl", "nvme_configure_apst", "nvme_set_latency_tolerance"]

    def __init__(self, ctx):
        super().__init__(ctx)
        self.inflight = {}      # (ctrl, qid, cid) -> (ts, op, cpu, step, gap, comm)
        self.busy = {}          # ctrl -> commands in flight
        self.idle_since = {}    # ctrl -> ts the controller became idle
        self.qbusy = {}         # (ctrl, qid) -> in flight
        self.qmax = {}          # (ctrl, qid) -> max in flight
        self.qstat = {}         # (ctrl, qid) -> Stat
        self.qcpu = {}          # (ctrl, qid) -> {submit cpu: n}
        self.ccpu = {}          # (ctrl, qid) -> {complete cpu: n}
        self.sqpend = {}        # (ctrl, qid) -> max commands not yet fetched by the controller
        self.opstat = {}        # op name -> Stat
        self.lat = array("q")
        self.cross = 0
        self.rate = [0] * ctx.nbuckets
        self.qd = [0] * ctx.nbuckets
        self.top = TopN(ctx.opts.top)
        self.wake = []          # [t_s, ctrl, gap_ms, lat_ms, qid, op]
        self.errors = []
        self.retries = 0
        self.aen = []
        self.ctrls = {}         # name -> nvmectrl marker fields
        self.steps = []
        self.cur = None
        self.outside = Step("(步骤之外)", "", ctx.t0)
        self.probes = Probes(ctx, "nvmek_", self.PROBES)

    def handlers(self):
        h = super().handlers()
        self.probes.handlers(h)
        return h

    def has_data(self):
        return bool(self.lat) or bool(self.probes.stats) or bool(self.aen)

    def mark_nvmectrl(self, ev, f):
        self.ctrls[f.get("name", "?")] = f

    def user_mark(self, ev, text):
        m = STEP_RE.match(text)
        if not m:
            return
        tag, name, what = m.groups()
        if what == "begin":
            if self.cur:
                self.cur.t1 = ev.ts
            self.cur = Step(name, tag, ev.ts)
            self.steps.append(self.cur)
        elif self.cur and self.cur.name == name:
            self.cur.t1 = ev.ts
            self.cur.failed = what == "fail"
            self.cur = None

    def _qdepth(self, qid):
        if qid == 0:
            return NVME_AQ_DEPTH
        for c in self.ctrls.values():
            if c.get("qdepth", "").isdigit():
                return int(c["qdepth"])
        return 1024

    def on_nvme_setup_cmd(self, ev):
        f = ev.f
        ctrl = f["ctrl_id"]
        qid = int(f["qid"])
        ts = ev.ts
        gap = None
        n = self.busy.get(ctrl, 0)
        if n == 0:
            # the first command of a controller: idle since at least the trace start
            since = self.idle_since.get(ctrl, self.ctx.t0)
            if ts - since >= GAP_MIN_NS:
                gap = (ts - since, ctrl not in self.idle_since)
        self.busy[ctrl] = n + 1
        q = (ctrl, qid)
        qn = self.qbusy.get(q, 0) + 1
        self.qbusy[q] = qn
        if qn > self.qmax.get(q, 0):
            self.qmax[q] = qn
        c = self.qcpu.setdefault(q, {})
        c[ev.cpu] = c.get(ev.cpu, 0) + 1
        self.inflight[(ctrl, qid, f["cid"])] = (ts, num(f["opcode"]), ev.cpu,
                                                self.cur or self.outside, gap, ev.comm)
        b = self.ctx.bucket(ts)
        tot = sum(self.busy.values())
        if tot > self.qd[b]:
            self.qd[b] = tot

    def on_nvme_complete_rq(self, ev):
        f = ev.f
        ctrl = f["ctrl_id"]
        qid = int(f["qid"])
        r = self.inflight.pop((ctrl, qid, f["cid"]), None)
        if r is None:
            return          # submitted before the capture window
        ts0, op, cpu, step, gap, comm = r
        ts = ev.ts
        d = ts - ts0
        n = self.busy[ctrl] - 1
        self.busy[ctrl] = n
        if n == 0:
            self.idle_since[ctrl] = ts
        q = (ctrl, qid)
        self.qbusy[q] -= 1
        self.qstat.setdefault(q, Stat()).add(d, self.ctx.rel(ts0))
        c = self.ccpu.setdefault(q, {})
        c[ev.cpu] = c.get(ev.cpu, 0) + 1
        name = op_name(qid, op)
        self.opstat.setdefault(name, Stat()).add(d, self.ctx.rel(ts0))
        cross = ev.cpu != cpu
        self.cross += cross
        self.lat.append(d)
        step.add(d, cross)
        self.rate[self.ctx.bucket(ts0)] += 1
        self.top.add(d, (self.ctx.rel(ts0), qid, name, f["cid"], comm, cpu, ev.cpu))
        if gap is not None:
            self.wake.append([self.ctx.rel(ts0), ctrl, gap[0] / NS_PER_MS, d / NS_PER_MS, qid, name,
                              "≥（从 trace 开始算）" if gap[1] else ""])
        status = num(f.get("status", "0"))
        retries = num(f.get("retries", "0"))
        self.retries += retries > 0
        if status and len(self.errors) < 2000:
            self.errors.append([self.ctx.rel(ts0), qid, name, f["cid"], "0x%x" % status, retries,
                                d / NS_PER_MS])

    def on_nvme_sq(self, ev):
        f = ev.f
        qid = int(f["qid"])
        q = (f["ctrl_id"], qid)
        pend = (int(f["sq_tail"]) - int(f["sq_head"])) % self._qdepth(qid)
        if pend > self.sqpend.get(q, 0):
            self.sqpend[q] = pend

    def on_nvme_async_event(self, ev):
        if len(self.aen) < 1000:
            self.aen.append([self.ctx.rel(ev.ts), ev.f.get("ctrl_id", ""), ev.f.get("result", "")])

    def _apst_edges(self):
        t1, t2 = 100, 2000
        for c in self.ctrls.values():
            if c.get("apst_t1_ms", "").isdigit():
                t1 = int(c["apst_t1_ms"])
            if c.get("apst_t2_ms", "").isdigit():
                t2 = int(c["apst_t2_ms"])
        return t1, t2

    def headline(self):
        if not self.lat:
            return []
        lat = sorted(self.lat)
        return [tile("NVMe 命令延迟 p99", percentile(lat, 99) / 1000, "us",
                     "%d 个命令" % len(lat))]

    def _step_row(self, s):
        lat = sorted(s.lat)
        t1 = s.t1 or self.ctx.t1
        dur = max(t1 - s.t0, 1) / NS_PER_S
        n = len(lat)
        return [s.name + (" (fail)" if s.failed else ""), self.ctx.rel(s.t0), dur, n, n / dur,
                sum(lat) / n / 1000 if n else 0, percentile(lat, 50) / 1000,
                percentile(lat, 99) / 1000, (lat[-1] if lat else 0) / 1000,
                sum(lat) / (dur * NS_PER_S), 100.0 * s.cross / n if n else 0]

    @staticmethod
    def _cpus(d):
        tot = sum(d.values()) or 1
        return " ".join("%d:%.0f%%" % (c, 100.0 * n / tot)
                        for c, n in sorted(d.items(), key=lambda kv: -kv[1])[:3])

    def result(self):
        ctx = self.ctx
        out = []
        if self.ctrls:
            cols = ["name", "pci", "model", "fw", "queues", "qdepth", "apst_tol_us", "apst_t1_ms",
                    "apst_t2_ms"]
            out.append(table("NVMe 控制器（采集开始时）", [(c, c, "str") for c in cols],
                             [[c.get(k, "") for k in cols] for c in self.ctrls.values()],
                             sort=None, note="apst_tol_us = power/pm_qos_latency_tolerance_us，"
                             "0 表示关闭 APST；apst_t1/t2 = nvme_core apst_primary/secondary_timeout_ms"))
        if self.lat:
            secs = ctx.window / NS_PER_S
            lat = sorted(self.lat)
            n = len(lat)
            out.append(tiles([
                tile("命令", n, "int", "%.0f /s（整个窗口）" % (n / secs)),
                tile("延迟 p50 / p99", "%.1f / %.1f us" % (percentile(lat, 50) / 1000,
                                                       percentile(lat, 99) / 1000), "str"),
                tile("最大延迟", lat[-1] / 1000, "us"),
                tile("跨 CPU 完成", 100.0 * self.cross / n, "pct",
                     "完成 CPU ≠ 提交 CPU（中断亲和性）"),
                tile("错误 / 重试", "%d / %d" % (len(self.errors), self.retries), "str"),
                tile("空闲后唤醒", len(self.wake), "int", "空闲 ≥ 1 ms 后的第一个命令"),
            ]))
            steps = [s for s in self.steps if s.lat]
            if self.outside.lat:
                steps.append(self.outside)
            if steps and (len(steps) > 1 or steps[0] is not self.outside):
                out.append(table("按步骤", [
                    ("step", "步骤", "str"), ("t", "开始 s", "f6"), ("dur", "时长 s", "f3"),
                    ("n", "命令", "int"), ("iops", "IOPS", "f0"), ("avg", "平均 us", "f1"),
                    ("p50", "p50 us", "f1"), ("p99", "p99 us", "f1"), ("max", "最大 us", "f1"),
                    ("qd", "平均在途", "f1"), ("cross", "跨 CPU %", "f1")],
                    [self._step_row(s) for s in steps], sort=None, desc=False,
                    note="按 trace_marker 的 <X>_STEP <name> begin..end 切分，命令归入提交时所在的步骤；"
                         "平均在途 = 延迟总和 / 步骤时长（Little 定律）"))
            out.append(table("按队列", [
                ("q", "队列", "str"), ("n", "命令", "int"), ("share", "占比 %", "f1"),
                ("avg", "平均 us", "f1"), ("max", "最大 us", "f1"), ("qd", "最大在途", "int"),
                ("sq", "SQ 未取走 max", "int"), ("sub", "提交 CPU", "str"),
                ("cpl", "完成 CPU", "str")],
                [["nvme%s q%d" % q, s.n, 100.0 * s.n / n, s.avg / 1000, s.max / 1000,
                  self.qmax.get(q, 0), self.sqpend.get(q, 0), self._cpus(self.qcpu.get(q, {})),
                  self._cpus(self.ccpu.get(q, {}))] for q, s in sorted(self.qstat.items())],
                sort=None, desc=False,
                note="q0 是 admin 队列；SQ 未取走 = 完成时 (sq_tail - CQE.sq_head) mod 队列深度，"
                     "即已写 doorbell 但控制器还没取走的命令数"))
            out.append(table("按命令", [
                ("op", "命令", "str"), ("n", "次数", "int"), ("avg", "平均 us", "f1"),
                ("max", "最大 us", "f1"), ("at", "最大值时刻 s", "f6")],
                [[k, s.n, s.avg / 1000, s.max / 1000, s.max_at] for k, s in self.opstat.items()],
                sort="n"))
            out.append(line("命令速率", "IOPS", [("提交", rate_points(self.rate, ctx))], fmt="f0"))
            bsec = ctx.bucket_ns() / NS_PER_S
            out.append(line("在途命令（每个时间段的最大值）", "个",
                            [("在途", step_points([(i * bsec, v) for i, v in enumerate(self.qd)],
                                                ctx.window / NS_PER_S))],
                            step=True, fmt="f0"))
            out.append(hist("命令延迟分布", "命令", lat_hist(lat)))
        if self.wake:
            t1, t2 = self._apst_edges()
            classes = [("1ms–%dms" % t1, 1, t1), ("%dms–%dms" % (t1, t2), t1, t2),
                       ("≥%dms" % t2, t2, float("inf"))]
            rows = []
            for label, lo, hi in classes:
                v = sorted(w[3] for w in self.wake if lo <= w[2] < hi)
                if v:
                    rows.append([label, len(v), sum(v) / len(v), percentile(v, 50), v[-1]])
            out.append(table("空闲后的第一个命令（按空闲时长）", [
                ("gap", "空闲时长", "str"), ("n", "次数", "int"), ("avg", "平均延迟 ms", "f3"),
                ("p50", "p50 ms", "f3"), ("max", "最大 ms", "f3")], rows, sort=None, desc=False,
                note="控制器上没有在途命令超过 1 ms 后提交的第一个命令。分档边界取自 APST 的 "
                     "primary / secondary timeout：空闲超过它们后盘会自主进入更深的省电状态，"
                     "下一个命令要付退出延迟（ASPM L1 退出也算在里面）"))
            out.append(table("空闲后唤醒最慢 Top %d" % ctx.opts.top, [
                ("t", "提交 s", "f6"), ("ctrl", "控制器", "str"), ("gap", "空闲 ms", "f1"),
                ("d", "延迟 ms", "f3"), ("q", "队列", "id"), ("op", "命令", "str"),
                ("note", "空闲时长说明", "str")],
                sorted(self.wake, key=lambda w: -w[3])[:ctx.opts.top], sort="d"))
        if self.lat:
            out.append(table("最慢的命令 Top %d" % ctx.opts.top, [
                ("t", "提交 s", "f6"), ("q", "队列", "id"), ("op", "命令", "str"),
                ("cid", "cid", "str"), ("d", "延迟 us", "f1"), ("comm", "提交者", "str"),
                ("sc", "提交 CPU", "id"), ("cc", "完成 CPU", "id")],
                [[p[0], p[1], p[2], p[3], v / 1000, p[4], p[5], p[6]]
                 for v, p in self.top.items()], sort="d"))
        if self.errors:
            out.append(table("出错的命令", [
                ("t", "提交 s", "f6"), ("q", "队列", "id"), ("op", "命令", "str"),
                ("cid", "cid", "str"), ("st", "status", "str"), ("r", "retries", "int"),
                ("d", "延迟 ms", "f3")], self.errors, sort=None, desc=False))
        if self.aen:
            out.append(table("Async Event", [("t", "时间 s", "f6"), ("c", "控制器", "str"),
                                             ("r", "result", "str")], self.aen, sort=None,
                             desc=False))
        out += self.probes.widgets("NVMe 驱动")
        return out


@register
class Pcie(Analyzer):
    name = "pcie"
    title = "PCIe"
    order = 56

    PROBES = ["aer_isr", "pcie_do_recovery", "pci_reset_function", "pci_reset_bus",
              "pcie_retrain_link", "pcie_set_target_speed", "pcie_aspm_pm_state_change",
              "qcom_pcie_suspend_noirq", "qcom_pcie_resume_noirq"]

    def __init__(self, ctx):
        super().__init__(ctx)
        self.devs = []
        self.aer = {}           # bdf -> {"start": f, "stop": f}
        self.policy = ""
        self.link = []
        self.hp = []
        self.ltssm = []
        self.probes = Probes(ctx, "pcik_", self.PROBES)

    def handlers(self):
        h = super().handlers()
        self.probes.handlers(h)
        return h

    def has_data(self):
        return bool(self.devs or self.link or self.hp or self.ltssm or self.probes.stats)

    def mark_pcidev(self, ev, f):
        self.devs.append(f)

    def mark_aer(self, ev, f):
        self.aer.setdefault(f.get("bdf", "?"), {})[f.get("when", "")] = f

    def mark_aspm(self, ev, f):
        self.policy = f.get("policy", "")

    def on_pcie_link_event(self, ev):
        f = ev.f
        r = num(f["reason"])
        self.link.append([self.ctx.rel(ev.ts), f.get("port_name", ""),
                          LINK_REASON[r] if r < len(LINK_REASON) else str(r),
                          speed(f.get("cur_bus_speed")), speed(f.get("max_bus_speed")),
                          f.get("width", ""), f.get("flit_mode", ""),
                          lnksta(f.get("link_status", "0"))])

    def on_pci_hp_event(self, ev):
        f = ev.f
        e = num(f["event"])
        self.hp.append([self.ctx.rel(ev.ts), f.get("port_name", ""), f.get("slot", ""),
                        HP_EVENT[e] if e < len(HP_EVENT) else str(e)])

    def on_pcie_ltssm_state_transition(self, ev):
        f = ev.f
        if len(self.ltssm) < 5000:
            self.ltssm.append([self.ctx.rel(ev.ts), f.get("dev_name", ""), f.get("state", ""),
                               speed(f.get("rate"))])

    def _aer_rows(self):
        rows = []
        for bdf, w in sorted(self.aer.items()):
            a, b = w.get("start", {}), w.get("stop", {})
            row = [bdf]
            for k in ("cor", "nonfatal", "fatal"):
                x, y = a.get(k, ""), b.get(k, "")
                row += [y or x, int(y) - int(x) if x.isdigit() and y.isdigit() else ""]
            rows.append(row)
        return rows

    def headline(self):
        rows = self._aer_rows()
        new = sum(sum(v for v in r[2::2] if isinstance(v, int)) for r in rows)
        if not rows and not self.link:
            return []
        return [tile("PCIe AER 新增", new, "int", "采集期间新增的 AER 错误"),
                tile("PCIe 链路事件", len(self.link), "int")]

    def result(self):
        out = []
        aer = self._aer_rows()
        out.append(tiles([
            tile("PCI 设备", len(self.devs), "int"),
            tile("ASPM 策略", self.policy or "-", "str", "pcie_aspm.policy"),
            tile("AER 新增", sum(sum(v for v in r[2::2] if isinstance(v, int)) for r in aer),
                 "int", "采集结束 - 开始"),
            tile("链路事件", len(self.link), "int", "pci:pcie_link_event"),
            tile("热插拔事件", len(self.hp), "int"),
            tile("LTSSM 跳转", len(self.ltssm), "int", "只有部分 host 驱动上报"),
        ]))
        if self.devs:
            cols = [("bdf", "BDF", "str"), ("id", "vendor:device", "str"), ("class", "class", "str"),
                    ("driver", "驱动", "str"), ("current_link_speed", "速率 GT/s", "str"),
                    ("max_link_speed", "最大", "str"), ("current_link_width", "宽度", "str"),
                    ("max_link_width", "最大", "str"), ("l1_aspm", "L1", "str"),
                    ("l1_1_aspm", "L1.1", "str"), ("l1_2_aspm", "L1.2", "str"),
                    ("power", "电源", "str")]
            rows = []
            for d in self.devs:
                rows.append([d.get(k, "") for k, _, _ in cols])
            out.append(table("PCI 设备 / 链路（采集开始时）", cols, rows, sort=None, desc=False,
                             note="速率低于最大值时，瓶颈在这一级或上游；L1 / L1.x 来自 link/*_aspm，"
                                  "只有链路下游端的设备有"))
        if aer:
            out.append(table("AER 计数", [
                ("bdf", "BDF", "str"), ("cor", "correctable", "str"), ("dcor", "新增", "str"),
                ("nf", "nonfatal", "str"), ("dnf", "新增", "str"), ("fa", "fatal", "str"),
                ("dfa", "新增", "str")], aer, sort=None, desc=False,
                note="aer_dev_* 的 TOTAL，新增 = 采集结束 - 开始"))
        if self.link:
            out.append(table("链路事件", [
                ("t", "时间 s", "f6"), ("port", "端口", "str"), ("why", "原因", "str"),
                ("cur", "速率 GT/s", "str"), ("max", "最大", "str"), ("w", "宽度", "str"),
                ("flit", "flit", "str"), ("st", "LnkSta", "str")], self.link, sort=None,
                desc=False))
        if self.hp:
            out.append(table("热插拔事件", [
                ("t", "时间 s", "f6"), ("port", "端口", "str"), ("slot", "slot", "str"),
                ("e", "事件", "str")], self.hp, sort=None, desc=False))
        if self.ltssm:
            out.append(table("LTSSM 状态跳转", [
                ("t", "时间 s", "f6"), ("dev", "控制器", "str"), ("s", "状态", "str"),
                ("r", "速率 GT/s", "str")], self.ltssm, sort=None, desc=False, limit=500))
        out += self.probes.widgets("PCIe 错误恢复 / 复位")
        return out
