#!/bin/sh
# SPDX-License-Identifier: GPL-2.0
#
# sysperf-record.sh - system level performance capture based on trace-cmd.
#
# Runs on the target (busybox sh is enough). Enables the ftrace events of the
# selected modules and, while recording, periodically writes /proc counters
# (meminfo, vmstat, PSI, /proc/stat, per-process RSS) into trace_marker so that
# counters and events share one clock and one trace.dat.
#
# Analyse the result on the host with:  sysperf.py analyze <dir>/trace.dat

ALL_MODS="sched irq freq idle mem block wq gpu display kms nvme pcie"

usage() {
	cat <<EOF
usage: $0 [options] [-- command [args]]

  -t sec      record duration (default 10), ignored when a command is given
  -m mods     comma separated modules (default sched,irq,freq,idle,mem)
              available: $ALL_MODS syscall all
              (kms adds kprobes on the KMS ioctls, panel/bridge power and
              DPU/MDSS runtime PM; nvme / pcie add kprobes on the reset,
              timeout and error recovery paths and snapshot the PCI devices
              and AER counters; mark test steps with
              echo "<X>_STEP <name> begin|end" > trace_marker)
  -e sys:evt  extra event, may be repeated (e.g. -e kprobes/myprobe -e msm)
  -k 'def'    kprobe_events line, may be repeated, e.g.
              -k 'p:my_commit msm_atomic_commit_tail state=\$arg1:x64'
              created before and removed after recording, and recorded.
              Never remove dynamic events while recording: the kernel then
              clears the whole ring buffer.
  -o dir      output directory (default /sysperf/<timestamp>)
  -b kb       per-cpu ring buffer size in KB (default 8192)
  -i ms       counter sampling interval (default 200)
  -r ms       per-process RSS sampling interval, 0 disables (default 1000)
  -T path     trace-cmd binary (default: next to this script, then PATH)
  -h          this help

examples:
  $0 -t 20
  $0 -m all -t 5 -o /sysperf/boot
  $0 -m sched,gpu -- /usr/bin/glmark2-es2-drm
EOF
	exit "${1:-0}"
}

mod_events() {
	case "$1" in
	sched)	echo "sched:sched_switch sched:sched_wakeup sched:sched_wakeup_new
		      sched:sched_waking sched:sched_migrate_task sched:sched_process_fork
		      sched:sched_process_exec sched:sched_process_exit
		      task:task_newtask task:task_rename" ;;
	irq)	echo "irq:irq_handler_entry irq:irq_handler_exit
		      irq:softirq_entry irq:softirq_exit" ;;
	freq)	echo "power:cpu_frequency power:cpu_frequency_limits" ;;
	idle)	echo "power:cpu_idle" ;;
	mem)	echo "vmscan:mm_vmscan_direct_reclaim_begin vmscan:mm_vmscan_direct_reclaim_end
		      vmscan:mm_vmscan_kswapd_wake vmscan:mm_vmscan_kswapd_sleep
		      compaction:mm_compaction_begin compaction:mm_compaction_end
		      oom:mark_victim" ;;
	block)	echo "block:block_rq_issue block:block_rq_complete" ;;
	wq)	echo "workqueue:workqueue_execute_start workqueue:workqueue_execute_end" ;;
	gpu)	echo "drm_msm_gpu:msm_gpu_submit drm_msm_gpu:msm_gpu_submit_flush
		      drm_msm_gpu:msm_gpu_submit_retired drm_msm_gpu:msm_gpu_freq_change
		      drm_msm_gpu:msm_gmu_freq_change drm_msm_gpu:msm_gpu_suspend
		      drm_msm_gpu:msm_gpu_resume drm_msm_gpu:msm_gem_shrink power:gpu_frequency" ;;
	display) echo "drm:drm_vblank_event dpu:dpu_kms_commit dpu:dpu_enc_kickoff
		      dpu:dpu_crtc_frame_event_done dpu:dpu_enc_frame_done_cb
		      dpu:dpu_enc_frame_done_timeout dpu:dpu_enc_underrun_cb
		      dpu:dpu_core_perf_update_clk" ;;
	# KMS commit path: everything of "display" plus the msm atomic commit, DPU
	# plane/mixer setup, CTL flush, modeset (encoder/crtc/RM) and runtime PM
	kms)	echo "$(mod_events display)
		      drm:drm_vblank_event_queued drm:drm_vblank_event_delivered
		      drm_msm_atomic:msm_atomic_commit_tail_start drm_msm_atomic:msm_atomic_commit_tail_finish
		      drm_msm_atomic:msm_atomic_wait_flush_start drm_msm_atomic:msm_atomic_wait_flush_finish
		      drm_msm_atomic:msm_atomic_flush_commit
		      drm_msm_atomic:msm_atomic_async_commit_start drm_msm_atomic:msm_atomic_async_commit_finish
		      dpu:dpu_crtc_setup_mixer dpu:dpu_plane_disable dpu:dpu_crtc_setup_lm_bounds
		      dpu:dpu_hw_ctl_trigger_pending_flush dpu:dpu_enc_trigger_flush
		      dpu:dpu_enc_enable dpu:dpu_enc_disable dpu:dpu_enc_mode_set
		      dpu:dpu_crtc_enable dpu:dpu_crtc_disable dpu:dpu_crtc_complete_commit
		      dpu:dpu_rm_reserve_lms dpu:dpu_rm_reserve_ctls dpu:dpu_rm_reserve_intf
		      dpu:dpu_perf_crtc_update
		      rpm:rpm_suspend rpm:rpm_resume rpm:rpm_return_int" ;;
	syscall) echo "raw_syscalls:sys_enter raw_syscalls:sys_exit" ;;
	nvme)	echo "nvme:nvme_setup_cmd nvme:nvme_complete_rq nvme:nvme_sq nvme:nvme_async_event" ;;
	pcie)	echo "pci:pcie_link_event pci:pci_hp_event pci_controller:pcie_ltssm_state_transition" ;;
	*)	echo "unknown module: $1" >&2; usage 1 ;;
	esac
}

# kprobes a module needs because there is no tracepoint (same syntax as -k).
# Entry "kms_<f>" and return "kms_<f>_ret" are paired by the analyzer. Symbols
# missing from this kernel (or not loaded modules) are skipped.
mod_probes() {
	case "$1" in
	kms)
		for f in drm_mode_atomic_ioctl drm_mode_setcrtc drm_mode_setplane \
			drm_mode_page_flip_ioctl drm_mode_cursor_ioctl drm_mode_obj_set_property_ioctl \
			drm_mode_rmfb_ioctl drm_mode_getconnector drm_release \
			drm_panel_prepare drm_panel_enable drm_panel_disable drm_panel_unprepare \
			msm_edp_bridge_atomic_enable msm_edp_bridge_atomic_disable \
			msm_dp_ctrl_on_link msm_dp_ctrl_on_stream \
			dpu_runtime_suspend dpu_runtime_resume mdss_runtime_suspend mdss_runtime_resume; do
			echo "p:kms_$f $f"
			echo "r:kms_${f}_ret $f ret=\$retval:s32"
		done
		# source/destination rectangle of every SSPP that is programmed (the
		# dpu_crtc_setup_mixer tracepoint has them as struct drm_rect, which
		# trace-cmd cannot decode). dpu_hw_sspp_setup_rects(pipe, cfg):
		#   pipe->sspp at 0, pipe->multirect_index at 8, sspp->idx (enum dpu_sspp) at 24,
		#   cfg->src_rect / dst_rect = {x1, y1, x2, y2} at 0 / 16
		echo "p:kms_sspp_rects dpu_hw_sspp_setup_rects sspp=+24(+0(\$arg1)):u32 rect=+8(\$arg1):u32" \
		     "sx1=+0(\$arg2):s32 sy1=+4(\$arg2):s32 sx2=+8(\$arg2):s32 sy2=+12(\$arg2):s32" \
		     "dx1=+16(\$arg2):s32 dy1=+20(\$arg2):s32 dx2=+24(\$arg2):s32 dy2=+28(\$arg2):s32" ;;
	# controller reset / IO timeout / APST setup (nvme.ko must be loaded)
	nvme)
		for f in nvme_timeout nvme_reset_work nvme_dev_disable nvme_disable_ctrl \
			nvme_enable_ctrl nvme_configure_apst nvme_set_latency_tolerance; do
			echo "p:nvmek_$f $f"
			echo "r:nvmek_${f}_ret $f ret=\$retval:s32"
		done ;;
	# AER / error recovery, resets, link retrain and speed changes, and the
	# qcom host controller suspend / resume
	pcie)
		for f in aer_isr pcie_do_recovery pci_reset_function pci_reset_bus \
			pcie_retrain_link pcie_set_target_speed pcie_aspm_pm_state_change \
			qcom_pcie_suspend_noirq qcom_pcie_resume_noirq; do
			echo "p:pcik_$f $f"
			echo "r:pcik_${f}_ret $f ret=\$retval:s32"
		done ;;
	esac
}

# one "sysperf pcidev" marker per PCI function and one "sysperf aer" marker
# with the AER counters (called at start and at stop, the analyzer diffs them)
pci_info() {
	for d in /sys/bus/pci/devices/*; do
		[ -r "$d/vendor" ] || continue
		b=${d##*/}
		if [ "$1" = start ]; then
			drv=-
			[ -e "$d/driver" ] && drv=$(basename "$(readlink "$d/driver")")
			line="pcidev bdf=$b id=$(cut -c3- "$d/vendor"):$(cut -c3- "$d/device")"
			line="$line class=$(cut -c3-6 "$d/class") driver=$drv"
			# "8.0 GT/s PCIe" -> 8.0
			for a in current_link_speed max_link_speed current_link_width max_link_width; do
				[ -r "$d/$a" ] && line="$line $a=$(cut -d' ' -f1 "$d/$a")"
			done
			for a in l0s_aspm l1_aspm l1_1_aspm l1_2_aspm clkpm; do
				[ -r "$d/link/$a" ] && line="$line $a=$(cat "$d/link/$a")"
			done
			[ -r "$d/power_state" ] && line="$line power=$(cat "$d/power_state")"
			mark "$line"
		fi
		[ -r "$d/aer_dev_correctable" ] || continue
		mark "aer when=$1 bdf=$b" \
			"cor=$(awk '/^TOTAL/ { print $2 }' "$d/aer_dev_correctable")" \
			"nonfatal=$(awk '/^TOTAL/ { print $2 }' "$d/aer_dev_nonfatal")" \
			"fatal=$(awk '/^TOTAL/ { print $2 }' "$d/aer_dev_fatal")"
	done
	[ "$1" = start ] || return
	[ -r /sys/module/pcie_aspm/parameters/policy ] &&
		mark "aspm policy=$(sed 's/.*\[\(.*\)\].*/\1/' /sys/module/pcie_aspm/parameters/policy)"
	p=/sys/module/nvme_core/parameters
	for c in /sys/class/nvme/nvme*; do
		[ -r "$c/model" ] || continue
		line="nvmectrl name=${c##*/} pci=$(basename "$(readlink -f "$c/device")")"
		line="$line queues=$(cat "$c/queue_count" 2>/dev/null)"
		line="$line qdepth=$(cat /sys/module/nvme/parameters/io_queue_depth 2>/dev/null)"
		line="$line apst_tol_us=$(cat "$c/power/pm_qos_latency_tolerance_us" 2>/dev/null)"
		line="$line apst_t1_ms=$(cat $p/apst_primary_timeout_ms 2>/dev/null)"
		line="$line apst_t2_ms=$(cat $p/apst_secondary_timeout_ms 2>/dev/null)"
		line="$line fw=$(tr -d ' ' < "$c/firmware_rev") model=$(tr ' ' _ < "$c/model" | sed 's/_*$//')"
		mark "$line"
	done
}

find_tracefs() {
	for d in /sys/kernel/tracing /sys/kernel/debug/tracing; do
		[ -e "$d/trace_marker" ] && { echo "$d"; return; }
	done
	mount -t tracefs nodev /sys/kernel/tracing 2>/dev/null &&
		[ -e /sys/kernel/tracing/trace_marker ] && { echo /sys/kernel/tracing; return; }
	echo "tracefs not available (CONFIG_FTRACE?)" >&2
	exit 1
}

# sleep for $1 milliseconds with whatever the shell offers
nap() {
	if [ -n "$FLOAT_SLEEP" ]; then
		sleep "$(awk -v ms="$1" 'BEGIN { printf "%.3f", ms / 1000 }')"
	elif command -v usleep >/dev/null 2>&1; then
		usleep $(($1 * 1000))
	else
		sleep $((($1 + 999) / 1000))
	fi
}

# ---- everything below "inner" runs as the command traced by trace-cmd ----

mark() {
	printf '%s' "sysperf $*" > "$MARK"
}

static_info() {
	mark "start uptime=$(cut -d' ' -f1 /proc/uptime) epoch=$(date +%s) ncpu=$(grep -c ^processor /proc/cpuinfo) interval_ms=$INTERVAL"
	for c in /sys/devices/system/cpu/cpu[0-9]*; do
		n=${c##*cpu}
		f=$c/cpufreq
		line="cpu cpu=$n"
		[ -r "$f/scaling_cur_freq" ] && line="$line cur=$(cat $f/scaling_cur_freq)"
		[ -r "$f/cpuinfo_min_freq" ] && line="$line min=$(cat $f/cpuinfo_min_freq)"
		[ -r "$f/cpuinfo_max_freq" ] && line="$line max=$(cat $f/cpuinfo_max_freq)"
		[ -r "$f/related_cpus" ] && line="$line policy=$(cut -d' ' -f1 $f/related_cpus)"
		[ -r "$c/cpu_capacity" ] && line="$line capacity=$(cat $c/cpu_capacity)"
		[ -r "$c/topology/cluster_id" ] && line="$line cluster=$(cat $c/topology/cluster_id)"
		mark "$line"
		names=""
		for s in $c/cpuidle/state[0-9]*; do
			[ -r "$s/name" ] || continue
			names="$names${names:+,}$(cat $s/name | tr ' ,' '__')"
		done
		[ -n "$names" ] && mark "idle cpu=$n names=$names"
	done
	for d in /sys/class/devfreq/*; do
		[ -r "$d/cur_freq" ] || continue
		mark "devfreq name=${d##*/} cur=$(cat $d/cur_freq)"
	done
}

sample_counters() {
	files="/proc/meminfo /proc/vmstat /proc/stat"
	[ -d /proc/pressure ] && files="$files /proc/pressure/cpu /proc/pressure/memory /proc/pressure/io"
	# shellcheck disable=SC2086
	cat $files 2>/dev/null | awk -v M="$MARK" '
	BEGIN {
		n = split("MemTotal MemFree MemAvailable Buffers Cached SwapCached Active Inactive " \
			  "AnonPages Mapped Shmem Slab SReclaimable SUnreclaim KernelStack PageTables " \
			  "SwapTotal SwapFree Dirty Writeback CmaFree", a, " ")
		for (i = 1; i <= n; i++) mem[a[i] ":"] = 1
		n = split("pgfault pgmajfault pswpin pswpout pgpgin pgpgout pgscan_kswapd " \
			  "pgscan_direct pgsteal_kswapd pgsteal_direct allocstall_normal " \
			  "allocstall_movable compact_stall oom_kill workingset_refault_anon " \
			  "workingset_refault_file nr_dirty nr_writeback", a, " ")
		for (i = 1; i <= n; i++) vm[a[i]] = 1
		psi_n = 0
	}
	$1 in mem { m = m " " substr($1, 1, length($1) - 1) "=" $2; next }
	$1 in vm  { v = v " " $1 "=" $2; next }
	$1 ~ /^cpu/ { s = s " " $1 "=" $2 "," $3 "," $4 "," $5 "," $6 "," $7 "," $8; next }
	($1 == "some" || $1 == "full") {
		# PSI files come in cpu, memory, io order; cpu "full" exists on newer kernels
		if ($1 == "some") psi_n++
		r = (psi_n == 1) ? "cpu" : (psi_n == 2) ? "mem" : "io"
		for (i = 2; i <= NF; i++) {
			split($i, kv, "=")
			if (kv[1] == "avg10" || kv[1] == "total")
				p = p " " r "_" $1 "_" kv[1] "=" kv[2]
		}
	}
	END {
		if (m != "") { printf "sysperf mem%s", m > M; close(M) }
		if (v != "") { printf "sysperf vm%s", v > M; close(M) }
		if (s != "") { printf "sysperf stat%s", s > M; close(M) }
		if (p != "") { printf "sysperf psi%s", p > M; close(M) }
	}'
}

sample_rss() {
	cat /proc/[0-9]*/status 2>/dev/null | awk -v M="$MARK" '
	function flush() {
		if (pid != "" && rss + 0 > 0) {
			printf "sysperf rss pid=%s rss=%d anon=%d file=%d shmem=%d swap=%d comm=%s",
				pid, rss, anon, file, shm, swap, name > M
			close(M)
		}
		pid = ""; rss = anon = file = shm = swap = 0
	}
	/^Name:/    { flush(); name = substr($0, 7); gsub(/^[ \t]+/, "", name) }
	/^Pid:/     { pid = $2 }
	/^VmRSS:/   { rss = $2 }
	/^RssAnon:/ { anon = $2 }
	/^RssFile:/ { file = $2 }
	/^RssShmem:/{ shm = $2 }
	/^VmSwap:/  { swap = $2 }
	END { flush() }'
}

sampler() {
	tick=0
	rss_every=0
	[ "$RSS_INTERVAL" -gt 0 ] && rss_every=$(((RSS_INTERVAL + INTERVAL - 1) / INTERVAL))
	while :; do
		[ -n "$WANT_MEM" ] && sample_counters
		if [ "$rss_every" -gt 0 ] && [ $((tick % rss_every)) -eq 0 ]; then
			sample_rss
		fi
		tick=$((tick + 1))
		nap "$INTERVAL"
	done
}

inner() {
	static_info
	[ -n "$WANT_PCI" ] && pci_info start
	sampler &
	spid=$!
	if [ $# -gt 0 ]; then
		"$@"
		ret=$?
	else
		sleep "$DUR"
		ret=0
	fi
	kill "$spid" 2>/dev/null
	wait "$spid" 2>/dev/null
	[ -n "$WANT_MEM" ] && sample_counters
	[ "$RSS_INTERVAL" -gt 0 ] && sample_rss
	[ -n "$WANT_PCI" ] && pci_info stop
	mark "stop uptime=$(cut -d' ' -f1 /proc/uptime) ret=$ret"
	exit $ret
}

if [ "$1" = "__inner" ]; then
	shift
	inner "$@"
fi

# ---- main ----

DUR=10
MODS=sched,irq,freq,idle,mem
OUT=""
BUF=8192
INTERVAL=200
RSS_INTERVAL=1000
EXTRA=""
TRACE_CMD=""
PROBES=""

while getopts "t:m:e:k:o:b:i:r:T:h" opt; do
	case $opt in
	t) DUR=$OPTARG ;;
	m) MODS=$OPTARG ;;
	e) EXTRA="$EXTRA $OPTARG" ;;
	k) PROBES="$PROBES$OPTARG
" ;;
	o) OUT=$OPTARG ;;
	b) BUF=$OPTARG ;;
	i) INTERVAL=$OPTARG ;;
	r) RSS_INTERVAL=$OPTARG ;;
	T) TRACE_CMD=$OPTARG ;;
	h) usage 0 ;;
	*) usage 1 ;;
	esac
done
shift $((OPTIND - 1))
[ "$1" = "--" ] && shift

[ "$(id -u)" = 0 ] || { echo "must run as root" >&2; exit 1; }

SELF=$(cd "$(dirname "$0")" && pwd)/$(basename "$0")
if [ -z "$TRACE_CMD" ]; then
	if [ -x "$(dirname "$SELF")/trace-cmd" ]; then
		TRACE_CMD=$(dirname "$SELF")/trace-cmd
	else
		TRACE_CMD=$(command -v trace-cmd) || { echo "trace-cmd not found, use -T" >&2; exit 1; }
	fi
fi

TRACEFS=$(find_tracefs) || exit 1
MARK=$TRACEFS/trace_marker
[ -z "$OUT" ] && OUT=/sysperf/$(date +%Y%m%d-%H%M%S)
mkdir -p "$OUT" || exit 1

MODS=$(echo "$MODS" | tr ',' ' ')
[ "$MODS" = all ] && MODS=$ALL_MODS
WANT_MEM=""
WANT_PCI=""
EVOPTS=""
ENABLED=""
MISSING=""
for m in $MODS; do
	[ "$m" = mem ] && WANT_MEM=1
	case $m in nvme | pcie) WANT_PCI=1 ;; esac
	p=$(mod_probes "$m")
	[ -n "$p" ] && PROBES="$PROBES$p
"
	for e in $(mod_events "$m"); do
		case " $ENABLED $MISSING " in *" $e "*) continue ;; esac	# kms includes display
		if [ -d "$TRACEFS/events/${e%%:*}/${e#*:}" ]; then
			EVOPTS="$EVOPTS -e $e"
			ENABLED="$ENABLED $e"
		else
			MISSING="$MISSING $e"
		fi
	done
done
# "p:name sym ..." / "r24:grp/name sym ..." -> grp/name (default group kprobes)
probe_event() {
	n=${1%% *}
	n=${n#*:}
	case $n in */*) echo "$n" ;; *) echo "kprobes/$n" ;; esac
}
PROBE_EVENTS=""
if [ -n "$PROBES" ]; then
	echo "$PROBES" | while IFS= read -r def; do
		[ -n "$def" ] || continue
		echo "$def" >> "$TRACEFS/kprobe_events" 2>/dev/null ||
			echo "kprobe skipped: $def" >&2
	done
	PROBE_EVENTS=$(echo "$PROBES" | while IFS= read -r def; do
		[ -n "$def" ] && probe_event "$def"
	done)
	for e in $PROBE_EVENTS; do
		if [ -d "$TRACEFS/events/$e" ]; then
			EXTRA="$EXTRA $e"
		else
			MISSING="$MISSING $e"
		fi
	done
fi
for e in $EXTRA; do
	EVOPTS="$EVOPTS -e $e"
	ENABLED="$ENABLED $e"
done
[ -n "$EVOPTS" ] || { echo "no event available for modules: $MODS" >&2; exit 1; }

FLOAT_SLEEP=""
sleep 0.01 2>/dev/null && FLOAT_SLEEP=1

{
	echo "date=$(date '+%Y-%m-%d %H:%M:%S')"
	echo "uname=$(uname -a)"
	echo "cmdline=$(cat /proc/cmdline)"
	# trace-cmd prints an empty line before "trace-cmd version ..."
	echo "trace_cmd=$("$TRACE_CMD" --version 2>&1 | sed -n '/version/{p;q;}')"
	echo "modules=$MODS"
	# with a command the capture lasts as long as the command, -t is not used
	if [ $# -gt 0 ]; then echo "duration=command"; else echo "duration=$DUR"; fi
	echo "command=$*"
	echo "interval_ms=$INTERVAL"
	echo "rss_interval_ms=$RSS_INTERVAL"
	echo "events=$ENABLED"
	echo "missing_events=$MISSING"
	echo "kprobes=$(printf '%s' "$PROBES" | tr '\n' ';')"
} > "$OUT/meta.txt"

[ -n "$MISSING" ] && echo "skipped (not in this kernel):$MISSING" >&2
echo "recording modules [$MODS] -> $OUT/trace.dat"

export MARK INTERVAL RSS_INTERVAL WANT_MEM WANT_PCI DUR FLOAT_SLEEP
# shellcheck disable=SC2086
"$TRACE_CMD" record -q -b "$BUF" -o "$OUT/trace.dat" $EVOPTS -- /bin/sh "$SELF" __inner "$@"
ret=$?

for e in $PROBE_EVENTS; do
	echo "-:$e" >> "$TRACEFS/kprobe_events" 2>/dev/null
done

"$TRACE_CMD" report -i "$OUT/trace.dat" --stat > "$OUT/stat.txt" 2>&1
ls -l "$OUT"
exit $ret
