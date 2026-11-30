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

- **读取不取写者。** `read_native_session` 改用 `thread/read`。Cleo 自己打开着的会话，经它自己的 app-server 读取。
- **写消息不再恢复单写者会话。** 新增能力 `SINGLE_WRITER`（Codex 声明）：这类会话的 `prepare_thread` 不打开会话，发送时才恢复。其他 harness（Claude）保持 ADR 0015 的预先打开。
- **空闲且已保存后释放。** 一轮的 `stream_turn` 全部结束（含保存）后，安排在 `IDLE_RELEASE_SECONDS`（300 s）后释放；Cleo 窗口失去焦点时，`release_idle_sessions` 立即释放。
  - 运行中、切换中、正在打开或有待答问题的会话不释放。
  - 释放就是关闭该会话的 SDK 客户端：进程退出，锁随之释放。只有关闭成功才从 Cleo 和 provider 中移除。关闭失败会如实报告（`failed`），会话保留，下次再试。
  - 下一次发送按原 native ID 与保存的选项恢复。
- **会话按保存的选项打开一次。** Codex 的 `create_session` / `resume_session` 接收 `launch_options`，按保存或请求的审批模式和沙箱启动；桌面端建任务时也把所选权限随建会话传入。
  - 以前打开后还要按审批模式重连：多一个 app-server，Cleo 的 MCP 服务也要再就绪一次。
- **占用在提交前报告。** `thread/resume` 遇到写者冲突时抛出 `NativeSessionBusyError`，此时没有任何内容提交，也未写入 Cleo 日志。
- **送达状态。** 发送流新增 `delivery` 事件：
  - `received`：harness 的首个事件或 Codex 的接收确认；
  - `not-received`：`turn/start` 被拒，抛出 `TurnRejectedError`，什么都没执行；
  - `unknown`：应答丢失。

  未送达时，界面把消息和附件放回输入框，排在期间新写的内容之前；队列中的消息回到队列。`unknown` 不放回，避免重发。
- **丢应答只核对、不重发，并保留请求身份。** 每条消息带 Cleo 的 turn key 作为 `clientUserMessageId`（原生历史中记为 `clientId`）。
  - `turn/start` 的应答丢失时，用新的客户端（不用已断开的连接）读已保存历史。找到算已送达；找不到只算“未知”，不算未送达，因为接收它的 app-server 可能还没保存。
  - 断开的会话被关闭；任务记下 `unconfirmed_turn`（turn key 与原文）。
  - 下一次发送恢复会话时，Cleo 已从新的 app-server 拿回写者，旧进程必然已放手、已保存所收的一切，这时的读取才是定论：
    - 找到：补齐该轮。若新消息与原文相同，不再发送，提示“此前已送达”；
    - 找不到：在原轮记下“已核对：未送达”，再正常发送。
- **同步：按原生 ID 补齐，不越过任何一轮。** 新增能力 `HISTORY_SYNC`（`read_native_turns`、`native_turn_events`）。`AgentAdapter.sync_native_history` 逐个处理已结束的原生轮次（遇到仍在运行的一轮即停）：
  - **本任务的轮次**（带本任务消息 ID 的 `clientId`）：本地缺回复、工具或终态时，按原生 item ID 补齐，归在原 turn key 下；已有的 item 跳过。
  - **已记录原生 ID 的轮次**：跳过。
  - **没有消息 ID 的旧轮次**：按“原生文本以 Cleo 记录的原文结尾”一一匹配，各记一次，写入 `native_legacy_turns`。
  - **其余轮次**属于另一端，整轮导入：同轮追加的输入记为 `steer`，保持原生顺序。

  所有事件的 ID 都由原生 turn/item ID 派生，重复同步不新增。同步时机：
  - 任务被打开、窗口回到前台：只读，Cleo 持有写者时不读；
  - 发送前刚恢复会话时：作为定论核对。这次读取失败则在提交前停止发送，否则新一轮会排到它之后的轮次前面。
- **发送分段计时，从点击算起。** reply 计时新增：
  - `sessionOpen`（`reused` / `resumed`）和“打开 harness 会话”阶段；
  - `marks`：`sessionReady`、`handedOff`、`accepted`（Codex）、`firstEvent`；
  - 窗口在 `stream_turn` 的 `timing` 中报告点击时刻、请求发出时刻和先做的事（`createThreadMs`、`switchHarnessMs`）。后端据此给出 `client`（点击→请求、传输）和 `fromClick`（每个时点从点击算起）。

  没有接收确认的 harness 列在 `unavailable` 中。
- **启动分段、重试与检查缓存。**
  - Electron 主进程记录 `windowCreated`、`runtimeChecked`、`backendStarted`、`backendReady`、`workspaceLoaded`，渲染进程报告 `inputReady`。每次启动一行写入 `<userData>/startup-timings.jsonl`，按开机时刻判定 `firstSinceBoot`。
  - 加载页显示当前阶段；同一阶段超过 15 s 提供“重启后台并重试”（`retryStartup`）：
    - 运行环境检查仍在进行：直接用正在检查的运行环境启动后端，不再等待；
    - 否则：重启后端。
  - 打包版启动前原本要串行运行两个 Python 子进程（导入整个后端、解析 Codex 可执行文件）。现在同一运行环境检查通过后记入 `checked-runtime.json`，之后的启动直接用它启动后端，检查改在后台进行；若这次检查失败，后端当次就切回检查回退到的运行环境并重启。

## Alternatives considered

- **写消息时照旧预先恢复，靠失焦释放兜底。** 首条更快，但写草稿就会占住写者，违背 #210“查看、输入均不抢写”。改为减少恢复本身的代价（只打开一次）。
- **只取消订阅，不关闭进程。** 实测在默认卸载延迟下不足以释放写者；关闭 SDK 客户端（进程退出）才能确定释放。
- **Cleo 接入共享的 app-server。** 协议上可行（见上），但 Codex 桌面端能否接入同一后端、工具与审批如何路由，仍待上游（openai/codex#41014）与实机确认。本次不启用，保留探针脚本。
- **把一次查不到当作未送达，提示可以重发。** 复核用“已执行但稍后才保存”的接收方证明这会重复投递，因此改为上述定论核对。
- **以“最后一个属于本任务的轮次”为锚，只导入锚之后的轮次。** 复核证明它会跳过本任务未完成的轮次，以及读取失败后、旧任务首次同步时尚未导入的轮次，因此改为逐轮判定。

## Consequences

- **建/恢复 Codex 会话**（真实 CLI，隔离的 `CODEX_HOME`，不调模型，`scripts/bench_codex_open.py`，各 5 次取中位数，两组）：
  - `main`：建任务 930 / 902 ms，恢复 935 / 891 ms，每次 2 个 app-server；
  - 本分支：建任务 418 / 422 ms，恢复 425 / 495 ms，每次 1 个 app-server。
- 输入时不再预恢复。用替身 harness 测（打开 3 s）：Codex 重启后“先写 5 s 再发”的首个回答从 1.06 s 变为 4.09 s，即一次恢复回到发送路径。真实 CLI 下这一次恢复如上减半。端到端数据见 PR 说明。
- 释放后（失焦或空闲 300 s）的下一条消息同样要先恢复会话。
- 只能改善 Cleo 一侧：Codex 桌面端持有会话时，Cleo 只能报告占用并等用户在那边结束或关闭。
- 应答丢失后同一句的第二次发送会被拦下一次，并告知已送达；再按一次就当作新消息发送。
- 外部验证步骤见 `docs/verification-codex-handoff-and-latency.md`。

## References

- Issue #210、#183、#162；ADR 0015（首屏与发送不等待 harness 导入）
- `cleo/integrations/harnesses/codex.py`（`writer_busy`、`read_native_turns`、`native_turn_events`、`tag_next_turn`、`_uncertain_submission`）、
  `cleo/harnesses/service.py`（`sync_native_history`）、`cleo/desktop/service.py`（`prepare_thread`、`sync_native_history`、
  `release_idle_sessions`、`_stream_productivity`）、`cleo/runtime/timing.py`（`mark`）、`ui/electron/startup-timing.mjs`
- `scripts/probe_codex_handoff.py`、`scripts/bench_codex_open.py`、`scripts/bench_desktop_latency.py`、`scripts/bench_fake_harness.py`
- `ui/electron/dependencies.mjs`（`checkedRuntime`）、`ui/electron/startup-timing.mjs`（`retryStartup`）
