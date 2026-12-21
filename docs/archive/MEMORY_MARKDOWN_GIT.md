# Markdown 偏好与内嵌 Git（历史设计）

> 本文仅用于理解旧版本保留的文件。Cleo 已停用 DreamAgent 和项目偏好写入。当前行为见[跨 Harness 读取原生记忆和历史](../guide/history.md)。

旧版项目 `MEMORY.md` 直接保存当前偏好。DreamAgent 逐块提出明确的 old/new 编辑，在候选文本中顺序合并，全部块完成后发布一次，不再向事实 SQLite 或 persona 写入提取条目。原始会话和现有历史索引继续保留。

## 内容与读取

文件接受 `# User Preferences` 或 `# 用户偏好` 标题及单行列表。上限为完整文件 6,000 Unicode 字符、30 条偏好；手动整理可附一个 `## Last Consolidation` 小节，上限 1,500 字符、模型至多五条短状态，每条最多 200 字符且不能包含换行。这些单行限制同时写入模型的 JSON Schema 并在接收时校验。字符预算不是所有 provider 的 token 计量。

模型返回的 JSON 或字段格式不合法时，DreamAgent 保留当前块的原始证据，将具体校验错误交给模型重新生成，最多尝试三次（首次请求加两次纠正）。API 与本地 harness 共用这条规则，每次请求仍检查输入预算；不直接截断内容或接受部分 JSON。连续失败保留已完成块且不发布部分记忆，下次整理可从断点继续。连接故障、取消、输出截断及发布错误不进入这条格式纠正循环。

新增、替换和删除偏好均必须有当前块的直接用户证据引用；移除已有冲突条目也不能仅凭文件排列、时间或模型判断决定。同义重复不重写；任一操作旧值不唯一、超预算或来源错误，均不发布候选。模型对事实与偏好的语义判定仍可能失败，来源存在不等于结论必然正确。

项目偏好由聊天启动上下文和生产力 adapter 的当前范围上下文读取；原始用户消息保持原样保存，不把注入偏好再伪装成用户证据。

`search_long_term_memory` 保留兼容名称，只返回当前 Markdown 偏好，绝不回退查询旧事实。`read_project_memory` 显式读取偏好、历史交接快照及 Git 记录。`memory_history` 只读查看最近提交。其他历史工具继续读取原始来源。

新候选与有效默认偏好冲突且缺乏明确取代证据时，只跳过该候选；同批其他有效修改仍发布。旧 `.memory-review.json` 只作为历史矛盾条目的排除记录，不把它当常规待澄清队列。旧吞掉有效编辑的冲突 checkpoint 会重新核对证据。发布失败保留 pending 与处理位置，可靠发布后才推进游标。并发修改先重新读取当前正文再核对，不能覆盖外部修改。

人格功能已移除，包括生成、读取、注入、工具和概览。旧 persona 文件及数据库保留原样且不读取；旧配置字段被忽略，不将旧人格转成项目偏好。删除旧数据须由用户另行决定。全局偏好管理和语义向量检索不在本次新增范围。

## 编辑会话与后台恢复

编辑历史消息时，桌面先取消并等待后台整理停止，再取得同一个项目整理锁。已经开始的发布会先完成；provider 拒绝回退时，不追加本地 rewind 标记，也不清除检查点。成功回退后，先持久化标记，再清除旧的未发布提取结果并重新登记待整理来源。后续预览和提取只使用仍有效的会话事件；已经提交的偏好和整理进度继续保留。普通新增事件仍可复用旧快照中已完成的提取。

重启后，持久状态为 `running` 的来源也可进入后台队列。DreamAgent 先取得原有跨进程项目锁并重新检查来源，因此仍在运行的整理不会被接管；崩溃遗留的整理可以复用检查点继续。取消等待项目锁的后台任务不会重置另一个工作进程的运行状态。

## Git 边界与恢复

整理和 Git 历史操作需要系统已安装 Git，且 Cleo 启动时的 PATH 能找到 `git` 命令。桌面发布包不另行捆绑 Git；没有配置远端或全局 Git 作者也可以使用本地记忆版本管理。

仓库位于配置的 memory 根目录内，拥有自己的 `.git`，不是源码仓库的 submodule。默认忽略全部文件，仅通过精确路径强制暂存 `<space>/projects/<project>/MEMORY.md`。已有源码策略文件仍由父源码仓库维护。

没有变化不提交。首次修改已有或人工编辑的文件，会先提交原始基线，再提交本次记忆变更；该基线提交用于避免人工内容无版本可查。正常的后续整理一次变化只产生一个提交。没有 remote 也可使用，不自动推送、不修改全局 Git 作者或配置。

发布持有根目录锁，核对当前文件和提取基线一致，并使用 `.git/cleo-publish.json` 临时发布日志协调文件替换与提交。提交失败恢复旧文件；进程中断保留日志，下一次整理先恢复，恢复前读取明确报告不可用。检测到中断期间人工修改时不覆盖，报告需协调。完成后删除日志。

Git 当前仅允许白名单文件；若已有内层仓库跟踪其他内容，会报错而不擅自清理。`MemoryRepository.revert(space, project, commit)` 可撤销一个提交的偏好增删，保留后来无关条目；目标已变化则拒绝自动撤销。此 API 不回滚项目源码。UI 显示最近记忆提交；当前未添加 UI 撤销按钮。

Git 历史会增长，旧值仍可存在于历史中。普通删除不是彻底遗忘；全历史重建和历史擦除需独立审查。原始会话的保留政策也没有被改变。

## 旧格式迁移

事实型旧 Markdown 不继续作为有效偏好注入，也不会被静默覆盖。记忆页显示迁移提示。旧数据库和文件原样保留，避免丢失独有手写内容。

先在源目录以外生成预览（使用当前配置的 DreamAgent 模型）：

```powershell
python scripts/migrate_memory.py --source-root <memory根目录> --space productivity --project 17214 --output <任务临时目录>/preview.md
```

可用 `--sessions id1,id2` 限定来源。预览从原始会话重新形成偏好，不把旧提炼事实作为真值；在隔离临时目录运行，结束前检查源文件 hash 未变。所有会话与模型原始输出都不提交到源码仓库。

审查预览并核实旧文件中是否有独有人工内容后，才显式应用：

```powershell
python scripts/migrate_memory.py --source-root <memory根目录> --space productivity --project 17214 --apply-reviewed <已审查文件> --expected-hash <预览报告的原文件hash>
```

应用检查原文件仍一致，并将旧正文基线保存在内层 Git 后发布新文件；不会删除旧 SQLite 或原始会话。本 PR 的开发和模型评测没有对真实 17214 数据执行应用。

## 验证

确定性回归覆盖 Markdown 编辑、真实嵌套 Git、提交失败、重试、撤销中间提交、冲突抑制及澄清后的修复。原有断点、取消、原始事件前缀与 MCP 测试已迁移到新输出契约。

```powershell
python -m pytest tests/memory tests/agents/test_dream.py tests/integrations/test_memory_mcp.py
python scripts/evaluate_memory.py --cases P01,P13,P14 --output <任务临时目录>/smoke.json
python scripts/evaluate_memory.py --repeat 3 --output <任务临时目录>/development.json
python scripts/evaluate_memory.py --fixtures tests/fixtures/memory_rewrite/holdout.json --output <任务临时目录>/holdout.json
```

评测通过生产 SessionStore 与 DreamAgent，期望答案不传给模型。JSON 报告仅是可删除的评测产物；`change_matches` 只检查变化契约，不代表语义正确。须人工核对每项 must_keep/must_not，错误与重试都列入最终报告。
