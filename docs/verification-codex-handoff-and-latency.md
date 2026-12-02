# 外部验证：Codex 会话交接（#210）与启动、发送耗时（#183）

本页列出需要真机才能完成的验证：两个桌面应用同时打开、系统重启，以及已登录的 harness。本机可复现的部分见 PR #214 与 ADR 0025。
每项都写明版本与配置、操作步骤、观察点和要记录的数据。

## 共同准备

- **版本**：Cleo 用本分支构建的安装包（`ui/package.json` 版本号 + 提交号），对照版本是 v0.15.2。Codex CLI 用 Cleo 自带的版本（`"$CLEO_CODEX_BIN" --version`，本分支开发时为 `codex-cli 0.172.0`），Codex 桌面端在“关于”中查看。记录 macOS 版本。
- **目录**（macOS）：
  - Cleo 数据：`~/Library/Application Support/Cleo`，下文记作 `$CLEO`。
  - Codex 原生目录：`~/.codex`（两端默认相同；设置了 `CODEX_HOME` 时以它为准），下文记作 `$CODEX`。
- **谁持有写者**：`lsof "$CODEX/thread-writer-locks/<thread-id>.lock"`。命令列中的可执行文件路径会显示是 Cleo 运行环境里的 `codex`，还是 Codex 桌面端自带的。没有输出表示无人持有。锁文件存在不代表有人持有。
- **原生 thread ID**：Codex 桌面端的会话详情；或 `ls -t $CODEX/sessions/*/*/*/ | head`（文件名以 thread ID 结尾）；或 `grep -rl '"native_session_id"' $CLEO/memory --include=manifest.json` 找到任务的 manifest。
- **每次发送的分段**：`sqlite3 "$CLEO/memory/.timings-v1.sqlite3" "select summary from attempts where kind='reply' order by created_at desc limit 3"`。各字段：
  - `client`：点击→发出请求，以及窗口先做的事，如 `createThreadMs`；
  - `fromClick`：`sessionReady`、`handedOff`、`accepted`、`firstEvent`；
  - `sessionOpen`：`reused` / `resumed`；
  - `unavailable`：缺少的信号，例如 `harness 接收确认`。

## #210：Cleo → Codex → Cleo，同一会话，两个应用都开着

配置：Cleo 中的 Codex 开发任务，权限选“工作区可写 + 由你审批”，工作目录为 `W`（一个 git 仓库）。

1. **Cleo 第 1 轮**：发送“在 a.txt 写入 1 并运行 `pwd`”，批准审批。
   - 记录 thread ID 和 `pwd` 输出（应为 `W`）。
   - 轮次结束后在 Cleo 窗口内用 `lsof` 查看写者：应为 Cleo 的 `codex`。
2. **切到 Codex 桌面端**（Cleo 失去焦点后会立即释放空闲会话）。
   - `lsof` 应无输出。
   - 在 Codex 桌面端打开同一 thread ID，发送“在 a.txt 追加 2 并运行 `pwd`”。
   - 记录：是否需要归档、重启或手动处理锁（预期不需要），`pwd`，权限提示，以及 `lsof` 显示的持有者（预期为 Codex 桌面端）。
3. **切回 Cleo**。
   - 任务里应出现第 2 轮：用户消息、`pwd` 等工具事件和回复，位于第 1 轮之后、只出现一次。
   - 来回切换焦点 3 次，条数不变。
   - 发送“在 a.txt 追加 3”：
     - Codex 桌面端已释放会话时直接执行；
     - 未释放时，Cleo 提示“另一个 Codex 客户端正在使用此会话…”，消息和附件回到输入框。这时在 Codex 桌面端结束或关闭会话，再发送一次。
   - 记录：Codex 桌面端何时释放写者（若会自行释放），释放前 Cleo 的提示，以及第 3 轮的 thread ID、`pwd` 和 `a.txt` 内容（预期为 `1\n2\n3`）。
4. **运行中另一端可读、可写草稿**：Cleo 运行一轮或等待审批时，在 Codex 桌面端打开同一会话阅读、写草稿（不发送）。反过来，Codex 桌面端运行时，在 Cleo 中打开任务、写草稿、添加附件。记录两端各自的表现。
5. **丢应答**（可选）：Cleo 运行一轮时，按 `lsof` 找到 Cleo 的 `codex` 进程，执行 `kill <pid>`。
   - 预期提示“连接中断，暂时无法确认…核对前不要重发”，这条消息出现在输入框上方队列的最前面。
   - 切换几次窗口焦点后，点队列里这条的“发送”：Codex 已收到时提示“此前已送达…未重复发送”，回复补入原轮；未收到时执行一次。
   - 用 `$CODEX/sessions` 中的 rollout 核对该句只出现一次。在输入框里重新写同一句再发，应作为新消息执行（rollout 中出现第二次）。
   - 队首这条没有“编辑”和“插入”按钮。它还在队列里时，重载窗口（或重启 Cleo）后应仍在队首，附件和顺序不变；这时再点“发送”，结果同上。
   - 它送达后，再对同一条触发发送（例如断线重连时窗口重放）应提示“此前已送达”，rollout 中不新增轮次。

## #183：启动

1. **重启后首开**：重启 macOS，登录后直接打开 Cleo，等到能在输入框里输入。读取 `$CLEO/startup-timings.jsonl` 的最后一行：
   - `firstSinceBoot: true`；
   - `marks` 中的 `windowCreated`、`runtimeChecked`、`backendStarted`、`backendReady`、`workspaceLoaded`、`inputReady`，单位为毫秒，从主进程启动起算。
2. **同次开机重开**：退出 Cleo（菜单退出，不是关窗口），重新打开，读新的一行（`firstSinceBoot: false`）。重复 3 次。
3. **本机可先跑的对照**（不开窗口，用已安装 Cleo 的运行环境 python 做两项检查，基线用 v0.15.2 的检出）：

   ```sh
   node scripts/bench_desktop_startup.mjs <检出> <wait|checked> "$CLEO/runtimes/online/<id>/python/bin/python3" /tmp/cleo-startup-N
   ```

   基线用 `wait`，本分支用 `checked`（之前检查过的运行环境），再用 `wait` 跑一次本分支表示首次安装。输出从启动起算：`runtimeChecked`、`backendReady`、`workspaceLoaded`（工作区和目录都已返回，是“可输入”的代理端点），以及随后第一条消息的 `firstHarnessEvent`。
4. **首次安装或升级后的第一次启动**单列：此时还没有 `checked-runtime.json`，启动前会做一次运行环境检查。之后的启动会跳过这一步。
5. **对照版本 v0.15.2** 不写这个文件：用屏幕录制（QuickTime）按帧记下“点击图标 → 窗口出现 → 输入框可用”。本分支也同样录一次，把录屏时间与文件中的时间对齐。
6. **慢启动与重试**：加载页同一阶段超过 15 s 会显示阶段名和“重启后台并重试”。记录：是否出现过，点了之后能否恢复，以及恢复后原工作区、会话和历史是否完整（`attempts` 记录重试次数）。

## #183：每次发送（已登录的 Codex、Claude）

1. **基准脚本**，会真实发送“Reply with the single word OK.”。不要设置 `CODEX_HOME`，使用已登录的目录：

   ```sh
   BENCH_PREPARE=1 BENCH_PERMISSIONS='{"access":"workspace-write","approval":"user"}' \
     python scripts/bench_desktop_latency.py <本仓库> /tmp/cleo-bench-home /tmp/cleo-bench-work codex
   ```

   把最后的 `codex` 换成 `claude` 再跑一次，并改用 `BENCH_PERMISSIONS='{"approval":"default"}'`（Claude 没有 `access` 选项）。
   - `new.turn1` 从点击算起，包含 `create_thread`；`new.turn2` 是同会话的连续一轮；`resume.turn1` 是重启后立即发送；`prepared.turn1` 是重启后先写 10 s 再发送。
   - 每项的 `stages.fromClick` 给出交出请求（`handedOff`）、接收确认（`accepted`；Claude 没有这个信号，会列在 `unavailable` 中）和首个回复事件（`firstEvent`）。
   - 对照：用 v0.15.2 的检出加 `BENCH_OLD_PROTOCOL=1` 再跑一次。
2. **在应用里点击发送**：上述三种情况各做一次，然后按“共同准备”中的 `sqlite3` 命令读出分段。

## 实测记录（2026-11-30，本机）

**环境**
- macOS 27.2.1（arm64），电池供电。Cleo 为本分支源码运行（未打包）：真实 Electron 窗口加真实后端，数据目录和窗口配置目录都是隔离的。
- Cleo 侧 `codex-cli 0.172.0`；Codex 桌面端为 `ChatGPT.app` 26.1120.50957（`com.openai.codex`），自带 `codex-cli 0.171.0-alpha.13.2`。两端共用已登录的 `~/.codex`，模型 `gpt-5.6-luna`。
- **与上文步骤的差别**：测试时屏幕已锁定。
  - 系统层面的窗口焦点切换无法发生，Cleo 窗口的失焦、回到前台是在页面里派发 `blur` / `focus` 事件触发的，之后走的是窗口自己的处理和真实后端。
  - 没法往 Codex 桌面端的窗口里输入。另一端的轮次由桌面端自带的 `codex`（app-server）执行，没有经过它的界面。

**#210：同一会话，thread `01a22fb0-a7ba-7242-94fc-6be7f3832482`，工作目录 `W`，权限“工作区可写 + 请求批准”**

| 步骤 | 结果 |
|---|---|
| Cleo 第 1 轮（窗口输入框发送“写入 1 并运行 pwd”） | `pwd` 为 `W`，`a.txt` 为 `1`。写者是 Cleo 的 `codex`。 |
| Cleo 窗口失焦 | 0.5 s 内锁文件消失。此时 Codex 桌面端开着（用 `codex://threads/<id>` 打开），没有自行取走写者。 |
| 另一端第 2 轮（“追加 2 并运行 pwd”） | 恢复同一 ID 用时 0.09 s，无需归档、重启或处理锁。`pwd` 为 `W`，`a.txt` 为 `1 2`。写者是 `ChatGPT.app` 里的 `codex`。 |
| Cleo 回到前台 4 次 | 第 2 轮（消息、思考、`pwd`、回复）出现在第 1 轮之后，只出现一次，条数始终是 9。期间另一端一直持有写者。 |
| 另一端持有时 Cleo 发送“追加 3” | 提交前被拒，日志无新增，`a.txt` 不变，消息回到输入框。 |
| 另一端关闭后再发送 | 直接执行，`a.txt` 为 `1 2 3`，写者回到 Cleo。又重复一轮到 `4`。 |
| 请求丢失（先 `kill -STOP` Cleo 的 `codex`，发送“追加 5”，再 `kill -9`） | 窗口提示“连接中断，暂时无法确认…”，消息在队首，只有“发送”和“移除”，并已存入 `localStorage`。 |
| 重载窗口后点“发送” | 消息仍在队首。核对结果为“没有送达”，随后执行一次，`a.txt` 为 `1 2 3 4 5`。 |
| 重放同一操作 ID | 提示“此前已送达…未重复发送”，`a.txt` 不变。rollout 中 5 条用户消息各出现一次。 |

这几轮都没有触发审批（工作区内写文件和 `pwd`），审批路径未在实机上走到。

**实测发现并已修复**
- 新任务在第一条消息前被释放后，发送总是失败：“读取 Codex 会话历史失败，消息未发送：… thread not loaded”。现在这样的线程视为没有轮次，替换它的新线程按保存的选项打开。
- 另一端占用时消息回到了输入框，窗口里却看不到原因。现在原因显示在输入框上方。

**#183：已登录的发送**（`bench_desktop_latency.py`，从点击算起，秒；Codex 各 3 轮、Claude 各 2 轮，取中位数；机器空闲、未休眠）

| | Codex v0.15.2 | Codex 本分支 | Claude v0.15.2 | Claude 本分支 |
|---|---|---|---|---|
| `create_thread` | 1.75 | 1.23 | 1.72 | 1.69 |
| 新任务首条 → harness 首个回应 | 1.81 | 1.29 | 1.77 | 1.75 |
| 新任务首条 → 首个回答 | 4.03 | 3.56 | 2.60 | 2.27 |
| 连续一轮 → harness 首个回应 | 0.05 | 0.05 | 0.04 | 0.04 |
| 连续一轮 → 首个回答 | 0.98 | 1.00 | 0.56 | 0.60 |
| 重启后立即发送 → harness 首个回应 | 1.55 | 1.06 | 1.59 | 1.57 |
| 重启后立即发送 → 首个回答 | 3.82 | 3.71 | 2.30 | 2.25 |
| 重启后写 10 s 再发 → harness 首个回应 | 0.09 | **0.69** | 0.08 | 0.08 |
| 重启后写 10 s 再发 → 首个回答 | 1.62 | **3.65** | 0.89 | 0.74 |

- 本分支 Codex 的分段（ms，`sessionReady` / `handedOff` / `accepted` / `firstEvent`）：新任务首条 1258 / 1294 / 1300 / 3556；连续一轮 25 / 59 / 64 / 999；重启后立即发 1014 / 1062 / 1068 / 3628；重启后先写再发 646 / 693 / 699 / 3641。
- 本分支 Claude 没有接收确认（列在 `unavailable`）：新任务首条 1719 / 1747 / – / 2263；连续一轮 21 / 48 / – / 601；重启后立即发 1532 / 1573 / – / 2249；先写再发 56 / 88 / – / 746。
- Codex 的“先写再发”变慢，是输入时不再占写者的代价：恢复挪到了发送时，刚恢复的会话模型首答也更慢，合计约 2 s。
- **这一行已不再适用**：这个代价没有被接受，之后改回“写消息时预先打开会话”（ADR 0025），重测见本页末尾。

**窗口启动**（源码运行，同次开机，`startup-timings.jsonl`，ms）：新配置目录首次启动 `windowCreated` 138、`runtimeChecked` 140、`backendStarted` 141、`backendReady` 239、`workspaceLoaded` 241、`inputReady` 256；再次启动 124 / 126 / 127 / 223 / 271 / 289。源码运行不做打包后的运行环境检查，这组数字不能代替打包版和重启后的数据。

**补测（2026-12-01，屏幕已解锁，Codex 桌面端界面参与；thread `01a2303e-bdb5-79c2-b9bd-16011394c91d`）**

| 步骤 | 结果 |
|---|---|
| Cleo 第 1 轮后，用 `codex://threads/<id>` 切到 Codex 桌面端 | 桌面端成为前台，Cleo 窗口收到系统的失焦事件，0.6 s 内锁文件消失。 |
| Codex 桌面端打开同一会话 | 显示 Cleo 的第 1 轮（消息、回复、`pwd` 输出）。它用自己的设置：权限显示为 Full access，模型为 GPT-5.6 Luna Extra High，不沿用 Cleo 任务的“工作区可写 + 请求批准”。 |
| 桌面端打开会话后（没有发送任何消息） | 它的 app-server 取得了该会话的写者，空闲 3 分钟未放开。 |
| 桌面端切到另一个会话 | 5 s 内取得那个会话的写者，原会话的写者 94 s 内没有放开。 |
| 桌面端持有时 Cleo 发送 | 提交前被拒，输入框上方显示“另一个 Codex 客户端正在使用此会话…”，消息回到输入框，日志无新增。 |
| 退出 Codex 桌面端 | 1 s 内无人持有写者。Cleo 再按一次发送即执行。 |
| Cleo 一轮需要审批（沙箱外联网运行 `curl`） | 窗口弹出“需要你的确认”，可选“仅允许这一次”或“取消此次请求”。 |
| Cleo 等待审批时，另一个进程读取和恢复同一会话 | 读取成功（4 轮），恢复被拒（`already has an active writer`）。批准后命令在沙箱外执行，输出 `HTTP/2 200`。 |
| 另一端的一轮正在运行（`sleep`）时 Cleo 回到前台 | 修复后不导入。该轮结束后整轮出现一次（消息、`sleep`、回复），再同步 3 次条数不变。 |

- **结论：与这个版本的 Codex 桌面端，Cleo → Codex 可以直接接续，Codex → Cleo 不行。** 桌面端打开过的会话会一直占着写者，观察到的释放方式只有退出桌面端。#210 的第一条验收（两个应用都开着，Cleo → Codex → Cleo）在独立后端下达不到，要靠共享 app-server 或桌面端提供释放方式。
- **又发现并已修复：** 另一个进程读取时，对方还在运行（执行工具、等待审批）的一轮状态是 `interrupted`。此前 Cleo 会把它当成已取消的一轮导入，之后不再更新，回复和工具都缺。现在最新一轮读作 `interrupted` 时先不导入，等它结束或 Cleo 自己拿到写者再处理。

**仍未做**
- 在 Codex 桌面端界面里发送一轮：系统不允许本次自动化向它模拟点击和键入，另一端的轮次仍由它自带的 `codex` 执行。
- 桌面端更长时间空闲后是否放开写者（只观察了几分钟）。
- 重启后的首次启动、打包版的启动、v0.15.2 的录屏对照、慢启动重试。

**改回“写消息时预先打开 Codex 会话”之后的重测（2026-12-01，已登录 Codex，各 3 轮中位数，从点击到 harness 首个回应，秒）**

| | v0.15.2 | 本分支 |
|---|---|---|
| `create_thread` | 1.77 | 1.22 |
| 新任务首条 | 1.83 | 1.28 |
| 连续一轮 | 0.06 | 0.05 |
| 重启后立即发送 | 1.56 | 1.08 |
| 重启后写 10 s 再发 | 0.10 | 0.10 |

- “先写再发”三轮的 `sessionOpen` 都是 `reused`，`accepted` 在点击后 80–118 ms：发送时会话已经打开。
- 这一轮两边都出现了 25–41 s 的模型慢响应，到首个回答的时间不具可比性，不据此下结论。
- 第一轮与界面冒烟测试同时运行，数值偏高，中位数取自三轮。
