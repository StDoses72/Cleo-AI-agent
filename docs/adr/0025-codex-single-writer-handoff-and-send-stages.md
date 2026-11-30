# 0025. Codex 会话只在发送时由 Cleo 持有写者、空闲即释放；发送与启动按阶段计时

- **Status**: Proposed
- **Date**: 2026-11-30

## Context

Issue #210：Cleo 与 Codex 桌面端要能轮流接续同一个原生会话（同一 thread ID 与工作目录，两端都保持打开）。
Codex 的原生存储一次只允许一个进程写一个会话：加载会话的 app-server 在 `$CODEX_HOME/thread-writer-locks/`
上持有 OS 独占锁，另一个进程的 `thread/resume` 在任何模型调用之前返回 `-32600 … already has an active writer`。
用本机 codex-cli 0.172.0 复现（`scripts/probe_codex_handoff.py`，隔离的 `CODEX_HOME`，无模型调用）：

- 同一个 app-server 上的两个协议客户端可先后恢复同一线程，后端只加载一份（共享后端可行）；
- 独立的第二个 app-server 可以 `thread/read`，可写恢复冲突；两个客户端都取消订阅后 0.5 s 仍冲突（默认的空闲卸载延迟）；
- 持有方进程退出后，另一进程约 30 ms 恢复成功。

Cleo 之前的做法与此冲突：开始写消息时就 `prepare_thread` 恢复可写会话（ADR 0015），`read_native_session`
也先 `thread/resume`；会话打开后一直持有到 Cleo 退出。另一端在 Codex 中完成的轮次也不会回到 Cleo 的时间线。

Issue #183（续 ADR 0015）：需要把每次发送拆成「打开会话 → 交给 harness → harness 确认接收 → 首个回复事件」，
把启动拆成「创建窗口 → 运行环境检查 → 后端就绪 → 首个工作区 → 输入框可用」，并区分系统重启后首开与同次开机重开；
慢启动要能看到在等什么，并能重试。

## Decision

- **读取不取写者。** `read_native_session` 改用 `thread/read`；Cleo 自己打开着的会话经它自己的 app-server 读取。
- **写消息不再恢复单写者会话。** 新能力 `SINGLE_WRITER`（Codex 声明）：这类会话的 `prepare_thread` 不打开会话，
  发送时才恢复。其他 harness（Claude）保持 ADR 0015 的预先打开。
- **空闲且已保存后释放。** 一轮的 `stream_turn` 全部结束（含保存）后排一个 `IDLE_RELEASE_SECONDS`（300 s）的释放；
  Cleo 窗口失去焦点时 `release_idle_sessions` 立即释放。运行中、切换中、正在打开或有待答问题的会话不释放。
  释放即关闭该会话的 SDK 客户端（进程退出，锁随之释放）；下一次发送按原 native ID 与保存的选项恢复。
- **占用在提交前报告。** `thread/resume` 遇到写者冲突抛出 `NativeSessionBusyError`，此时没有任何内容提交、也未写入 Cleo 日志；
  界面把消息和附件放回输入框，再次发送只重做恢复。
- **每条消息带 ID。** Cleo 把本轮的 turn key 作为 `clientUserMessageId` 发给 `turn/start`（原生历史里记为 `clientId`）。
  `turn/start` 的应答因连接中断丢失时，先读已保存历史核对：找到则报「已送达、回复丢失」，未找到报「未送达，可重发」，
  读不到报「无法确认」（`SubmissionUncertainError`），都不自动重发。
- **另一端的轮次按原生顺序并入。** 新能力 `HISTORY_SYNC`（`read_native_turns`、`native_turn_events`）。
  `AgentAdapter.sync_native_history` 以「最后一个属于本任务的原生轮次」为锚（日志里的 `native_turn_id`，或带本任务消息 ID 的 `clientId`），
  只追加锚之后已结束的轮次；事件 ID 由原生 turn/item ID 派生，重复同步不产生重复记录；仍在运行的轮次留到下次。
  完全找不到锚（本功能之前的任务）时，把最新轮次记为 `native_history_mark`，不导入，避免把自己的旧轮次复制一遍。
  同步时机：任务被打开或窗口回到前台（`sync_native_history`），以及发送前刚恢复会话时；Cleo 持有写者期间别人无法写入，因此不读。
- **发送分段计时。** reply 计时增加 `sessionOpen`（`reused` / `resumed`）、「打开 harness 会话」阶段，以及 `marks`：
  `sessionReady`、`handedOff`、`accepted`（Codex 的 `runtime_turn_started`）、`firstEvent`。没有接收确认的 harness
  在 `unavailable` 中注明。`scripts/bench_desktop_latency.py` 输出每轮的这些分段；`scripts/bench_fake_harness.py`
  用固定耗时的替身 harness 让两个检出可以不发真实消息地对比。
- **启动分段与重试。** Electron 主进程记录 `windowCreated`、`runtimeChecked`、`backendStarted`、`backendReady`、
  `workspaceLoaded`，渲染进程报告 `inputReady`；每次启动一行写入 `<userData>/startup-timings.jsonl`（保留 200 条），
  按开机时刻判定 `firstSinceBoot`。加载页显示当前阶段，同一阶段超过 15 s 提供「重启后台并重试」。

## Alternatives considered

- **写消息时照旧预先恢复，靠失焦释放兜底。** 首条更快，但写草稿就会占住写者，违背 #210「查看、输入均不抢写」。
  按验收要求不采用；实测代价见下文，可再评估。
- **只取消订阅，不关闭进程。** 实测默认卸载延迟下不足以释放写者；关闭 SDK 客户端（进程退出）是确定的释放。
- **Cleo 接入共享的 app-server。** 协议上可行（见上），但 Codex 桌面端能否接入同一后端、工具与审批如何路由仍待上游
  （openai/codex#41014）与实机确认；本次不启用，保留探针脚本。
- **按提示文本匹配判断哪些原生轮次属于 Cleo。** 文本可重复，改用原生 ID 与 `clientId`。

## Consequences

- 用替身 harness（打开会话 3 s、确认 0.2 s、首个事件再 0.8 s）比较 `main` 与本分支，`BENCH_PREPARE_SECONDS=5`：
  Codex 重启后「先写 5 s 再发」的首个回答从 1.06 s 变为 4.09 s，即一次恢复的时间回到发送路径；
  同会话连续发送（1.03 s）、未预热的恢复后首条（4.08 s）与 Claude 的预热路径（1.07 s）不变。真实 Codex 的恢复时间需实机测量。
- 释放后（失焦或空闲 300 s）的下一条消息同样要先恢复会话。
- 只能改善 Cleo 一侧：Codex 桌面端持有会话时，Cleo 只能报告占用并等用户在那边结束或关闭。
- `prepare_thread` 对 Codex 返回 `preparing: false`；新增渲染进程方法 `sync_native_history`、`release_idle_sessions`。

## References

- Issue #210、#183、#162；ADR 0015（首屏与发送不等待 harness 导入）
- `cleo/integrations/harnesses/codex.py`（`writer_busy`、`read_native_turns`、`native_turn_events`、`tag_next_turn`、`_uncertain_submission`）、
  `cleo/harnesses/service.py`（`sync_native_history`）、`cleo/desktop/service.py`（`prepare_thread`、`sync_native_history`、
  `release_idle_sessions`、`_stream_productivity`）、`cleo/runtime/timing.py`（`mark`）、`ui/electron/startup-timing.mjs`
- `scripts/probe_codex_handoff.py`、`scripts/bench_desktop_latency.py`、`scripts/bench_fake_harness.py`
