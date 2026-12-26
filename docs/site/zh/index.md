---
layout: home
title: 深蓝 Shenlan CLI — 本地优先的终端 AI 编程助手
titleTemplate: false
description: 在终端中使用 AI 编程助手，连接自选模型服务，将会话和本地记忆保存在自己的设备上。

hero:
  name: 深蓝 Shenlan
  text: 终端里的 AI 智能体
  tagline: 模型自带，数据不出设备，能力随使用持续复利
  actions:
    - theme: brand
      text: 快速开始
      link: /zh/guide/getting-started
    - theme: alt
      text: 核心能力
      link: /zh/guide/features
    - theme: alt
      text: 接入 MemoryDock
      link: /zh/guide/mcp-memorydock

features:
  - title: 本地优先
    details: 会话、记忆、配置与工作产物保存在用户设备，不依赖深蓝托管服务。
  - title: 模型自带
    details: 用户使用自己的 API Key，可接入 DeepSeek、Qwen、OpenAI、Claude 与 Gemini。
  - title: 智能复利
    details: Auto Memory、坑记忆、Skill 与 MemoryDock MCP 把经验沉淀为持续能力。
  - title: 安全可控
    details: 权限确认、Plan 模式、动作安全网和可恢复编辑共同约束 Agent 行为。
---

## 当前发布状态

公开预览版通过源码分发。请按 [快速开始](/zh/guide/getting-started) 指南构建并链接 `@shenlan/cli`，目前暂未发布到公共 npm registry。

## 跨智能体共享记忆

将深蓝 CLI 与 [MemoryDock](https://memorydock.shenlan61.com/?lang=zh) 通过 MCP 连接，即可与 Claude Code、Codex CLI 共享同一份本地记忆库。详见 [接入 MemoryDock MCP](/zh/guide/mcp-memorydock)。
