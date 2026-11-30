# 0024. 在线运行环境只凭引用与退役证据处理：有引用必保留，归属未知由用户确认后回收

- **Status**: Proposed
- **Date**: 2026-11-30

## Context

ADR 0006 给每套在线运行环境一个归属判定（`in-use` / `retired` / `unknown`）及 `owners`、`evidence`，并决定
「完整但既无 owner 也无证据的环境保持 `unknown / keep`」。它留下的后续工作是：界面只显示 `reason`，看不到归属和依据；
没有登记的旧环境（ADR 0006 之前安装）只能靠 #144 的版本规则，版本比当前新或无法识别的永远保留；`uninstall.ps1`
整体删除 `runtimes` 目录；多环境机器上的清理前后对比没有做。#141 要求对归属未知的环境提供扫描和明确的人工确认流程，
并且「不能通过扫描没找到或很久没访问推断无人使用」。

在本机（macOS，三套在线环境 0.14.4 / 0.15.0 / 0.15.1，约 4.2 GiB）做清理前后对比时还发现两个缺陷，都让 macOS 上的回收从未发生：

- `ProgramStore.pruneBuilds` 拒绝删除位于数据目录下的程序目录；macOS 的控制目录 `evolution` 就在数据目录里，
  于是所有退役程序都停在 `cleanupPending`，界面显示「已退役，等待重试删除（上次被占用）」，而它们仍存在的目录又被
  `liveResources` 当作 `program-directory` 引用者，使旧环境一直是 `in-use`。
- `storageInventory` 的健康门槛用 `lstat(...).isFile()` 检查当前环境的 `python/bin/python3`；在 macOS 和 Linux 上它是指向
  `python3.12` 的相对链接，门槛永远不成立，版本规则和登记规则都不会执行。

本 ADR 替代 ADR 0006：0006 的启动登记、证据类型与登记解释规则全部保留（见下文第 0 条），但它沿用的 #144「版本不高于
当前即回收，即使有登记引用」与「只留一份」不再保留。第 1 轮实现仍在用这条版本规则，评审用三版本组合（健康的 0.15.1、
单独登记的保底 0.14.3、未登记的旧自定义安装 0.14.4）复现：保底环境虽有 owner 仍被标为退役并删除，旧自定义安装只凭版本较旧
也被删除，违反 #141「baseline、保留构建……均受保护；离线启动及回退保持正常」「未知所有者不自动删除」。

## Decision

0. **保留 ADR 0006 的登记与证据。** 启动时登记 `installations.json`（含 history）；`owners` 的证据类型与
   `installation-upgraded` / `installation-removed` 的解释规则不变；缺失、损坏或指向别的 key 的登记不构成任何证据。
1. **有引用必保留，版本不是证据。** 任何 owner（当前程序、保底与其他保留构建、已安装启动入口、另一渠道、依赖快照、启动登记，
   以及登记中仍存在的安装磁盘上的 `runtime-plan.json` 所指的环境——原位升级后尚未首次启动的安装下次离线启动就需要它）
   存在时一律保留，不再按版本回收。没有 owner 的完整环境只有在登记证明所有使用它的安装都已升级或不存在时才标为退役回收；
   否则为 `unknown`，保留到用户确认（第 3 条）。没有 `ready.json` 的未完成环境照旧回收。
2. **删除前再核验。** 每个在线环境在删除前用同样的参数重新生成清单（不测大小），条目必须仍为回收且不是在用；另一渠道
   `state.json` 中有切换事务时暂停在线环境回收；进程占用、本渠道事务、安装中、下载中的检查照旧。
3. **存储页显示归属与依据。** 在线运行环境的条目显示状态（在用 / 已退役 / 归属未知）；在用时列出 `owners` 的程序，
   已退役时列出 `evidence`。按版本规则退役的条目新增 `superseded-version` 证据（哪个版本已成功启动并取代它）。
   其他条目显示 `reason`。
4. **归属未知：由用户确认，系统不替用户推断。** 在 ADR 0006 / #144 的同一组门槛下（界面与后端已健康、当前环境完整且 key
   与版本匹配、无事务、无安装、无下载、同一根目录），既无 owner 又无退役证据的完整环境标为 `confirmable`，条目旁提供「回收」。
   用户确认单独记在 `state.storageConfirmed`；`storageCleanupPending` 只是删除日志（自动清理也会写），从不当作确认。
   第 2 轮实现把整个 `storageCleanupPending` 视为确认，评审复现：首次扫描按登记证据排入自动删除，删除前登记文件消失，
   复扫本应得到「归属未知」，却因日志被当作确认而照删。
   用户确认后经 `cleo:storage:reclaim-entry` 调用 `reclaimStorage(options, { confirmed: [id] })`：重新生成清单，只有仍然是
   `unknown` 且 `confirmable` 的条目才改为回收，删除前照常复核路径、链接、用户数据重叠、进程占用、事务和安装状态。
   在用或已退役的条目不受 `confirmed` 影响；任何自动清理和「清理」按钮都不会删除归属未知的环境。确认后删除失败的条目留在
   `storageCleanupPending`，下次自动清理时作为已确认条目重试。
5. **没有登记的旧环境。** 不补造登记，也不从「扫描没找到」或版本推断退役，一律走第 4 条的确认流程。
6. **修复 macOS 上的两个门槛。** `pruneBuilds` 只拒绝包含数据目录、或与在用数据项（`config`、`data`、`memory`、`skills`、
   `PERSONA.md`、`AGENTS.md`、`models`、`setup`、`workspace(s)`、`runtimes`）重叠的目录；健康门槛跟随链接，
   但解析结果必须仍在当前环境目录内且是文件。
7. **`uninstall.ps1` 只删能证明属于被卸载程序的内容。** 不带 `-PurgeData` 时，只有启动登记可读时才删除在线环境：
   删除集合 = 安装目录与 `evolution\builds` 中各程序 `runtime-plan.json` 的 SHA-256 所指的环境 + 启动登记记在这些位置下的环境
   （含 history），减去另一个仍存在的安装登记使用的环境与它磁盘上 plan 所指的环境、另一渠道（Cleo Alpha）保留程序的 plan
   所指的环境；在线根目录里有 `.install-*`（安装器正在工作）时一个在线环境也不删，也不删共享根目录；再加上这些程序的依赖快照命名空间（resources 路径 SHA-256 的前 24 位）。只结束运行在被删除目录中的
   进程。归属未知的环境与其进程保留；登记缺失或损坏时一个在线环境也不删（没有登记就无法排除同一 plan 的其他安装）；其余内容都删掉后，才连同缓存删除整个 `runtimes`。
   `-PurgeData` 不变（仍删除全部 Cleo 数据目录）。（第 1 轮实现在登记缺失或损坏时仍删除整个 `runtimes`，评审指出后改为此方案。）
8. **大小是估算，释放量另测。** 清单与清理结果中的字节数是扫描到的文件大小之和；结果中 `estimatedBytes`（旧字段
   `freedBytes` 同值，供 v0.15.1 及更早读取）只计本轮实际删除的条目，已不存在的条目计 0；`diskFreedBytes` 是删除前后
   数据目录所在卷可用空间的实测差，读不到时为 `null`。界面写作「已删除约 X（按文件大小估算）」，有实测值时另报。
9. **#190 的分层复用不改变回收。** ADR 0023 的复用是安装时从已就绪环境复制，不共享目录；复制期间 `.install-*` 目录让
   在线环境回收暂停，复制后新旧环境互不引用，因此本 ADR 不需要层的引用计数。

## Alternatives considered

- **按年龄或最后访问时间回收未知环境。** 否决：#141 明确禁止；离线备用安装会被误删。
- **保留 #144 的版本规则（第 1 轮实现）。** 评审否决，理由见 Context。代价是保底与其他保留程序的环境会一直占用空间，
  直到这些程序本身被清理。
- **把「回收」放进全局「清理」按钮。** 否决：全局清理只删可证明的内容；未知环境需要用户逐个看到原因和路径后确认。
- **把仍存在、但已在 `cleanupPending` 中的程序目录不再视为引用者。** 否决：Windows 上删除失败往往正是因为该程序还在运行；
  修好 macOS 的删除之后，目录被删掉，登记自然给出 `installation-removed` 证据。
- **卸载脚本只删除本安装登记的环境。** 否决：旧安装没有登记，会留下无主环境；保留「另一个仍存在的安装在用」的最小集合更安全。
- **把 ADR 0006 标为 Superseded。** 否决：0006 的登记与证据规则全部保留，本 ADR 只补充第 4 条之外的人工确认路径。

## Consequences

- 本机 APFS 克隆副本上模拟 0.15.1 健康启动（原始输出 `/private/tmp/cleo-bench/inv/R2-sandbox-*.txt`）：main 代码清理前后
  都是 3 套环境 4.22 GiB + 4 个程序目录 1.01 GiB，什么也没删；本分支先删掉两个已退役程序目录，0.14.4 与 0.15.0 的环境随之
  得到 `installation-removed` 证据而回收，剩 1 套 1.41 GiB + 2 个程序目录 0.50 GiB。按文件大小估算删除 2.88 GB，实测磁盘
  可用空间只增加 15.6 MB——克隆与真实目录共享数据块，这正是两个数字必须分开报告的原因。
- 清理后在 `sandbox-exec` 禁止对外网络的条件下，以隔离的 `--user-data-dir` 与 `CLEO_HOME` 实际启动了三个受保护版本：
  当前 0.15.1（沙盒内保留的环境）、按恢复流程选中的保底 0.14.3、`/Applications/Cleo.app` 0.14.3（二者用系统级环境），
  三个主窗口都加载出工作区（原始输出 `/private/tmp/cleo-bench/gui/R2-launch.txt`）。
- 负面：保底与其他保留程序的环境不再随更新自动回收，磁盘占用高于 #144 的「只留一份」。
- 限制：没有在 Windows 上验证；`uninstall.ps1` 的改动只有 Windows 专用测试，本机无法运行；跨渠道并发只用单元测试覆盖
  另一渠道切换中与清单后新登记两种情况，外部安装器在最后一次检查与删除之间开始安装的窗口仍然存在。
- 后续：在 Windows 多环境机器上重复清理前后对比、文件锁与重启重试，并逐个启动受保护的安装与回退版本。

## References

- issue #141、#190；ADR 0006、0023；PR #144、#157。
- `ui/electron/storage-reclaim.mjs`（`storageInventory`、`reclaimStorage`）、`ui/electron/program-store.mjs::pruneBuilds`、
  `ui/electron/main.mjs`（`cleo:storage:reclaim-entry`）、`ui/src/components/Overlays.tsx::StorageEntryBasis`、`scripts/uninstall.ps1`。
- 测试：`ui/tests/storage-reclaim.test.mjs`、`ui/tests/program-retention.test.mjs`、`ui/tests/storage-settings.smoke.mjs`、
  `tests/scripts/test_uninstall.py`。
