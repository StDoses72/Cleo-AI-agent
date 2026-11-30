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
