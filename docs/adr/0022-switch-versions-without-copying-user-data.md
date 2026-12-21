# 0022. 版本切换不再复制用户数据；旧快照由用户确认后清理

- **Status**: Accepted
- **Date**: 2026-11-30

## Context

v0.15.1 及更早，`ui/electron/program-store.mjs::ProgramStore.activate` 在切换程序之前调用 `backup("apply-<id>")`，
把 `config`、`data`、`memory`、`skills`、`PERSONA.md`、`AGENTS.md` 整份复制到 `evolution/backups/apply-<id>`，写完
`snapshot.json` 并登记到 `transaction.backup` 后才继续切换，随后 `pruneBackups()` 把完整快照限制为 3 份（#104）。
`program-handoff.mjs::runHandoff` 在回退时也走 stage/activate，所以一次失败的切换可能留下多份快照。

这份副本从来不参与恢复：`recover()` 只换程序与选择状态，旧事务的 `restore` 字段被忽略，已有回归用例覆盖
「旧备份不存在仍可回退并保留最新数据」。它的作用只是意外损坏时的人工留存副本。代价却在每次切换的关键路径上：
#190 在 Windows 0.14.1 → 0.14.2 实测复制 3.44 GiB、67,745 个文件用了 4 分 49 秒，清理旧快照和激活又用了约 19 秒；
#166 记录一台机器上三份快照合计约 9.5 GiB。复制失败（磁盘不足、链接）会让整次切换失败。

存储页把 `lastApplication.backup` 引用的快照显示为「恢复所需的数据备份」，这与恢复流程不读取它的事实不符。

## Decision

1. **切换不复制数据。** `activate()` 不再调用备份，也不在切换路径上清理旧快照；`ProgramStore.backup` 与
   `rejectLinks` 删除。新事务的 `backup` 字段仍写 `null`，保持旧程序读到的形状。
2. **兼容旧日志。** 旧控制器登记过 `backup` 的事务照常恢复，字段原样保留并进入 `lastApplication`；
   旧控制器复制到一半留下的 `apply-<id>` 目录不补全、不提升，也不在切换路径上删除。保留的旧程序（v0.15.1 及更早）
   由它发起切换时仍会复制，新程序无法改变已发布程序的行为；新旧程序可以互相接手对方登记的事务。
3. **不再按数量自动删除。** `pruneBackups()` 只在正常启动确认后运行，且只把旧程序已写入 `backupCleanupPending`
   的删除做完（事务或最近一次切换引用的除外），不再按「最多 3 份」新增删除目标。旧程序发起切换或启动时仍按自己的
   3 份规则裁剪，这是已发布程序的行为。（第 1 轮实现仍按 3 份自动新增目标，评审指出违反「用户明确清理」后改为此方案。）
4. **存储页如实描述并由用户清理。** `storage-reclaim.mjs::storageInventory` 把 `apply-UUID` 快照列为
   `reclaim / manual`，原因写明「旧版切换前留下的数据副本，回退不需要」；未写完 `snapshot.json` 的列为「未完成的旧数据副本」，
   同样手动回收；进行中的事务引用的保留（「版本切换进行中」）；非 `apply-UUID` 名称（手工备份）保留。
   用户确认删除后失败（文件锁、权限、部分删除）的条目记入 `storageCleanupPending`，下一次自动清理按 `automatic` 重试。
   `backups` 目录本身是链接或解析到别处时整体不处理，单个链接条目跳过；删除前再次核对没有进行中的事务。
   自动清理只测量本轮真正会删除的条目，避免每次启动遍历几 GiB 的旧快照。
5. **界面显示原因。** 存储明细为每个条目显示 `reason`，类别名改为「切换前数据副本」。

## Alternatives considered

- **只删掉一次 `backup()` 调用。** 否决：存储页会继续把旧快照称为恢复所需，`pruneBackups` 仍在切换关键路径上，
  旧事务和半成品目录的处理也没有交代。
- **新版本首次启动时删除全部历史快照。** 否决：issue 明确要求通过用户的清理操作处理；用户可能把它当作唯一的人工副本。
- **把快照改为自动回收（`automatic`）。** 否决，理由同上；只有用户已经确认、但删除失败的条目才自动重试。
- **改成增量或硬链接备份。** 否决：仍在切换路径上做 I/O，且恢复流程本来就不读它；issue 也不要求新增备份产品。
- **新程序继续按 3 份上限自动删除。** 第 1 轮的实现。评审否决：超过 3 份的副本在用户没有确认的情况下被加入删除队列，
  违反「历史快照通过明确的用户清理操作处理」。
- **继续保护 `lastApplication.backup`。** 只在重试旧队列时排除它，存储页不再据此声称它是恢复依赖。

## Consequences

- 正面：切换不再随数据量变慢，也不会因复制失败而失败。同一台 Mac 上对 3.44 GiB / 67,745 个文件的数据，
  `activate()` 从 16.4 秒降到 4 毫秒；本机真实数据（约 130 MiB）从约 230 毫秒降到 4 毫秒。回退能力不变：
  程序包、启动确认、停止失败进程、事务日志与独立恢复入口都没有改动。
- 负面：失去「每次切换前自动留一份灾难恢复副本」。需要时由用户自行备份 `CLEO_HOME`。
- 兼容实测：用本机真实 0.15.1、0.14.3 程序包 `app.asar` 中的 `program-store.mjs` / `program-handoff.mjs`
  与新代码互相接手切换（旧控制器升级到新程序、新控制器回到 0.15.1、目标与上一版本都失败后回到 0.14.3 保底、
  双方在激活后或复制中途中断后由对方继续），7 个场景都保留了最新的会话、配置、记忆、skills 与 PERSONA。
- 真实程序端到端（第 3 轮，macOS，`sandbox-exec` 断网，隔离的 `--user-data-dir` / `CLEO_HOME`，数据 3.44 GiB / 67,745 个文件；
  原始记录 `/private/tmp/cleo-bench/xver/R3-switch.jsonl`）：已发布的 0.15.1 作为重启控制器升级到本分支打出的程序包，
  从控制器启动到目标程序确认健康 35.6 秒 / 44.0 秒（两次），其中复制快照到进入启动阶段 30.0 / 38.5 秒，各写入 1 份快照；
  本分支程序作为控制器回退到 0.15.1，4.6 秒 / 4.6 秒，进入启动阶段 0.3 秒，未写快照。
- 会话双向可读（原始记录 `R3-sessions.jsonl`）：经由各程序自己的界面桥接口（`create_model_connection`、`create_thread`、
  `stream_turn`，模型是本机回环上的假 OpenAI 接口）依次由 0.15.1、本分支程序、0.14.3 各写一条会话，每一步都读回此前所有
  会话的消息；之后 0.15.1、本分支程序，以及上述四次真实切换后的 0.15.1 都读到全部三条。
- 限制：保留的旧程序发起切换时仍会复制；Windows 上的切换耗时与文件锁行为未在本机验证；控制器模块互通测试运行的是
  已发布的控制器模块；端到端切换与会话读写运行的是完整程序，但不是经由应用内「检查更新 → 下载 → 重启并安装」触发的
  （该流程需要联网获取版本清单），切换由脚本写入事务并以 `--cleo-apply-parent` 启动控制器，与应用内的交接方式相同。

## References

- issue #166、#190、#104；`ui/electron/program-store.mjs`（`activate`、`pruneBackups`）、
  `ui/electron/storage-reclaim.mjs`（`storageInventory`、`reclaimStorage`）、`ui/src/components/Overlays.tsx::StorageSettings`。
- 测试：`ui/tests/program-store.test.mjs`、`ui/tests/program-backup-retention.test.mjs`、`ui/tests/program-handoff.test.mjs`、
  `ui/tests/storage-reclaim.test.mjs`。
- 文档：`docs/development/version-store.md`「数据与恢复」「版本保留与清理」。
