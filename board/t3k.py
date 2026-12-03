#!/usr/bin/env python3
"""
t3k.py - drive the board through the t3000 Windows bridge (adb over TCP).

    t3k.py shell 'uname -a'
    t3k.py push <linux-path> <board-path>
    t3k.py pull <board-path> <linux-dir>
    t3k.py bg '<board command>'        # detached, survives the adb shell exit

Linux paths under /local/mnt/workspace/yyj/develop_linux are translated to the
Z:\\yyj share that the Windows host sees.
"""
import argparse
import hashlib
import os
import sys
import time

T3K = "/local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/ai_agent/t3000/client"
sys.path.insert(0, T3K)
from linux_client import BridgeClient  # noqa: E402

LINUX_ROOT = "/local/mnt/workspace/yyj/develop_linux"
WIN_ROOT = "Z:\\yyj"


def win_path(p):
    p = os.path.realpath(p)
    if not p.startswith(LINUX_ROOT + "/"):
        sys.exit(f"{p} is not under {LINUX_ROOT}, the Windows host cannot see it")
    return WIN_ROOT + p[len(LINUX_ROOT):].replace("/", "\\")


def show(r):
    out = (r or {}).get("stdout", "") + (r or {}).get("stderr", "")
    sys.stdout.write(out if out.endswith("\n") or not out else out + "\n")
    return r or {}


def _md5(path):
    h = hashlib.md5()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def _remote_md5(c, remote):
    """{remote file: md5} of a board file or of every file below a board directory."""
    r = c.adb("shell find %s -type f -exec md5sum {} +" % remote, timeout=120) or {}
    out = {}
    for ln in r.get("stdout", "").splitlines():
        p = ln.split(None, 1)
        if len(p) == 2 and len(p[0]) == 32:
            out[p[1].strip()] = p[0]
    return out


def push_checked(c, local, remote, timeout=120, tries=5):
    """adb push, then compare md5 on the board and push again what differs.

    The Windows side reads the file through the Z: SMB share, which can still serve the
    old content for a while after the file was rewritten here: the push then reports
    success but the board gets the previous version."""
    local = os.path.realpath(local)
    if not os.path.exists(local):
        sys.exit("push: %s does not exist" % local)
    if os.path.isdir(local):
        want = {}
        for d, _, files in os.walk(local):
            for n in files:
                p = os.path.join(d, n)
                if not os.path.islink(p):
                    want[remote.rstrip("/") + "/" + os.path.relpath(p, local)] = p
    else:
        want = {remote: local}
    if os.path.isdir(local):
        # "adb push DIR REMOTE" puts DIR inside REMOTE when REMOTE exists already: push to
        # a fresh path and merge it on the board instead
        if remote.rstrip("/") in ("", "/"):
            sys.exit("push: refusing to push a directory to /")
        tmp = remote.rstrip("/") + ".push-tmp"
        show(c.adb("shell rm -rf " + tmp, timeout=60))
        r = show(c.adb_push(win_path(local), tmp, timeout=timeout))
        show(c.adb("shell mkdir -p %s && cp -a %s/. %s/ && rm -rf %s" % (remote, tmp, remote, tmp),
                   timeout=timeout))
    else:
        r = show(c.adb_push(win_path(local), remote, timeout=timeout))
    for i in range(tries):
        have = _remote_md5(c, remote)
        bad = [rp for rp, lp in want.items() if have.get(rp) != _md5(lp)]
        if not bad:
            return r
        print("push: %d file(s) differ on the board (stale SMB cache?), pushing again" % len(bad),
              file=sys.stderr)
        time.sleep(2 * (i + 1))
        for rp in bad:
            r = c.adb_push(win_path(want[rp]), rp, timeout=timeout) or {}
    sys.exit("push: %s still differs on the board after %d tries" % (", ".join(bad), tries))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="10.64.68.116")
    ap.add_argument("--timeout", type=int, default=120)
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("shell")
    s.add_argument("command")
    s = sub.add_parser("bg")
    s.add_argument("command")
    s = sub.add_parser("push")
    s.add_argument("local")
    s.add_argument("remote")
    s = sub.add_parser("pull")
    s.add_argument("remote")
    s.add_argument("local")
    sub.add_parser("wait")
    a = ap.parse_args()

    c = BridgeClient(host=a.host, recv_timeout=a.timeout + 30)
    c.connect()
    try:
        if a.cmd == "shell":
            r = show(c.adb("shell " + a.command, timeout=a.timeout))
        elif a.cmd == "bg":
            # plain "cmd &" or setsid jobs die with the adb shell; start-stop-daemon -b survives
            r = show(c.adb("shell start-stop-daemon -S -b -x /bin/sh -- -c '" + a.command + "'",
                         timeout=a.timeout))
        elif a.cmd == "push":
            r = push_checked(c, a.local, a.remote, timeout=a.timeout)
        elif a.cmd == "pull":
            os.makedirs(a.local, exist_ok=True)
            os.chmod(a.local, 0o777)  # the Windows side cannot write 755 dirs
            r = show(c.adb_pull(a.remote, local=win_path(a.local), timeout=a.timeout))
        elif a.cmd == "wait":
            r = show(c.adb("wait-for-device", timeout=a.timeout))
    finally:
        c.disconnect()
    rc = r.get("returncode", 0 if r.get("status") == "ok" else 1)
    sys.exit(rc if isinstance(rc, int) else 0)


if __name__ == "__main__":
    main()
