# 0024. 归属未知的在线运行环境由用户确认后回收；存储页显示每套环境的归属与依据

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

## Decision

1. **存储页显示归属与依据。** 在线运行环境的条目显示状态（在用 / 已退役 / 归属未知）；在用时列出 `owners` 的程序，
   已退役时列出 `evidence`。按版本规则退役的条目新增 `superseded-version` 证据（哪个版本已成功启动并取代它）。
   其他条目显示 `reason`。
2. **归属未知：由用户确认，系统不替用户推断。** 在 ADR 0006 / #144 的同一组门槛下（界面与后端已健康、当前环境完整且 key
   与版本匹配、无事务、无安装、无下载、同一根目录），既无 owner 又无退役证据的完整环境标为 `confirmable`，条目旁提供「回收」。
   用户确认后经 `cleo:storage:reclaim-entry` 调用 `reclaimStorage(options, { confirmed: [id] })`：重新生成清单，只有仍然是
   `unknown` 且 `confirmable` 的条目才改为回收，删除前照常复核路径、链接、用户数据重叠、进程占用、事务和安装状态。
   在用或已退役的条目不受 `confirmed` 影响；任何自动清理和「清理」按钮都不会删除归属未知的环境。确认后删除失败的条目留在
   `storageCleanupPending`，下次自动清理时作为已确认条目重试。
3. **没有登记的旧环境。** 不补造登记，也不从「扫描没找到」推断退役：版本不高于当前的继续由 #144 的规则回收，
   其余走第 2 条的确认流程。
4. **修复 macOS 上的两个门槛。** `pruneBuilds` 只拒绝包含数据目录、或与在用数据项（`config`、`data`、`memory`、`skills`、
   `PERSONA.md`、`AGENTS.md`、`models`、`setup`、`workspace(s)`、`runtimes`）重叠的目录；健康门槛跟随链接，
   但解析结果必须仍在当前环境目录内且是文件。
5. **`uninstall.ps1`。** 不带 `-PurgeData` 时读取 `runtimes\online\installations.json`：登记的安装路径仍然存在、且不在本次删除的
   安装目录或 `evolution\builds` 之内时，保留它当前使用的环境和它的依赖快照命名空间（resources 路径 SHA-256 的前 24 位），
   也不结束运行在这些环境里的进程；其余照旧删除。登记缺失、损坏或没有可保留项时，行为与以前完全相同。`-PurgeData` 不变。
6. **#190 的分层复用不改变回收。** ADR 0023 的复用是安装时从已就绪环境复制，不共享目录；复制期间 `.install-*` 目录让
   在线环境回收暂停，复制后新旧环境互不引用，因此本 ADR 不需要层的引用计数。

## Alternatives considered

- **按年龄或最后访问时间回收未知环境。** 否决：#141 明确禁止；离线备用安装会被误删。
- **把「回收」放进全局「清理」按钮。** 否决：全局清理只删可证明的内容；未知环境需要用户逐个看到原因和路径后确认。
- **把仍存在、但已在 `cleanupPending` 中的程序目录不再视为引用者。** 否决：Windows 上删除失败往往正是因为该程序还在运行；
  修好 macOS 的删除之后，目录被删掉，登记自然给出 `installation-removed` 证据。
- **卸载脚本只删除本安装登记的环境。** 否决：旧安装没有登记，会留下无主环境；保留「另一个仍存在的安装在用」的最小集合更安全。
- **把 ADR 0006 标为 Superseded。** 否决：0006 的登记与证据规则全部保留，本 ADR 只补充第 4 条之外的人工确认路径。

## Consequences

- 正面：本机 APFS 克隆副本上模拟 0.15.1 健康启动，main 代码清理前后都是 3 套环境 4.22 GiB + 4 个程序目录 1.01 GiB，
  什么也没删；本分支删掉两个已退役程序目录，再按版本证据回收 0.14.4 与 0.15.0，剩 1 套 1.41 GiB + 2 个程序目录 0.50 GiB。
  受保护的当前 0.15.1、保底 0.14.3 和 `/Applications/Cleo.app`（0.14.3，系统级运行环境）都能解析到就绪环境并通过后端校验。
- 负面 / 限制：没有在 Windows 上验证；`uninstall.ps1` 的改动只有 Windows 专用测试，本机无法运行；受保护版本只做了运行环境与
  后端校验，没有启动完整的 Electron 窗口。
- 后续：在 Windows 多环境机器上重复清理前后对比，并逐个启动受保护的安装与回退版本。

## References

- issue #141、#190；ADR 0006、0023；PR #144、#157。
- `ui/electron/storage-reclaim.mjs`（`storageInventory`、`reclaimStorage`）、`ui/electron/program-store.mjs::pruneBuilds`、
  `ui/electron/main.mjs`（`cleo:storage:reclaim-entry`）、`ui/src/components/Overlays.tsx::StorageEntryBasis`、`scripts/uninstall.ps1`。
- 测试：`ui/tests/storage-reclaim.test.mjs`、`ui/tests/program-retention.test.mjs`、`ui/tests/storage-settings.smoke.mjs`、
  `tests/scripts/test_uninstall.py`。
