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
- **写消息时预先打开会话，Codex 也一样。** 发送不应是对 harness 的第一次调用（ADR 0015），所以开始写消息就在后台恢复会话。这意味着在 Cleo 里写消息会占住 Codex 会话的写者；两端同时打开时互不抢写，留给共享 app-server 解决。
  - 曾改为“发送时才恢复”（输入不占写者），已登录实测后撤回，见 Alternatives。
  - 窗口每 5 s 至多请求一次预先打开；会话已打开或正在打开时后端立即返回。
  - 新增能力 `SINGLE_WRITER`（Codex 声明），只决定下一条的释放。
- **空闲且已保存后释放。** 一轮的 `stream_turn` 全部结束（含保存）后，安排在 `IDLE_RELEASE_SECONDS`（300 s）后释放；Cleo 窗口失去焦点时，`release_idle_sessions` 立即释放。
  - 运行中、切换中或有待答问题的会话不释放。正在为一条在写的消息打开的会话，等它打开后一并释放，否则它会在窗口退到后台期间一直被占着。
  - 预先打开后一直没用的会话，同样在空闲 300 s 后释放。
  - 释放之后，用户再次输入，或带着待发的消息（已写的草稿、附件、排队的消息）回到窗口时，重新在后台打开。
  - 释放就是关闭该会话的 SDK 客户端：进程退出，锁随之释放。
    - SDK 会先丢掉进程句柄再关闭进程。Cleo 在关闭前自己拿住进程对象，关闭后确认它已退出，必要时 terminate、kill。
    - 只有确认退出才从 Cleo 和 provider 中移除。关闭失败会如实报告（`failed`），会话保留，下次再试。
    - 断线后关不掉的会话同样保留，下次发送或释放时先关闭。
    - 应答迟到而原生轮次仍在运行的会话不关闭（见“丢应答”一条）。
  - 下一次发送按原 native ID 与保存的选项恢复。
- **会话按保存的选项打开一次。** Codex 的 `create_session` / `resume_session` 接收 `launch_options`，按保存或请求的审批模式和沙箱启动；桌面端建任务时也把所选权限随建会话传入。
  - 以前打开后还要按审批模式重连：多一个 app-server，Cleo 的 MCP 服务也要再就绪一次。
- **占用在提交前报告。** `thread/resume` 遇到写者冲突时抛出 `NativeSessionBusyError`，此时没有任何内容提交，也未写入 Cleo 日志。
  - 原因显示在输入框上方，消息回到输入框。日志里没有这次发送，会话一经重读，时间线上的临时提示就没了（实机发现）。
- **还没发过消息的线程没有可读的历史。** 新任务在第一条消息前被释放（失焦、空闲或重启）时，它的原生线程从未保存，恢复时改开一个新线程，并按任务保存的选项打开。app-server 读不了这样的线程（`thread not loaded`），所以本进程新开且尚未发送的线程直接视为没有轮次，发送前不读（实机发现：否则这类任务每次发送都以“读取会话历史失败”告终）。
- **送达状态。** 发送流新增 `delivery` 事件：
  - `received`：harness 的首个事件或 Codex 的接收确认；
  - `not-received`：`turn/start` 被拒，抛出 `TurnRejectedError`，什么都没执行；
  - `unknown`：应答丢失。

  - `already-delivered`：重试的操作此前已送达，不再发送。

  未送达时，界面把消息和附件放回它所属任务的输入框（新任务就是刚建的那个），排在期间新写的内容之前；队列中的消息回到队列。`unknown` 的消息放到队列最前，并带着这次发送的操作 ID：它不参与自动续发，由用户再次发送时沿用同一 ID。
  - 它连同附件存入窗口的 `localStorage`（`cleo-unconfirmed-sends`），窗口重载后仍在原任务队首，重发仍用原 ID。
  - 它不能被编辑回输入框或插入当前运行：那会让同一意图换一个 ID 再发一次。可以发送（先核对）或移除。
  - 它还在队列里时，排在后面的消息也不自动续发。
- **丢应答只核对、不重发，按操作身份去重。** 每条消息带 Cleo 的 turn key 作为 `clientUserMessageId`（原生历史中记为 `clientId`）。窗口每次发送的 `run_id` 就是操作身份：重试沿用它，新写的消息（哪怕同文、或同文不同附件）都是新的操作。
  - `turn/start` 的应答丢失时，用新的客户端（不用已断开的连接）读已保存历史。找到算已送达；找不到只算“未知”，不算未送达，因为接收它的 app-server 可能还没保存。
  - 任务记下 `operations[run_id] = turn key`，并在 `unconfirmed_turns` 中记录该轮的状态（`unknown` / `delivered` / `not_delivered`）。状态只会被核对推进，不会被刷新清除。
  - 会话只要被打开（发送、权限变更或其他途径），就记为“未核定”。发送前，用持有写者时的读取核定一次；读取失败就保持未核定，原地重试时会再读。这时 Cleo 已从新的 app-server 拿回写者，旧进程必然已放手，且已保存它所收的一切：
    - 找到：补齐该轮，记为 `delivered`。同一操作的重试不再发送，提示“此前已送达”，无论此前窗口刷新过几次；
    - 找不到：在原轮记下“已核对：未送达”，重试正常发送一次。
  - 到达过 harness 的操作记入 `delivered_operations`：首发成功、补发成功，或应答丢失但历史中已有。之后重放同一 `run_id` 一律回 `already-delivered`，不再发送。同一次运行内追加的输入不是新的操作，不受此限。
  - 记录有上限：已核定的保留最新 100 条，仍为 `unknown` 的不淘汰。
  - 应答只是迟到（连接仍在）且历史显示该轮仍在运行时，不关闭进程：关闭会终止这一轮。会话记为 `detached` 并留在 Cleo：
    - 读到该轮结束之前不释放，也不在它后面提交新消息（提示未发送，可稍后再发）；
    - 窗口回到前台或释放时经会话自己的进程读取，该轮结束后按原 turn key 补齐；
    - 该进程不再应答时，用户下一次发送会关闭它，之后从新进程恢复。
- **同步：按原生 ID 补齐，不越过任何一轮。** 新增能力 `HISTORY_SYNC`（`read_native_turns`、`native_turn_events`）。`AgentAdapter.sync_native_history` 逐个处理已结束的原生轮次（遇到仍在运行的一轮即停）：
  - **本任务的轮次**（带本任务消息 ID 的 `clientId`）：本地缺回复、工具或终态时补齐，归在原 turn key 下。已记录与否按“item ID + 事件种类”判断，工具的开始和结果分开算；补齐最新一轮后，任务状态改为该轮的终态。
  - **已记录原生 ID 的轮次**：跳过。
  - **没有消息 ID 的旧轮次**：按“原生文本以 Cleo 记录的原文结尾”匹配，写入 `native_legacy_turns`（原生 ID → Cleo 消息）。每条本地消息只匹配一次，之后另一端发出的同文消息照常导入。带消息 ID 发出的消息（日志中记 `tagged`）和待核对的消息不参与文本匹配：它没送达时，另一端发的同文消息仍是另一端的一轮。
  - **其余轮次**属于另一端，整轮导入：同轮追加的输入记为 `steer`，保持原生顺序。

  - **最新一轮读作 `interrupted` 时先不处理**（Cleo 自己持有写者时除外）。别的进程读会话时，对方还在运行的一轮就是这个状态，实机上曾因此把它当成已取消的一轮导入、之后不再更新。它后面有了新的一轮，或 Cleo 恢复会话拿到写者后，才算定论。代价：另一端真的中断了最后一轮时，Cleo 要到下一次发送才显示它。

  所有事件的 ID 都由原生 turn/item ID 派生，重复同步不新增。同步时机：
  - 任务被打开、窗口回到前台：只读，Cleo 持有写者时不读；
  - 发送前刚恢复会话时：作为定论核对。这次读取失败则在提交前停止发送，否则新一轮会排到它之后的轮次前面。
- **发送分段计时，从点击算起。** reply 计时新增：
  - `sessionOpen`（`reused` / `resumed`）和“打开 harness 会话”阶段；
  - `marks`：`sessionReady`、`handedOff`、`accepted`（Codex）、`firstEvent`；
  - 窗口在 `stream_turn` 的 `timing` 中报告点击时刻、请求发出时刻和先做的事（`createThreadMs`、`switchHarnessMs`）。
  - 后端记下收到请求的时刻，用与计时相同的单调时钟；计时开始前的等待（权限、后台任务等）记为 `backendBeforeTimingMs`，并计入 `fromClick`，所以从点击到各时点是连续的。

  harness 重复用户消息的回显不算首个回复；只以最终返回值给出回复的 harness，在 provider 返回的那一刻记下首个回复，之后 Cleo 自己的保存和通知不计入。没有接收确认的 harness 列在 `unavailable` 中。
- **启动分段、重试与检查缓存。**
  - Electron 主进程记录 `windowCreated`、`runtimeChecked`、`backendStarted`、`backendReady`、`workspaceLoaded`，渲染进程报告 `inputReady`。每次启动一行写入 `<userData>/startup-timings.jsonl`，按开机时刻判定 `firstSinceBoot`；读不到开机时长（如 `uv_uptime EPERM`）时照常启动，该值记为 null。
  - 加载页显示当前阶段；同一阶段超过 15 s 提供“重启后台并重试”（`retryStartup`）：
    - 运行环境检查仍在进行：直接用正在检查的运行环境启动后端，不再等待；
    - 否则：重启后端。
  - 打包版启动前原本要串行运行两个 Python 子进程（导入整个后端、解析 Codex 可执行文件）。现在同一运行环境检查通过后记入 `checked-runtime.json`，之后的启动直接用它启动后端，检查改在后台进行。若这次检查失败，后端当次切回检查回退到的运行环境，但要等进行中的轮次（包括其中的审批和提问）结束后再重启（`restartWhenIdle`）。

## Alternatives considered

- **发送时才恢复，输入不占写者。** 最初的做法，符合 #210“查看、输入均不抢写”。已登录 Codex 实测（3 轮中位数）：重启后“先写 10 s 再发”，到 harness 接收由 0.09 s 变为 0.69 s，到首个回答由 1.62 s 变为 3.65 s（刚恢复的会话，模型首答本身也更慢）；窗口失焦后回来发送同理。用户决定以发送速度为先，撤回这一条。
- **只取消订阅，不关闭进程。** 实测在默认卸载延迟下不足以释放写者；关闭 SDK 客户端（进程退出）才能确定释放。
- **Cleo 接入共享的 app-server。** 协议上可行（见上），但 Codex 桌面端能否接入同一后端、工具与审批如何路由，仍待上游（openai/codex#41014）与实机确认。本次不启用，保留探针脚本。
- **把一次查不到当作未送达，提示可以重发。** 复核用“已执行但稍后才保存”的接收方证明这会重复投递，因此改为上述定论核对。
- **以“最后一个属于本任务的轮次”为锚，只导入锚之后的轮次。** 复核证明它会跳过本任务未完成的轮次，以及读取失败后、旧任务首次同步时尚未导入的轮次，因此改为逐轮判定。

## Consequences

- **建/恢复 Codex 会话**（真实 CLI，隔离的 `CODEX_HOME`，不调模型，`scripts/bench_codex_open.py`，各 5 次取中位数，两组）：
  - `main`：建任务 930 / 902 ms，恢复 935 / 891 ms，每次 2 个 app-server；
  - 本分支：建任务 418 / 422 ms，恢复 425 / 495 ms，每次 1 个 app-server。
- **已登录 Codex 的发送**（3 轮中位数，从点击到 harness 接收，v0.15.2 → 本分支）：新任务首条 1.83 → 1.28 s，连续一轮 0.06 → 0.05 s，重启后立即发 1.56 → 1.08 s，重启后先写 10 s 再发 0.10 → 0.10 s（会话已在输入时打开）。记录见验证文档。
- 释放后（失焦或空闲 300 s）不输入、直接发送的那一条，仍要在发送时恢复会话（约 1 s）；先输入再发则不用等。
- 在 Cleo 里写消息会占住 Codex 会话的写者：另一个 Codex 客户端这时恢复同一会话会被拒，直到 Cleo 窗口退到后台。
- 只能改善 Cleo 一侧：Codex 桌面端持有会话时，Cleo 只能报告占用并等用户在那边结束或关闭。
  - 实机（桌面端 26.1120.50957）：桌面端只要打开过会话就取得写者，空闲数分钟、切到别的会话都不放开，退出桌面端才放开。所以 Cleo → Codex 可直接接续，Codex → Cleo 目前要先退出桌面端。两端都开着的完整往返，需要共享 app-server 或桌面端提供释放方式。
- 应答丢失的消息只能从队列里以原操作重试；在输入框里重新写同一句，就是一条新消息。
- **启动**（真实运行环境 python 跑两项检查，暖缓存，`scripts/bench_desktop_startup.mjs`，各 5 轮中位数）：
  - 启动到工作区与目录都已返回（加载页据此显示输入框）：基线 209 ms，本分支 99 ms；本分支首次安装后仍需等检查，为 210 ms。
  - 接着新建 Codex 任务并发出第一条消息，到 harness 首个回应：基线 2465 ms，本分支 2065 ms。
- 外部验证步骤见 `docs/verification-codex-handoff-and-latency.md`。

## References

- Issue #210、#183、#162；ADR 0015（首屏与发送不等待 harness 导入）
- `cleo/integrations/harnesses/codex.py`（`writer_busy`、`read_native_turns`、`native_turn_events`、`tag_next_turn`、`_uncertain_submission`）、
  `cleo/harnesses/service.py`（`sync_native_history`）、`cleo/desktop/service.py`（`prepare_thread`、`sync_native_history`、
  `release_idle_sessions`、`_stream_productivity`）、`cleo/runtime/timing.py`（`mark`）、`ui/electron/startup-timing.mjs`
- `scripts/probe_codex_handoff.py`、`scripts/bench_codex_open.py`、`scripts/bench_desktop_latency.py`、`scripts/bench_fake_harness.py`
- `ui/electron/dependencies.mjs`（`checkedRuntime`）、`ui/electron/startup-timing.mjs`（`retryStartup`）
