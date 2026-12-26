# Core Features

## Agent Execution Loop

Shenlan reads and searches projects, edits files, runs shell commands, and completes multi-step tasks directly in your terminal. The core engine (`@shenlan/core`) is decoupled from the Ink TUI (`@shenlan/cli`), keeping sessions responsive and deterministic.

## Memory & Skills

- **Auto Memory**: Captures durable facts and conventions for reuse across sessions.
- **Pitfall Guards**: Warns or blocks before repeating known mistakes.
- **Skills**: Loads structured `SKILL.md` workflows on demand.
- **MCP Integration**: Connects external tools and shared local notebooks such as [MemoryDock](/guide/mcp-memorydock), with environment-variable secret references (`env:VAR_NAME`).

## Long Tasks & Context Control

Plan Mode enforces read-only analysis before implementation; Goal Mode expands step budgets for autonomous multi-step runs. Context compaction, externalized tool outputs, and background exploration agents keep long sessions focused and cost-efficient.

You can submit follow-up messages while an interactive turn runs. Shenlan sends them in order after each turn is saved. Use `/queue` to list them, `/queue resume` after a failure or interruption, and `/queue clear` to discard unsent messages.

## Task Notifications & Editor Integration

- **Task Notifications**: Emits native terminal notifications (OSC 9 / OSC 777 / BEL) and optional HTTPS / localhost webhook alerts when interactive turns wait for approval, exceed `notifications.minDurationSeconds`, or when headless `shenlan run` finishes. Configure via `notifications.*` in `/config` or suppress with `SHENLAN_NO_NOTIFICATIONS=1`.
- **ACP v1 Server (`shenlan acp`)**: Serves isolated workspace sessions over stdio JSON-RPC for editor integrations such as Orca, reusing the shared agent loop, permission prompts, and cancellation lifecycle.

## Usage & Model Routing

Auto routing selects models based on task complexity and capabilities; `quality-first` prefers higher-capability models; manual mode locks a specific model. `/cost` displays token usage and successful API calls reported by your provider. Users bring their own model API accounts — Shenlan does not host or resell model keys.
