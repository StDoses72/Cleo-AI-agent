# 程序版本库

[文档首页](../README.md) · [更新与恢复](../guide/updates.md) · [构建与发布](releasing.md)

这里说明版本切换、在线运行环境和清理的磁盘格式与规则。用户操作见[更新与恢复](../guide/updates.md)。

## 控制目录

控制目录是 Electron `userData/evolution`。所有保留的程序都读写它，目录名是磁盘格式的一部分（[ADR 0009](../adr/0009-remove-local-evolution.md)）。

| 条目 | 内容 |
| --- | --- |
| `builds` | 当前程序、切换期间的上一版、已下载的版本、旧版保存的本地构建 |
| `downloads` | 已校验的安装包缓存 |
| `handoffs` | 重启控制器的就绪握手 |
| `state.json` | 程序选择、构建登记、切换事务、清理队列、启动器刷新记录 |
| `releases.json` | 最近一次读取的版本列表 |
| `backups` | v0.15.1 及更早的程序在切换前复制的数据 |

`source`、`source-history-*`、`tools`、`validation.json` 等条目来自旧版的本地进化功能，当前程序原样保留。

## 切换事务

1. `DesktopUpdater.install()` 把已校验的下载交给 `ProgramUpdates` 和 `ProgramVersions`。运行中的任务先结束或停止。
2. 当前程序创建独立的重启窗口，收到窗口已显示的握手后退出。控制器持有单实例锁。
3. 控制器启动目标程序，最多等待 90 秒，直到主界面与后端都确认就绪。启动开销因此与历史规模无关（[ADR 0010](../adr/0010-startup-cost-independent-of-history.md)）。
4. 确认失败时，先停止目标程序，再启动更新前的程序。两者都失败时，进度窗口转为恢复入口。

各阶段耗时记在 `state.json` 的 `lastPreparation`，事务记录 `activatedAt` 和 `healthyAt`。新版启动后以 `Update timings` 写入日志。

主界面、控制器和恢复界面由 `ui/electron/program-launch.mjs` 启动，保持窗口可见；后台 Python 和安装工具静默启动。

macOS 正式包通过 `stable_mac_entry` 标记支持固定安装入口。控制器从保留的旧版本启动，等待旧窗口退出后，验证已登记的同渠道应用和待切换副本，以 `RENAME_SWAP` 交换两个 `Contents` 目录。外层应用目录和书签保持原样。`installedLauncher` 记录实际安装路径、版本和构建 ID。只有与当前选择一致的安装才能直接启动。启动检查失败时先停止进程并恢复原目录内容，再按原事务回退。旧控制器首次交接到支持此功能的版本时，新程序确认健康后为下一次冷启动准备安装入口。

Windows 正式版健康启动后，`launcher-refresh.mjs` 更新 `%LOCALAPPDATA%\Programs\Cleo` 中的启动器。「Cleo 恢复」使用固定安装路径和 `--cleo-recovery` 参数。文件被占用时，`launcherRefresh` 记录下次重试所需的信息。

手动运行新版安装包后，首次启动通过同一流程切换到新程序。当前使用旧版保存的本地构建、或仍有未完成的本地修改时，沿用现有程序。

## 数据与恢复

所有程序使用同一 `CLEO_HOME` 和 `userData`。切换和回退只改变程序选择（[ADR 0022](../adr/0022-switch-versions-without-copying-user-data.md)）。存储格式的改动需要保留字段名、类型、语义、ID 和未知字段。

需要为 v2 索引格式的旧程序准备数据时，在新版环境中调用 `SessionStore.export_legacy_compact(session_id)`，测试见 `tests/sessions/test_compact_downgrade.py`。

## 在线运行环境

运行环境保存在 `runtimes/online`，目录名是 `runtime-plan.json` 的摘要，每套都是完整、独立的目录。

准备新环境时按层复用（[ADR 0023](../adr/0023-reuse-unchanged-runtime-layers.md)）：

- 解释器和依赖锁都相同：复制 Python 与第三方依赖，只安装新的 Cleo wheel。
- 依赖锁不同：按包名比较，条目完全相同的包复用，其余按目标锁重装，最后用 pip 核对完整集合。
- Node 与 npm 锁都相同：复制浏览器组件。

复用失败时执行完整安装。两种方式通过同一套后端校验。

启动时按程序位置和版本选择环境。更新后的环境未通过检查时，使用程序的基础环境。设置里的修复调用 `DependencyUpdater.check()`，实现见 [dependencies.mjs](../../ui/electron/dependencies.mjs)。

| 记录 | 内容 |
| --- | --- |
| `installations.json` | 使用过每套环境的程序位置 |
| `ready.json` | 创建环境时使用的控制目录 |
| `pending/` | 安装器即将发布的程序位置与 key，24 小时内视为在用 |
| `.cleanup.lock` | 删除环境时持有，安装器会等待它 |

## 版本保留与清理

更新成功后，一个安装只保留当前版本及其运行环境。切换期间暂时保留上一版，新版确认启动后回收。

**自动回收**：失去引用的程序和运行环境、已安装版本的安装包、依赖下载缓存、未登记的 UUID 构建残留。清理前复核切换状态、安装锁、目录权限和进程占用，被占用的目录在下次启动时重试。

**保留**：其他安装、其他渠道、依赖快照和待发布安装引用的环境，以及待安装的更新。登记中仍存在的程序，其磁盘上的 plan 指向的环境也算在用。经由链接到达的目录不参与扫描。

**由用户确认**：归属未知的运行环境（[ADR 0024](../adr/0024-reclaim-unknown-runtimes-on-confirmation.md)）和「切换前数据副本」，在「设置 → 存储与维护」逐项确认。`storageConfirmed` 只对用户看到的那个目录实例有效，`storageCleanupPending` 是删除日志。

macOS 上，`/Library/Application Support/Cleo/runtimes/online` 里退役的环境和缓存合并为一次管理员授权。`storageAdminAttempts` 记录已提示的实例，同一实例只提示一次。

脚本 `scripts/uninstall.ps1` 默认保留在线运行环境，`-PurgeData` 会一并删除。

存储页按每套环境内的文件累计大小。APFS 克隆文件共用磁盘块，因此清理结果分别报告扫描大小和可用空间的实际增加量。

## 程序包格式

清单中的 `evolution_protocol` 为 `2` 时表示完整程序包，`3` 表示联网程序包（`schema_version: 2`），后者在切换前先准备运行环境。两种都保留当前数据。v0.12.2 及更早的包在 `app.asar` 旁附带 `evolution-source.tar.gz`，同样可以识别和切换。

## 测试

```sh
npm --prefix ui run test:versions
npm --prefix ui run smoke:macos-entry
npm --prefix ui run smoke:program-updates
```
