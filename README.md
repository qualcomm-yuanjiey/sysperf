# sysperf — 基于 trace-cmd 的系统级性能采集与分析

板子上用 `trace-cmd` 采集 ftrace 事件，同时把 `/proc` 计数器周期性写进 `trace_marker`；
PC 上用 Python 解析 `trace.dat`，生成文本报告和一个离线可用的 Web 报告（单个 HTML 文件）。
不依赖 Perfetto 等外部工具，PC 端只需要 Python 3 标准库和一个 host 版 `trace-cmd`
（默认用 `/local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/host-install/bin/trace-cmd`）。

```
板子  sysperf-record.sh ──trace-cmd record──> /sysperf/<name>/{trace.dat,meta.txt,stat.txt}
                │ 采样 meminfo/vmstat/PSI/stat/RSS -> trace_marker（和事件同一时钟）
PC    sysperf.py analyze ──trace-cmd report -R──> 各分析模块 ──> report.html / report.txt / report.json
```

## 目录

| 路径 | 说明 |
|---|---|
| `sysperf-record.sh` | 板端采集脚本（busybox sh 即可） |
| `bin/trace-cmd` | 静态 arm64 trace-cmd（strip 过），由 `/local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/trace-cmd` 交叉编译 |
| `sysperf.py` | PC 端入口：`analyze` / `serve` |
| `spa/` | 分析器：`reader.py` 解析、`core.py` 框架、`analyzers/*.py` 各模块、`web/` 前端 |
| `board/t3k.py` | 通过 t3000 bridge 操作板子：`shell` / `bg` / `push` / `pull`（push 之后在板上比对 md5，不一致就重推，见下） |
| `board/run.py` | 一键：推送 → 板上录制 → 拉回 → 分析 |
| `board/run_ssh.sh` | 同 `run.py`，但直接走 ssh/scp（板上需要免密 sudo），`BOARD=user@ip` 指定板子 |
| `board/mix.sh` | 测试负载：stress-ng + dd 读 UFS + modetest 翻页 |
| `board/kms_steps.sh` | KMS 测试负载：运行 `kms_steps`（atomic：modeset、翻页、overlay、缩放、移动、关闭、退出），用 `--push` 推送程序 |
| `board/modetest_steps.sh` | KMS 测试负载：libdrm modetest 9 步（legacy SETCRTC / PAGE_FLIP / SETPLANE / 缩放 / 光标，atomic 平面 / NV12 / 阻塞翻页） |
| `data/<name>/` | 拉回来的数据，`report/` 下是报告 |

## 快速使用（hamoa-evk，经 t3000 bridge）

```bash
export PATH=/local/mnt/workspace/yyj/python_env/venv/bin:$PATH

# 空载 10 秒，默认模块
python /local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/sysperf/board/run.py idle -- -t 10

# 跑负载脚本，全部模块
python /local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/sysperf/board/run.py mix --workload /local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/sysperf/board/mix.sh -- -m all

# 采完直接起 Web 服务
python /local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/sysperf/board/run.py ui --serve -- -m sched,gpu,display -t 20

# 自定义 kprobe（入口 / 返回自动配对出耗时）
python /local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/sysperf/board/run.py kp --workload /local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/sysperf/board/mix.sh -- -m sched,display \
    -k 'p:my_commit msm_atomic_commit_tail state=$arg1:x64' \
    -k 'r:my_commit_ret msm_atomic_commit_tail'

# KMS 提交路径，按测试步骤分析（测试程序用 --push 一起推到 /sysperf_bin）
python /local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/sysperf/board/run.py kms --workload /local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/sysperf/board/kms_steps.sh \
    --push /local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/upstream_linux-next/linux-sheepdog/Chip_doc/hamoa_evk_doc/mdss/learn_mdss_dpu/kms_steps/scripts/kms_steps \
    -- -m sched,irq,kms -b 32768

python /local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/sysperf/board/run.py modetest --workload /local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/sysperf/board/modetest_steps.sh \
    --push /local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/modetest:/sysperf_bin/modetest \
    -- -m sched,irq,kms -b 65536
```

`--push LOCAL[:REMOTE]` 可以重复，把测试程序、数据等推到板上（默认 `/sysperf_bin/<文件名>`，并 `chmod 755`）。

推送会做校验（`t3k.push_checked()`）：Windows 端通过 Z: 共享读文件，刚在这边改写过的文件，有时读到的还是 SMB 缓存里的旧内容，
push 报告成功，板上却是旧版本。所以每次推送后都会在板上 `md5sum` 比对，不一致就等一会儿重推（最多 5 次）。
推目录时先推到 `<REMOTE>.push-tmp` 再在板上合并，因为 `adb push DIR REMOTE` 在 REMOTE 已存在时会变成 `REMOTE/DIR`。

采集时长：带 `--workload` 时等于负载脚本的运行时间（`-t` 不起作用，`mix.sh` 约 9 秒）；
不带时由 `-t` 决定，默认 10 秒。`run.py` 最多等 `--timeout` 秒（默认 600，写在 `--` 前面）。

## 查看结果

`run.py` 跑完会自动分析，结果在 `/local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/sysperf/data/<name>/`：`trace.dat`、`meta.txt`、`stat.txt`，
报告在 `/local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/sysperf/data/<name>/report/`：`report.html`、`report.txt`、`report.json`。下面以 `kp` 为例：

1. 终端里直接看文本报告

   ```bash
   less /local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/sysperf/data/kp/report/report.txt
   grep -A20 "my_commit 次数" /local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/sysperf/data/kp/report/report.txt     # 只看 kprobe 配对结果
   ```

2. 浏览器打开 Web 报告（推荐）

   浏览器能访问这台机器的文件时（比如 Windows 上通过 `Z:\` 共享），直接打开这个文件，数据都内嵌在里面，离线可用：

   ```
   Z:\yyj\git-repository\Talos_repository\github\tools\sysperf\data\kp\report\report.html
   ```

3. 起 HTTP 服务远程看

   ```bash
   export PATH=/local/mnt/workspace/yyj/python_env/venv/bin:$PATH
   python /local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/sysperf/sysperf.py serve /local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/sysperf/data/kp/report --port 8000
   # 浏览器打开 http://<这台 Linux 的 IP>:8000/report.html ，Ctrl+C 停止
   ```

   也可以在 `run.py` 的 `--` 前面加 `--serve`，采完直接起服务。

不用重新录就能换参数再分析，比如只看前 3 秒：

```bash
python /local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/sysperf/sysperf.py analyze /local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/sysperf/data/kp --end 3
```

## 板端采集

```
sh /sysperf_bin/sysperf-record.sh [-t sec] [-m mods] [-e sys:evt]... [-k kprobe]... [-o dir] [-b kb] [-i ms] [-r ms] [-- command]
```

| 模块 | 事件 | 板上额外采样 |
|---|---|---|
| `sched` | sched_switch / waking / wakeup(_new) / migrate / fork / exec / exit, task_rename | — |
| `irq` | irq_handler_entry/exit, softirq_entry/exit | — |
| `freq` | cpu_frequency, cpu_frequency_limits | 启动时每个 CPU 的当前频率、policy、cluster |
| `idle` | cpu_idle | cpuidle state 名字 |
| `mem` | vmscan 直接回收 / kswapd、compaction、oom mark_victim | meminfo、vmstat、/proc/stat、PSI（每 `-i` ms），进程 RSS（每 `-r` ms） |
| `block` | block_rq_issue / complete | — |
| `wq` | workqueue_execute_start/end | — |
| `gpu` | drm_msm_gpu: submit / retired / freq / suspend / resume / gem_shrink | — |
| `display` | drm_vblank_event, dpu kms_commit / kickoff / frame_done / timeout / underrun / core clk | — |
| `kms` | `display` 的全部事件，加上 msm atomic commit_tail / wait_flush / async_commit、dpu crtc_setup_mixer / lm_bounds / plane_disable / enc_trigger_flush / enc_enable / enc_disable / crtc_enable / crtc_disable / rm_reserve / perf_crtc_update、drm vblank_event_delivered、rpm suspend / resume | 自动创建 kprobe（见下） |
| `syscall` | raw_syscalls（量大，`all` 不包含） | — |
| `nvme` | nvme_setup_cmd / complete_rq / sq / async_event；kprobe：nvme_timeout、reset_work、dev_disable、disable/enable_ctrl、configure_apst、set_latency_tolerance（`nvmek_<函数>`） | `sysperf nvmectrl`：型号、固件、队列数、io_queue_depth、APST 容忍度和 primary/secondary timeout |
| `pcie` | pci:pcie_link_event / pci_hp_event、pci_controller:pcie_ltssm_state_transition；kprobe：aer_isr、pcie_do_recovery、pci_reset_function/bus、pcie_retrain_link、pcie_set_target_speed、pcie_aspm_pm_state_change、qcom_pcie_suspend/resume_noirq（`pcik_<函数>`） | 每个 PCI 功能一条 `sysperf pcidev`（速率 / 宽度 / ASPM / 电源状态），`sysperf aer`（开始和结束各一次，报告里算增量），`sysperf aspm` |

- `kms` 模块自动创建的 kprobe（入口 `kms_<函数>`，返回 `kms_<函数>_ret`，带 `ret`）：
  KMS ioctl（`drm_mode_atomic_ioctl`、`setcrtc`、`setplane`、`page_flip_ioctl`、`cursor_ioctl`、
  `obj_set_property_ioctl`、`rmfb_ioctl`、`getconnector`、`drm_release`），面板 / eDP bridge / DP link 电源
  （`drm_panel_prepare/enable/disable/unprepare`、`msm_edp_bridge_atomic_enable/disable`、`msm_dp_ctrl_on_link/stream`），
  runtime PM（`dpu_runtime_suspend/resume`、`mdss_runtime_suspend/resume`），以及
  `kms_sspp_rects`（`dpu_hw_sspp_setup_rects` 的 SSPP 编号和源 / 目标矩形）。
  `dpu_crtc_setup_mixer` 的矩形是 `struct drm_rect`，trace-cmd 解不出来，所以用这个 kprobe 补。
  它按结构体偏移取值（`pipe->sspp` 在 0，`multirect_index` 在 8，`sspp->idx` 在 24），
  `dpu_hw_sspp.h` 里这几个结构体改了布局时要同步修改。内核里没有的符号会跳过，记进 `missing_events`
- 测试步骤：负载往 trace_marker 写 `<X>_STEP <名字> begin` / `<X>_STEP <名字> end`（如 `KMS_STEP`、`MT_STEP`），
  `kms` 分析会按步骤切开统计
- 当前内核里没有的事件会自动跳过，并写进 `meta.txt` 的 `missing_events`
- `-e` 可以追加任意已存在的事件；没有专门分析模块的事件，会出现在「事件 / Probes」页：触发频率曲线、次数、字段样例
- `-k '<kprobe_events 行>'` 可重复：录制前创建 kprobe 并自动 `-e`，录完再删掉。例：
  `-k 'p:my_commit msm_atomic_commit_tail state=$arg1:x64' -k 'r:my_commit_ret msm_atomic_commit_tail'`。
  `xxx` 和 `xxx_ret` / `_return` / `_exit` / `_end` 在同一线程上会自动配对，给出函数耗时分布和最慢 Top N
- **不要在录制过程中删除 kprobe / 动态事件**：删除时内核会清空整个 ring buffer，trace-cmd 还没读走的数据会全部丢失。
  用 `-k` 的话，删除会放到录制结束以后
- 在 trace 里打点：`echo 'xxx' > /sys/kernel/tracing/trace_marker`，打的点出现在「事件」页
- `trace-cmd record` 会把 top instance 的 tracer 切回 nop（启动参数里的 function_graph 会被停掉），
  `instances/*` 不受影响

## 报告内容

| 页面 | 内容 |
|---|---|
| 概览 | 各模块关键指标、采集信息、解析警告 |
| CPU / 调度 | CPU 利用率热力图、各 CPU 利用率、**CPU 时间线**、线程表（运行时间、被抢占次数、唤醒延迟、抢占等待、D 状态、迁移）、按名称汇总、唤醒延迟 / 抢占等待分布和 Top N、最长 D 状态 |
| 中断 | 硬中断 / 软中断次数、耗时、占 CPU 比例、频率曲线、最长单次处理 |
| CPU 频率 / Idle | 各 policy 频率曲线、频点停留时间、idle 状态占比 |
| 内存 | 可用内存曲线、内存构成、缺页 / 回收速率、PSI、meminfo/vmstat 表、/proc/stat CPU 占比、进程 RSS（最大、增长最多）、直接回收、OOM |
| 块设备 IO | 按设备 / 操作统计、吞吐曲线、延迟分布、最慢请求 |
| NVMe | 控制器信息、命令延迟和跨 CPU 完成比例、**按步骤**（`<X>_STEP`，命令归入提交时所在的步骤：IOPS / 分位数 / 平均在途）、按队列（最大在途、控制器还没取走的 SQ 项、提交 / 完成 CPU）、按命令（含 admin）、在途曲线、**空闲后的第一个命令**（按 APST timeout 分档统计唤醒延迟）、最慢命令、错误、AEN、驱动 kprobe 调用序列 |
| PCIe | PCI 设备 / 链路快照、AER 计数增量、链路 / 热插拔 / LTSSM 事件、AER / 复位 / retrain 的调用序列（含返回值） |
| Workqueue | 按函数的次数 / 总时间 / 最大时间、最长单次执行 |
| GPU | GPU 忙碌率、频率、按进程的 submit 和 GPU 时间、submit→retire 延迟 |
| 显示 | vblank 刷新率和间隔、kickoff→frame done、DPU core clock、underrun / timeout |
| KMS 提交（按步骤） | 每个 `<X>_STEP` 步骤：ioctl 次数和耗时（kprobe 配对）、commit 次数、执行 commit_tail 的线程、阻塞 / 异步、commit_tail 和 wait_flush 耗时、async（光标）flush、modeset / 面板 / runtime PM 时序（带耗时）、平面 → SSPP（格式、源 / 目标尺寸、是否缩放）、mixer 数、CTL_FLUSH（按位解码）、显示设备 rpm 调用、vblank 和 flip 事件；CPU 时间线上多一条「kms commit」细条 |
| 事件 / Probes | 所有事件计数、未分析事件（kprobe 等）、trace_marker、ring buffer 丢失 |

交互：
- 时间线
  - 缩放 / 平移：滚轮或 W / S 缩放（以鼠标位置为中心），拖动、Shift+滚轮或 A / D 平移，0 或双击空白处复位，Esc 清除高亮；
    状态栏显示当前范围、跨度和「1 px ≈ 多少时间」，时间精度随跨度自动调整（最细到 us）
  - 顶部「全局 CPU 忙碌」总览条：整个采集期间的 CPU 忙碌密度（相对最高时刻），框出当前视图；
    拖动框平移，点击跳过去，在框外拖选直接放大
  - 时间轴上的竖线 + 文字：用户写进 trace_marker 的打点（如 `MT_STEP xxx begin`），能直接看出测试步骤的边界
  - CPU 行按 cpufreq policy（cluster）分组，隔行底色；每个 CPU 下面的细条是 irq、kms 等 overlay，左边标着名字
  - 切片够宽时直接写名称（更宽时带 PID），文字按底色自动选黑 / 白；悬停加描边，提示框显示任务、时长和起止时间
  - 点图例（前 7 个名称、「其它」、irq/softirq 等细条）：高亮这一类，其余变淡，再点一次取消；也可以在「高亮」框输入名称或 PID
  - 单击切片：高亮这个 PID，下面的事件列表滚到这个切片开始时刻的事件；双击切片：放大到这个切片（带前后文）
  - 时间线下面的「记录的事件（当前视图）」：列出当前时间范围内的原始事件（时间、CPU、任务、事件名、字段），
    随缩放 / 平移更新；和高亮相关的行（事件头里的 pid，或字段里 `pid=` / `next_pid=` / `prev_pid=` 等于它）会着色，
    勾选「只显示高亮相关」只看这些
    - 过滤：「事件类型」多选面板 + 文本框（匹配事件名或字段），两者同时生效；
      计数里的「全部匹配」是整个采集中符合条件的事件数
    - 「事件类型」面板按 trace 的 system 分组（sched、irq、power、dpu、drm、drm_msm_atomic、rpm、kprobes……，
      来自 `trace-cmd report -E`），组和事件都带次数，按次数排序：勾组名 = 整组；展开（▸）后可以只勾组里的几个事件；
      不同组的事件可以一起勾；组的复选框显示全选 / 部分选；面板里可以搜索，「全选」「清空」，Esc 或点外面关闭。
      默认全部勾选（按钮显示「全部（N 种）」），去掉不要的；只去掉少数时按钮显示「除 xxx（整组）外全部」
    - 勾选也作用在 CPU 时间线上：
      - 来源事件都没勾的细条行直接隐藏（irq/softirq ← `irq_handler_*` / `softirq_*`，
        kms commit ← `msm_atomic*` / `kms_*` / `dpu_*` / `drm_vblank*`），图例里划掉
      - 没勾 `sched_switch` 时任务切片变淡，只作背景，图例里的任务按钮划掉
      - 不是全选时，勾选的事件画成刻度（见下）；视图内超过 4000 个时不逐个画，状态栏提示放大后再看，总览条照样标出位置
    - 「在时间线上标出」（默认打开）：设了过滤条件（没有全选事件类型，或填了文本）时，匹配的事件画在各自 CPU 行上，
      单独的事件是带帽的竖线，挤在一起（相邻不到 6 px）的缩成行顶的短刻度，不挡住下面的切片；
      选了多种事件时，帽的形状按勾选顺序区分（▼ ■ ● ◆ ▲，超过 5 种循环使用），列表上方显示形状图例；
      顶部总览条也标出它们在整个采集中的位置；悬停刻度看事件内容，单击刻度在列表里定位这条事件
    - 区间：鼠标移到行首的「区间」列会出现「起」「止」，分别把这条事件设为区间起点 / 终点（再点一次取消，先后顺序不限，
      会自动按时间排好）；上方「区间」栏显示起点、终点、跨度和区间内的事件数，时间线上用竖带标出；
      「聚焦时间线」把时间线缩放到整个区间（两边各留 3%），「交换」「清除」
    - 导出：起点、终点都选了时是「导出区间 CSV / TXT」，导出区间内的事件；起点、终点都没选时是「导出全部 CSV / TXT」，
      导出报告里保存的全部事件（文件名 `sysperf_events_all.csv`）；只选了其中一个时按钮不可用，先补上另一个或「清除」。
      导出和时间线当前的缩放范围无关。CSV 列为 `time_s,cpu,comm,pid,system,event,fields`，TXT 是 trace-cmd report 风格的行
      （`comm-pid [cpu] time: event: fields`）；勾选「只导出过滤后的」按当前的事件类型 / 文本 / 只显示高亮相关 过滤；
      文件名带时间范围，如 `sysperf_events_5.109468-7.146045.csv`；只包含报告里保存的事件（`--max-events`）
    - 单击一行：高亮它的 PID（`<idle>-0` 的行取字段里被唤醒或被切换上来的 PID），并在时间线上画一条竖线标出事件时刻
    - 双击一行：同上，并把时间线聚焦到这个事件前后约 1 ms（当前视图更窄时保持当前跨度），列表停在这一行
  - 原始事件默认最多保存 30 万条（`--max-events`，0 表示不保存）；超过时只保存前面的，用 `--start/--end` 看后面的时间段
- 表格：点表头排序，支持过滤、CSV 导出；带「… s」的时间列可以点击，会跳到时间线上的对应位置，并标出那一段
- 热力图：点格子跳到时间线的对应时间段
- 折线图：拖选放大，双击复位；每个图下面都有「数据表」
- 主题：跟随系统 / 浅色 / 深色

## 分析选项

```
python /local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/sysperf/sysperf.py analyze <dir|trace.dat> [-o outdir] [-m sched,irq,...] [--start S] [--end S]
                   [--top 30] [--buckets 400] [--max-slices 600000] [--max-events 300000] [--serve]
```

`--start/--end` 只分析一段时间窗口（单位秒，从 trace 开始算）；trace 很大时，`--max-slices` 限制时间线上保留的切片数。
参考速度：200 万个事件约 19 秒；HTML 大小主要取决于保存的原始事件数（14 万条约 9MB，30 万条约 32MB）。

## 新增分析模块

在 `spa/analyzers/` 下新建一个文件，然后在 `analyzers/__init__.py` 里 import 它：

```python
from ..core import Analyzer, Stat, register, tiles, tile, table, line

@register
class MyProbe(Analyzer):
    name = "myprobe"          # sysperf.py -m 用的名字
    title = "我的 probe"       # Web 导航栏标题
    order = 80

    def __init__(self, ctx):
        super().__init__(ctx)
        self.lat = Stat()

    def on_myprobe(self, ev):              # 事件名 = 方法名去掉 on_
        self.lat.add(int(ev.f["delta"]))   # ev.ts(ns) ev.cpu ev.pid ev.comm ev.f(字段 dict)

    def has_data(self):
        return self.lat.n > 0

    def result(self):
        return [tiles([tile("次数", self.lat.n, "int"), tile("最大", self.lat.max / 1000, "us")])]
```

`mark_<kind>(ev, fields)` 处理 sysperf 采样写进来的 `sysperf <kind> k=v ...` marker；
定义了 `user_mark(ev, text)` 的分析器还会收到其它所有 trace_marker 文本（`kms` 用它切分测试步骤）。
事件名在运行时才确定时（例如按列表生成的 kprobe），可以重载 `handlers()` 返回 `{事件名: 函数}`。
可用的 widget 有：`tiles`、`table`、`line`、`bars`、`hist`、`stack`、`heatmap`、`text`，
Web 和文本报告会自动渲染，不需要写前端代码。

## 编译 bin/trace-cmd

`bin/` 不进 git，需要时从 `/local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/trace-cmd` 交叉编译一个静态 arm64 版本，依赖用
`/local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/arm64-sysroot` 里的 libtraceevent / libtracefs / libzstd 静态库：

```bash
SR=/local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/arm64-sysroot/usr
cd /local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/trace-cmd
PKG_CONFIG_LIBDIR=$SR/lib64/pkgconfig:$SR/lib/pkgconfig \
make CROSS_COMPILE=aarch64-linux-gnu- CC=aarch64-linux-gnu-gcc AR=aarch64-linux-gnu-ar \
  NO_PYTHON=1 NO_AUDIT=1 LDFLAGS="-static" EXTRA_CFLAGS="-I$SR/include" -j$(nproc) trace-cmd
mkdir -p /local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/sysperf/bin
aarch64-linux-gnu-strip -o /local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/sysperf/bin/trace-cmd /local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/github/tools/trace-cmd/tracecmd/trace-cmd
```

## 内核配置

板子内核需要的选项（`/local/mnt/workspace/yyj/develop_linux/git-repository/Talos_repository/upstream_linux-next/linux-sheepdog/linux-next/arch/arm64/configs/defconfig`）。缺了某个事件时，采集脚本会自动跳过，
并在 `meta.txt` 的 `missing_events` 里列出来，报告里对应页面不会出现。

| 选项 | 用途 | 缺了会怎样 |
|---|---|---|
| `CONFIG_FTRACE=y` | ftrace / tracefs 总开关 | 完全不能用 |
| `CONFIG_FUNCTION_TRACER=y`（或任一 tracer） | 选中 `TRACING` / `EVENT_TRACING`，tracepoint 才能录 | 所有事件都没有 |
| `CONFIG_KPROBES=y` `CONFIG_KPROBE_EVENTS=y` | `-k` / `kprobe_events` | 不能加 kprobe |
| `CONFIG_PSI=y`（不要开 `PSI_DEFAULT_DISABLED`） | `/proc/pressure/*`，内存页的 PSI | 内存页没有 PSI |
| `CONFIG_FTRACE_SYSCALLS=y` | `syscall` 模块 | 没有 raw_syscalls |
| `CONFIG_UPROBES=y` `CONFIG_UPROBE_EVENTS=y` | 用户态 uprobe（可选） | 不能加 uprobe |
| `CONFIG_SCHED_TRACER=y` `CONFIG_TRACER_SNAPSHOT=y` | wakeup 延迟 tracer 和 snapshot（可选，手动调试用） | 无影响 |
| `CONFIG_HIST_TRIGGERS=y` | hist trigger / `trace-cmd sqlhist`（可选） | 无影响 |
| `CONFIG_CPU_FREQ=y` | `freq` 模块（`power:cpu_frequency`） | 没有频率页 |
| `CONFIG_CPU_IDLE=y` | `idle` 模块（`power:cpu_idle`）；cmdline 里 `cpuidle.off=1` 时只能看到一个状态 | idle 页不完整 |
| `CONFIG_COMPACTION=y` | `compaction` 事件 | 没有内存规整统计 |
| `CONFIG_DRM_MSM=y/m` | `gpu`、`display` 模块（`drm_msm_gpu`、`dpu` 事件） | 没有 GPU / 显示页 |
| `CONFIG_IKCONFIG_PROC=y` | 在板子上用 `zcat /proc/config.gz` 确认配置（可选） | — |

`sched`、`irq`、`workqueue`、`block`、`vmscan`、`oom` 这几类事件，只要打开了 `EVENT_TRACING` 就有，不需要单独的选项。

当前 defconfig 末尾有两个临时块（不要提交）：

```
# ---- cb0 debug (temporary, do not commit) ----
CONFIG_FTRACE=y
CONFIG_FUNCTION_TRACER=y
CONFIG_FUNCTION_GRAPH_TRACER=y
CONFIG_FUNCTION_GRAPH_RETVAL=y
CONFIG_DYNAMIC_FTRACE=y
CONFIG_KPROBES=y
CONFIG_KPROBE_EVENTS=y
CONFIG_BOOT_CONFIG=y ...          # light_flow 的 bootconfig，sysperf 不需要
CONFIG_BOOTTIME_TRACING=y
CONFIG_HIST_TRIGGERS=y
# ---- sysperf (temporary, do not commit) ----
CONFIG_PSI=y
CONFIG_SCHED_TRACER=y
CONFIG_FTRACE_SYSCALLS=y
CONFIG_TRACER_SNAPSHOT=y
CONFIG_UPROBES=y
CONFIG_UPROBE_EVENTS=y
```

上游 defconfig 里是 `# CONFIG_FTRACE is not set`，所以 FTRACE 必须写在后面覆盖它
（`make defconfig` 会报 `override: reassigning to symbol FTRACE` 警告，这是正常的）。
如果去掉 cb0 debug 块，至少要把 `FTRACE`、`FUNCTION_TRACER`、`KPROBES`、`KPROBE_EVENTS`
挪到 sysperf 块里。

在板子上确认：

```bash
zcat /proc/config.gz | grep -E "CONFIG_(FTRACE|KPROBE_EVENTS|PSI|FTRACE_SYSCALLS)="
ls /proc/pressure                        # PSI
ls /sys/kernel/tracing/events            # 可用的事件
```
