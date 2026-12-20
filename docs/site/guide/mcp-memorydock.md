# Connect MemoryDock MCP

Pair **Shenlan CLI** with **[MemoryDock](https://memorydock.shenlan61.com)** so Shenlan, Claude Code, and Codex CLI share one local-first Markdown notebook on your machine (`One Memory. Every Agent.`).

## Prerequisites

1. Install and initialize MemoryDock locally (`memorydock init && memorydock doctor`).
2. Confirm the local MemoryDock server responds on loopback (`http://127.0.0.1:40889/health/liveness`).

## Configure `~/.shenlan/config.json`

Add `memorydock` to the `mcpServers` array in `~/.shenlan/config.json`:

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

On Windows, if a client cannot invoke npm `.cmd` shims directly, use the absolute path to `node.exe` and the installed `memorydock/dist/cli.js`:

```json
{
  "mcpServers": [
    {
      "name": "memorydock",
      "transport": "stdio",
      "command": "D:\\path\\to\\node.exe",
      "args": [
        "C:\\Users\\<you>\\AppData\\Roaming\\npm\\node_modules\\memorydock\\dist\\cli.js",
        "mcp"
      ]
    }
  ]
}
```

## Available Tools in Shenlan

Once connected, Shenlan automatically registers MemoryDock tools under `/mcp`:

- `mcp__memorydock__search_memory` — hybrid semantic + keyword search
- `mcp__memorydock__list_memories` — browse approved memories
- `mcp__memorydock__propose_memory` — propose a new note for human approval
- `mcp__memorydock__push_memory` — save directly when explicitly requested
- `mcp__memorydock__update_memory` — update or append to an existing memory
