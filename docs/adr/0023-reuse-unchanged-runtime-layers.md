# 0023. 在线运行环境按层复用：复制未变的部分，只安装变化的包与 Cleo wheel

- **Status**: Accepted
- **Date**: 2026-11-30

## Context

`ui/electron/online-runtime.mjs::readRuntimePlan` 以整份 `runtime-plan.json` 的 SHA-256 作为运行环境的 key，
`installRuntime` 只检查 `<root>/<key>` 是否就绪；不就绪就下载 CPython 与 Node、`ensurepip`、按锁安装全部第三方依赖、
安装 Cleo wheel、`npm ci`、验证后端。计划里任何字段变化（哪怕只有版本号或 wheel）都会走完整流程。
#190 在 Windows 0.14.1 → 0.14.2 实测运行环境安装 8 分 31 秒，其中 Python 依赖落盘约 5 分 30 秒；
本机三套真实计划（0.14.4、0.15.0、0.15.1）的解释器分发包、Node 分发包与 npm 锁完全相同，依赖锁每次只变 1–3 个包。

ADR 0006 以「每个 key 是一套完整环境」为前提登记归属与退役；dependency snapshot（`cleo.desktop.dependencies`）
以 `<key>/python` 为 venv 的 home；旧程序按自己的 key 查找环境。

## Decision

1. **目录 key 不变，层只决定能复制什么。** `runtimeLayers(plan)` 给出三层身份：`python`（平台 + 解释器分发包哈希）、
   `packages`（再加依赖锁哈希）、`node`（平台 + Node 分发包哈希 + `package.json` + `package-lock.json`）。
   Cleo wheel 不是层，每个版本都安装自己的。新环境的 `ready.json` 写入 `layers` 与锁哈希，并在目录里保存
   `requirements.txt`，供以后的版本证明可复用的内容。
2. **复用来源必须有证据。** `reusableRuntimes` 只接受同一根目录下已就绪、不是链接的环境：本版本写的环境凭 `ready.json`
   的层与目录中的锁（哈希必须一致）；更早的环境凭某个程序的 `runtime-plan.json`——其摘要必须等于该环境的 key，
   其 `runtime/requirements.txt` 必须与计划中的哈希一致。这些程序来自启动登记（`installations.json`）和正在运行的程序。
   没有证据的环境不作为来源。
3. **组装方式。** 在 `.install-*` 临时目录中：
   - `packages` 相同：复制来源的 `python/`；
   - 只有 `python` 相同：按包名比较两份锁。`--universal` 锁中同一个包可以按环境标记出现多条，一个包名下的全部条目
     （固定版本、环境标记、允许的哈希）都相同才算未变；有变化的包先卸载，再用 `--require-hashes --no-deps` 安装目标锁中
     这个包名下的全部条目，由 pip 按当前解释器的标记选中一条，与全新安装的选择相同。遇到无法可靠解析的锁行（可编辑安装、
     未固定版本、没有哈希、额外选项）时不复用，直接完整安装；
   - 复用之后核对最终包集合：`pip install --dry-run --no-deps --require-hashes -r <完整目标锁>` 不能有任何「Would install」，
     `pip list` 中不能有锁、pip 和 Cleo wheel 之外的包，并运行 `pip check`；不一致即退回完整安装；
   - 都不同：照旧完整安装；
   - 然后一律用 `--force-reinstall --no-deps` 安装目标 Cleo wheel；`node` 相同时复制 `browser/`，否则照旧 `npm ci`。
   - 复用的任何一步失败都清掉副本改走完整安装。结果要通过同一个 `installer-check.py`，再原子改名为 `<root>/<key>`。
   macOS 用 APFS 克隆复制（`cp -c`），其他平台用 `fs.cp`（保留链接原样）。
4. **不共享目录。** 每套环境仍是完整、独立的目录，层只在安装时被复制。复制期间 `.install-*` 临时目录存在，
   ADR 0006 / #144 的清理门槛因此暂停在线环境回收，来源不会在复制中途被删；复制完成后新旧环境互不引用，
   归属登记、退役判定和 dependency snapshot 的 home 都不需要改变。
5. **计时与阶段。** `installRuntime` 把各阶段毫秒数写进 `timings`；更新准备（列出版本、校验、下载、解压、运行环境）
   记为 `lastPreparation`，切换事务记 `activatedAt` / `healthyAt`，`updateTimings` 汇总后写入日志。界面在下载完成后
   继续显示当前阶段。

## Alternatives considered

- **按层拆目录、多版本共享只读层（例如 `layers/python-<id>` + 每版本只放 Cleo）。** 否决：dependency snapshot
  以环境的 `python/` 为 venv home，venv 套 venv 会丢掉中间层的包；启动路径、ADR 0006 的归属与退役都要改成引用计数；
  Windows 上正在运行的后端会锁住共享层里的 DLL/pyd，旧版本的环境就无法回收。
- **硬链接复制。** 否决：在 Windows 上，正在运行的新版本加载的映像与旧环境是同一个文件，旧环境的删除会因占用而反复失败；
  任何原地写入都会同时改坏多套环境。
- **按包名只保留最后一条锁记录（第 1 轮实现）。** 评审否决：`--universal` 锁里同名包可以按平台标记出现多条（本机 0.14.4–0.15.1
  的锁中 `cryptography` 就有两条），只改其中一个平台的版本时会判为「未变」，目标环境保留旧包。
- **在复制出的环境上直接 `pip install -r` 新锁。** 否决：已安装且版本相同的包不会被重新核对哈希，锁中删掉的包也会留下，
  结果与全新安装不一致。
- **改变目录 key 的算法。** 否决：旧程序按整份计划的摘要找环境，#141 的归属登记也以它为键；层只用于复用即可。

## Consequences

- 正面（本机 macOS 实测，同一台机器、同一组真实程序包；批次 R2，原始记录 `/private/tmp/cleo-bench/r2.jsonl`，含最终核对步骤）：
  - 只换 Cleo wheel（依赖锁、解释器、Node 都相同）：main 完整重装 16.5 秒（缓存已热）→ 9.4 秒，其中 6.3 秒是后端校验；
  - 真实的 0.14.4 → 0.15.0（锁变 7/112 个包）：main 17.0 秒（缓存已热）→ 11.9 秒；
  - 冷缓存完整安装 0.15.1 / 0.14.4 分别为 52.4 / 39.1 秒，复用路径不依赖下载缓存。
  - R2-F 复用得到的环境与 R2-E 全新安装的 `pip list` 完全相同（112 个包，含两条标记的 `cryptography`），
    13,155 个文件除 23 个 console script 的 shebang（两边都指向各自已删除的临时目录，Cleo 不使用这些脚本）外逐文件一致。
  - 本机构建的本分支在线包（`build-release --online`）安装运行环境 41.2 秒：它选到的 3.12.16 解释器分发包与正式 0.15.1 的
    SHA-256 不同，按规则不复用 Python、完整安装依赖，只复用了 Node（原始记录 `/private/tmp/cleo-bench/xver/R3-branch-install.json`）。
  - 第 1 轮报告的「只换 wheel 8.9 秒」只有控制台输出、没有留存记录（留存的 CD.json 是改用 APFS 克隆前的 14.1 秒），以 R2 为准。
- 负面 / 限制：Windows 上复制约 2.7 万个文件的耗时、杀毒软件的影响、以及与 5 分 30 秒依赖落盘的对比都未实测；
  Node 分发包变化时仍完整 `npm ci`（只复用 npm 缓存）；后台预先准备（下载完成即解压并装运行环境）没有做。
- 后续：在 Windows 上按 #190 的验收记录首次下载、包已缓存、目标已就绪三种情况的前后数据。

## References

- issue #190、#141、#166；ADR 0006。
- `ui/electron/online-runtime.mjs`（`runtimeLayers`、`lockEntries`、`lockDelta`、`reusableRuntimes`、`installRuntime`）、
  `ui/electron/program-versions.mjs::preparationClock`、`ui/electron/selectable-updates.mjs::prepareSelectedRelease`、
  `ui/electron/program-store.mjs::updateTimings`、`ui/electron/release-downloads.mjs`、`ui/src/components/Overlays.tsx::installDescription`。
- 测试：`ui/tests/online-runtime.test.mjs`、`ui/tests/program-updates.test.mjs`、`ui/tests/program-store.test.mjs`、
  `ui/tests/update-settings.smoke.mjs`。
