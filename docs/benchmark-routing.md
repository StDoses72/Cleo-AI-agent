# 蜂群如何选择模型

[文档中心](README.md) · [蜂群协作](swarm.md)

在开发对话里用 `/swarm` 发起[蜂群](swarm.md)。想让团队自己分工，只写目标。想固定运行环境，把 harness 和模型写进指令。要给不同任务指定不同的模型，把分工写成任务图逐项指定。

## 让规划者选择

例如，输入 `/swarm 并行检查本次改动的兼容性、测试缺口和文档一致性，给出证据`。规划者会看到可选的 harness 和模型，还能参考你的偏好与本地 Artificial Analysis（AA）评测。它可以让不同任务使用不同模型，也可以沿用当前对话的运行环境。

打开「设置 → 蜂群协作」调整参考信息。

1. 点「刷新模型目录」，查看各连接和账号报告的可用模型。在「参考模型」里选择希望规划者参考的组合。
2. 在「优先考虑」里选择质量、成本或速度。要区分同一模型的推理档位，展开「模型档位与评测校准」，按组合设置经济、均衡或强能力，保存设置。
3. 如需 AA 数据，在 Artificial Analysis 区域保存连接信息，再点「更新数据」。后端也能读取环境变量 `ARTIFICIAL_ANALYSIS_API_KEY`，环境变量优先。无需把密钥写入任务。

「允许自动启动蜂群」控制智能体能否自行发起协作。单个对话可以在右侧「概况 → 运行参数」里单独调整。关闭后仍可使用 `/swarm` 手动启动。

## 指定团队使用的模型

目标模式也可以直接写出选择。将示例中的 `codex` 和 `gpt-5.5` 换成本机配置的 provider 名和模型 ID。

```text
/swarm {"goal":"检查这次改动的兼容性并运行相关测试","provider":"codex","model":"gpt-5.5"}
```

这次选择适用于初始规划、各级子蜂群和最终验证。Cleo 跳过 AA 选型，指定的组合不可用时会报告失败。只想指定其中一项任务时，请[自己写任务图](swarm.md#需要自己分工时)。任务类型、模型选择和[工作区权限](routing-permissions.md)分别处理。

## 如何读评测

`swarm_runtime_options` 读取当前配置、会话运行环境、仍有效的本地模型目录和 AA 快照。目录检查按工作区、连接配置和账号运行环境区分。模型选择由智能体完成，读取参考数据不会联网、启动评估模型或试跑候选。仅出现在 AA 榜单里的模型不会成为可选连接。仅在配置里声明的模型仍可能不受当前账号支持。

| 匹配 | 含义 |
| --- | --- |
| `exact` | 已确认模型版本，绑定的评测记录唯一、带评测版本，且推理档位一致。整套智能体评测还要求 harness 类型和版本一致。 |
| `family` | 找到同系列的模型记录，可了解大致表现，具体版本可能不同。 |
| `unmatched` | 暂无对应记录。模型仍可作为候选。 |

需要精确匹配时，在「模型档位与评测校准」中填写实际模型版本，选择同一推理档位的记录，确认后保存。比较分数时保持评测类型和版本一致。模型编码分和整套智能体的编码分评估的对象不同。API 单价只供估算，实际用量见[用量统计](USAGE.md)。

缓存过期会保留获取时间和 `stale` 标记。没有缓存或数据损坏时，规划者仍能使用本地候选。此时可以手动更新 AA 数据或导入离线快照。

## 从源码检查

在项目的 Python 环境中执行。将 `PARENT_SESSION_ID` 换成实际会话 ID。

```sh
python -m cleo.routing --parent PARENT_SESSION_ID reference
python -m cleo.routing benchmark-status
```

需要主动查询连接、更新 AA 数据或导入符合 `BenchmarkSnapshot` 格式的本地文件时，分别使用以下命令。导入会保留原始获取时间。

```sh
python -m cleo.routing --parent PARENT_SESSION_ID candidates --refresh
python -m cleo.routing benchmark-refresh
python -m cleo.routing benchmark-import path/to/snapshot.json
```

旧版配置仍可读取。原有的路由总开关、独立评估器、保守回退和反馈权重不参与蜂群选型。旧工具的调用方可以改用 `swarm_runtime_options` 查看选择依据，再用 `swarm_start` 提交任务图。
