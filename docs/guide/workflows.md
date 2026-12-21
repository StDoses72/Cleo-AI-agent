# 工作流

[文档首页](../README.md) · [English](workflows.en.md)

工作流是一张由步骤组成的图，每一步交给你指定的 agent，由 Cleo 按图执行。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/readme/workflow-canvas-dark-zh.png">
  <img src="../assets/readme/workflow-canvas-light-zh.png" alt="工作流画布：带评审循环的四个步骤，以及其中一步的设置" width="100%">
</picture>

## 创建

| 方式 | 操作 |
| --- | --- |
| 在画布上画 | 打开侧栏的「工作流」，新建一个，添加步骤并连线。每一步可以自己写职责，也可以写一句话让 AI 起草 |
| 让 AI 起草 | 在开发对话里输入 `/create-workflow` 和你的描述，打开回复里的草稿，修改后保存 |
| 从对话提炼 | 在新建菜单选择同一项目的一至五段对话，写下想保留的做法 |
| 从蜂群保存 | 蜂群完成后，在卡片上点「保存为工作流」。每项任务成为一个只读步骤 |

常用的步骤可以单独保存，在其他工作流里复用。

## 结构

| 结构 | 行为 |
| --- | --- |
| 顺序 | 一步完成后，把最终回复交给下一步 |
| 并行与汇合 | 几步同时运行，全部完成后交给下游 |
| 评审循环 | 评审步骤判定「通过」或「需要修改」，需要修改时带着意见回到循环的第一步，直到达到设定的轮数 |
| 按清单逐项 | 上游交回一份清单，本步骤为每一项各开一段会话并行处理 |
| 人工审核 | 运行停在这里，等你通过、附意见或拒绝 |

每一步收到任务原文和直接上游的最终回复。循环里的步骤还会收到当前轮次；需要修改的步骤会收到评审意见和自己上一轮的产出。

评审结论和清单通过 `workflow_submit_verdict` 和 `workflow_submit_items` 工具交回，流程只依据这两个工具的结果推进。这两类步骤可以使用 Codex、Claude Code 和 ACP 客户端。

## 步骤设置

| 设置 | 说明 |
| --- | --- |
| 运行方式 | 客户端、模型、思考深度和速度。留空时跟随启动工作流的对话 |
| 只读或可改 | 只读步骤可以使用 Codex、Claude Code 和 Antigravity SDK |
| 权限 | 可改的步骤使用与对话相同的档位，默认「帮我审批」 |
| 独立 worktree | 在自己的 Git worktree 里工作。运行后保留，分支名显示在步骤概要里，由你合并 |
| 循环里的会话 | 默认每一轮接着同一段会话，也可以每轮新开一段，用于独立评审 |

## 运行

在工作流库里点「运行」，或在开发对话里输入：

```text
/workflow <id> <任务>
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/readme/workflow-run-dark-zh.png">
  <img src="../assets/readme/workflow-run-light-zh.png" alt="一次完成的工作流运行：对话里的运行卡片，旁边是流程图和结果" width="100%">
</picture>

- 运行占用启动它的对话，其他对话照常使用。
- 右侧「流程」页显示流程图、用时、会话数和 token。双击一步，查看它的输入、输出和工具调用。
- 审批和提问出现在启动工作流的对话里。
- 每次运行使用开始时的定义。修改后的工作流从下一次运行起生效。

## 重试与继续

- 只读步骤失败后自动重试，最多 3 次。可改的步骤由你决定是否重试。
- `/workflow retry` 继续这段对话最近一次运行，已完成的步骤和清单项保留。
- 循环用完轮数后可以继续，轮次接着往下数。
- 退出 Cleo 时还在运行的工作流会标为已暂停。重新打开后点「继续」，从停下的那一步开始。

## 分叉与对照

在完成的运行里选中一个只读步骤，点「分叉重跑」，修改它的职责。未受影响的结果会复用，下游步骤重新运行，两版并排显示。

运行前可以填写本地检查项，每行一段区分大小写的文本，以 `!` 开头表示不应出现。两版完成后，Cleo 对照结果并标出改善和退步。满意的版本可以「另存为新工作流」。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/swarm/replay-dark-zh.png">
  <img src="../assets/swarm/replay-light-zh.png" alt="分叉对照：原版和新版使用同一组检查项" width="100%">
</picture>

## 步骤经验

点「留下经验」，写一句这一步下次该注意的事。之后在同一项目、同一工作流里运行这一步时，agent 会收到它。在「工作流 → 步骤经验」里查看来源或删除。

## 存放位置

工作流保存在数据目录的 `data/workflows/<id>.json`，复用步骤保存在 `data/workflows/roles/`，所有项目共用。执行规则的设计见 [ADR 0021](../adr/0021-workflow-execution-semantics.md)。
