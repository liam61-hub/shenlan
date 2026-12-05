# 核心能力

## Agent 工作闭环

深蓝可以读取和搜索项目、编辑文件、执行命令、调用联网工具，并在一次会话中持续完成多步骤任务。Core 与终端 UI 解耦，日常使用由 Ink 全屏 TUI 提供流式反馈。

## 记忆与技能

- Auto Memory 保存值得跨会话复用的信息。
- 坑记忆在危险或易错动作发生前主动提醒。
- Skill 将稳定流程封装为按需加载的操作说明和资源。
- MCP 接入外部工具与数据源，密钥可通过环境变量引用。

## 长任务与上下文

Plan Mode 用于只读分析和实施规划；目标模式为长任务提供更高步骤上限。上下文压缩、工具结果外置和后台探索 Agent 帮助控制长会话成本与噪声。

You can submit follow-up messages while an interactive turn runs. Shenlan sends them in order after each turn is saved. Use `/queue` to list them, `/queue resume` after a failure or interruption, and `/queue clear` to discard unsent messages.

## 用量与模型路由

自动路由依据任务类型与模型能力选择模型；`quality-first` 选择能力档位更高的模型，手动模式固定模型。`/cost` 显示 API 返回的会话 token 用量和成功调用数，不估算费用。用户使用自己的模型 API 账户，深蓝不托管模型密钥或代收模型费用。
