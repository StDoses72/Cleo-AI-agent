# 蜂群的模型选择

[文档首页](../README.md) · [English](swarm-models.en.md) · [蜂群协作](swarm.md)

规划者根据可用的客户端、你的偏好和本地评测数据，为每项任务选择模型。在「设置 → 蜂群协作」中调整这些参考信息。

## 设置参考模型

1. 点「刷新模型目录」，读取各客户端账号的可用模型。
2. 在「参考模型」里选择希望规划者考虑的组合。
3. 在「优先考虑」里选择质量、成本或速度。
4. 需要区分同一模型的推理档位时，展开「模型档位与评测校准」，设为经济、均衡或强能力。

你在 `/swarm` 指令里[指定的客户端和模型](swarm.md#指定客户端和模型)优先于这些设置。

## 接入 Artificial Analysis 数据

在同一页的 Artificial Analysis 区域保存 API 密钥，点「更新数据」。也可以设置环境变量 `ARTIFICIAL_ANALYSIS_API_KEY`，它优先于已保存的密钥。数据缓存在本机，规划时直接读取缓存。

| 匹配 | 含义 |
| --- | --- |
| `exact` | 模型版本、推理档位和评测版本都已对应 |
| `family` | 同系列模型的评测，用于了解大致水平 |
| `unmatched` | 没有评测记录，模型照常参与选择 |

要得到精确匹配，在「模型档位与评测校准」里填写实际模型版本，选择相同推理档位的评测记录并确认。

## 命令行工具

在源码环境中查看规划者看到的参考信息：

```sh
python -m cleo.routing --parent PARENT_SESSION_ID reference
python -m cleo.routing benchmark-status
```

刷新候选模型、更新评测数据、导入离线快照：

```sh
python -m cleo.routing --parent PARENT_SESSION_ID candidates --refresh
python -m cleo.routing benchmark-refresh
python -m cleo.routing benchmark-import path/to/snapshot.json
```
