#!/bin/bash
# run_ssh.sh - one sysperf capture on a board reachable over ssh, then analyse it.
#
#   board/run_ssh.sh <name> [-w workload.sh] [-p local[:remote]]... [-s] -- <sysperf-record.sh options>
#
#   BOARD=debian@10.64.69.88 (default)   needs passwordless sudo on the board
#
#   board/run_ssh.sh idle -- -t 10
#   board/run_ssh.sh mix -w board/mix.sh -- -m all
#   board/run_ssh.sh kms -w board/kms_steps.sh -p ./kms_steps -- -m sched,irq,kms -b 32768
set -e
TOP=$(cd "$(dirname "$0")/.." && pwd)
BOARD=${BOARD:-debian@10.64.69.88}
BIN=/sysperf_bin
OUT=/sysperf

[ $# -ge 1 ] || { sed -n '2,11p' "$0"; exit 1; }
NAME=$1; shift
WL=""; PUSH=(); SERVE=""
while [ $# -gt 0 ] && [ "$1" != "--" ]; do
	case $1 in
	-w) WL=$2; shift 2 ;;
	-p) PUSH+=("$2"); shift 2 ;;
	-s) SERVE=--serve; shift ;;
	*) echo "unknown option $1" >&2; exit 1 ;;
	esac
done
[ "$1" = "--" ] && shift

# one ssh connection for all steps (one password prompt)
CTL=$(mktemp -u /tmp/sysperf-ssh.XXXX)
SSH=(-o ControlMaster=auto -o ControlPath="$CTL" -o ControlPersist=60)
trap 'ssh "${SSH[@]}" -O exit "$BOARD" 2>/dev/null || true' EXIT

STAGE=/tmp/sysperf_stage
ssh -x "${SSH[@]}" "$BOARD" "rm -rf $STAGE && mkdir -p $STAGE"
FILES=("$TOP/bin/trace-cmd" "$TOP/sysperf-record.sh")
[ -n "$WL" ] && FILES+=("$WL")
scp "${SSH[@]}" -q "${FILES[@]}" "$BOARD:$STAGE/"
MV="sudo mkdir -p $BIN $OUT && sudo cp $STAGE/* $BIN/ && sudo chmod 755 $BIN/*"
i=0
for p in "${PUSH[@]}"; do
	i=$((i + 1))
	src=${p%%:*}; dst=${p#*:}; [ "$dst" = "$p" ] && dst=$BIN/$(basename "$src")
	scp "${SSH[@]}" -q "$src" "$BOARD:$STAGE/.push$i"
	MV="$MV && sudo install -D -m 755 $STAGE/.push$i $dst"
done
ssh -x "${SSH[@]}" "$BOARD" "$MV"

CMD=(sudo sh $BIN/sysperf-record.sh -o "$OUT/$NAME" "$@")
[ -n "$WL" ] && CMD+=(-- sh "$BIN/$(basename "$WL")")
ssh -x "${SSH[@]}" "$BOARD" "sudo rm -rf $OUT/$NAME; $(printf '%q ' "${CMD[@]}"); rc=\$?; sudo chmod -R a+rX $OUT; exit \$rc" ||
	echo "warning: sysperf-record.sh failed" >&2

mkdir -p "$TOP/data"
rm -rf "${TOP:?}/data/$NAME"
scp "${SSH[@]}" -rq "$BOARD:$OUT/$NAME" "$TOP/data/"
python3 -I "$TOP/sysperf.py" analyze "$TOP/data/$NAME" -q $SERVE
