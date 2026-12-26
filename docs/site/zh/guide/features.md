# 核心能力

## Agent 工作闭环

深蓝可以读取和搜索项目、编辑文件、执行命令、调用联网工具，并在一次会话中持续完成多步骤任务。Core 与终端 UI 解耦，日常使用由 Ink TUI 提供流式反馈。

## 记忆与技能

- **Auto Memory**：保存值得跨会话复用的项目与偏好信息。
- **坑记忆（Pitfall）**：在危险或易错动作发生前主动提醒或拦截。
- **Skill**：将稳定工作流封装为按需加载的 `SKILL.md` 说明与资源。
- **MCP 接入**：通过标准 MCP 协议连接 [MemoryDock](/zh/guide/mcp-memorydock) 等外部工具与本地知识库，密钥支持 `env:变量名` 引用。

## 长任务与上下文控制

Plan Mode 用于只读分析和实施规划；`/goal` 目标模式为长任务提供独立步骤上限。上下文压缩、工具结果外置与后台探索 Agent 共同控制长会话成本与噪声。

在交互回合运行期间仍可继续输入后续消息；深蓝会在当前回合保存后按序发送。可通过 `/queue` 查看队列，中断后通过 `/queue resume` 恢复，或 `/queue clear` 清空未发送消息。

## 任务通知与编辑器接入

- **轻量任务通知**：在交互式回合等待权限确认、完成/失败耗时超过 `notifications.minDurationSeconds`，或 `shenlan run` 无界面任务结束时，发送终端原生通知（OSC 9 / OSC 777 / BEL）及可选 HTTPS / 本机 localhost Webhook。可通过 `/config` 的 `notifications.*` 配置，或设置 `SHENLAN_NO_NOTIFICATIONS=1` 禁用。
- **ACP v1 服务（`shenlan acp`）**：通过 stdio JSON-RPC 提供按工作目录隔离的会话服务，方便接入 Orca 等编辑器客户端，并复用核心 Agent 循环、权限确认与取消回收逻辑。

## 用量与模型路由

自动路由依据任务类型与模型能力选择模型；`quality-first` 优先能力更强的模型；手动模式固定模型。`/cost` 展示 API 返回的 token 用量和成功调用数，不估算费用。
