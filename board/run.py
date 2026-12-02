#!/usr/bin/env python3
"""
run.py - one sysperf capture on the board through the t3000 bridge, then analyse it.

    run.py <name> [--workload board/mix.sh] [--serve] -- <sysperf-record.sh options>

  1. push bin/trace-cmd, sysperf-record.sh (and the workload) to /sysperf_bin
  2. run sysperf-record.sh detached (start-stop-daemon), poll its log
  3. pull /sysperf/<name> into data/<name>
  4. sysperf.py analyze data/<name>  ->  data/<name>/report/report.html

examples:
  run.py idle -- -t 10
  run.py mix --workload board/mix.sh -- -m all
  run.py kp --workload board/mix.sh -- -m sched,display -k 'p:my_commit msm_atomic_commit_tail'
  run.py kms --workload board/kms_steps.sh --push <dir>/kms_steps -- -m sched,irq,kms
"""
import argparse
import os
import shlex
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
TOP = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import t3k  # noqa: E402

BIN = "/sysperf_bin"
OUT = "/sysperf"


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("name", help="capture name: board /sysperf/<name>, host data/<name>")
    ap.add_argument("--host", default="10.64.68.116")
    ap.add_argument("--workload", help="script to push and run as the traced command")
    ap.add_argument("--push", action="append", default=[], metavar="LOCAL[:REMOTE]",
                    help="extra file for the workload (test binary, data), may be repeated; "
                         "default REMOTE is %s/<basename>" % BIN)
    ap.add_argument("--timeout", type=int, default=600, help="seconds to wait for the capture")
    ap.add_argument("--no-analyze", action="store_true")
    ap.add_argument("--serve", action="store_true", help="serve the report afterwards")
    argv = sys.argv[1:]
    rec = []
    if "--" in argv:            # everything after -- goes to sysperf-record.sh
        i = argv.index("--")
        argv, rec = argv[:i], argv[i + 1:]
    a = ap.parse_args(argv)

    c = t3k.BridgeClient(host=a.host, recv_timeout=180)
    c.connect()
    t3k.show(c.adb("wait-for-device", timeout=120))
    t3k.show(c.adb("shell mkdir -p %s %s" % (BIN, OUT)))
    for src, dst in ((os.path.join(TOP, "bin", "trace-cmd"), BIN + "/trace-cmd"),
                     (os.path.join(TOP, "sysperf-record.sh"), BIN + "/sysperf-record.sh")):
        t3k.push_checked(c, src, dst, timeout=120)
    for p in a.push:
        src, _, dst = p.partition(":")
        dst = dst or BIN + "/" + os.path.basename(src)
        t3k.push_checked(c, src, dst, timeout=300)
        t3k.show(c.adb("shell chmod 755 " + dst))
    wl = []
    if a.workload:
        wl = ["--", "sh", BIN + "/" + os.path.basename(a.workload)]
        t3k.push_checked(c, a.workload, wl[2], timeout=120)

    # the record options may hold spaces, quotes and $ (kprobe definitions): pass them in a
    # pushed job script instead of through the adb / start-stop-daemon command line
    d = "%s/%s" % (OUT, a.name)
    log = d + ".log"
    argv = ["sh", BIN + "/sysperf-record.sh", "-o", d] + rec + wl
    job = os.path.join(TOP, "data", ".job_%s.sh" % a.name)
    os.makedirs(os.path.dirname(job), exist_ok=True)
    os.chmod(os.path.dirname(job), 0o777)
    with open(job, "w") as f:
        f.write("#!/bin/sh\nrm -rf %s\n%s > %s 2>&1\necho SYSPERF_DONE rc=$? >> %s\n"
                % (d, " ".join(shlex.quote(x) for x in argv), log, log))
    # just written: the one most likely to come through the SMB share stale
    t3k.push_checked(c, job, BIN + "/job.sh", timeout=60)
    t3k.show(c.adb("shell chmod 755 %s/trace-cmd %s/sysperf-record.sh" % (BIN, BIN)))
    t3k.show(c.adb("shell start-stop-daemon -S -b -x /bin/sh -- %s/job.sh" % BIN))
    t0 = time.time()
    tail = ""
    while time.time() - t0 < a.timeout:
        time.sleep(3)
        r = c.adb("shell tail -n 3 " + log, timeout=30) or {}
        tail = r.get("stdout", "")
        print("[%3ds] %s" % (time.time() - t0, tail.strip().splitlines()[-1] if tail.strip() else ""),
              flush=True)
        if "SYSPERF_DONE" in tail:
            break
    else:
        sys.exit("capture did not finish in %ds" % a.timeout)
    print(c.adb("shell cat " + log).get("stdout", ""))

    local = os.path.join(TOP, "data")
    os.makedirs(local, exist_ok=True)
    os.chmod(local, 0o777)
    t3k.show(c.adb_pull(d, local=t3k.win_path(local), timeout=600))
    c.disconnect()
    if "rc=0" not in tail:
        print("warning: sysperf-record.sh failed, see the log above", file=sys.stderr)
    if a.no_analyze:
        return
    cmd = [sys.executable, "-I", os.path.join(TOP, "sysperf.py"), "analyze",
           os.path.join(local, a.name), "-q"]
    if a.serve:
        cmd.append("--serve")
    sys.exit(subprocess.call(cmd))


if __name__ == "__main__":
    main()
