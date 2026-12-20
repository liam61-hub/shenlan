# 接入 MemoryDock MCP

将 **深蓝 CLI** 与 **[MemoryDock](https://memorydock.shenlan61.com/?lang=zh)** 搭配使用，即可让 Shenlan、Claude Code 与 Codex CLI 共享同一本本地优先的 Markdown 记忆库（`一套记忆，服务所有 AI 智能体`）。

## 前置准备

1. 在本机安装并初始化 MemoryDock（`memorydock init && memorydock doctor`）。
2. 确认本地服务已就绪（`http://127.0.0.1:40889/health/liveness`）。

## 配置 `~/.shenlan/config.json`

在全局 `~/.shenlan/config.json` 的 `mcpServers` 数组中加入 `memorydock`：

```json
{
  "mcpServers": [
    {
      "name": "memorydock",
      "transport": "stdio",
      "command": "memorydock",
      "args": ["mcp"]
    }
  ]
}
```

Windows 下若部分终端无法直接启动 npm 的 `.cmd` 包装脚本，建议直接填写 `node.exe` 与全局 `memorydock/dist/cli.js` 的绝对路径：

```json
{
  "mcpServers": [
    {
      "name": "memorydock",
      "transport": "stdio",
      "command": "D:\\path\\to\\node.exe",
      "args": [
        "C:\\Users\\<用户名>\\AppData\\Roaming\\npm\\node_modules\\memorydock\\dist\\cli.js",
        "mcp"
      ]
    }
  ]
}
```

## 已注册的 MCP 工具

连接成功后，在深蓝中输入 `/mcp` 可看到自动注册的以下工具：

- `mcp__memorydock__search_memory` — 语义 + 关键词混合检索记忆
- `mcp__memorydock__list_memories` — 分页浏览已批准记忆
- `mcp__memorydock__propose_memory` — 提议一条待人工审核的记忆
- `mcp__memorydock__push_memory` — 在用户明确要求保存时直接写入
- `mcp__memorydock__update_memory` — 更新或安全追加已有记忆
