# PTY E2E 回归套件

真实 PTY + 本地 mock LLM 的端到端回归（不依赖外部网络，不碰真实配置）。
每个 `drive_*.py` 自包含：启动本地 mock 服务器 → 伪终端拉起 CLI → 模拟输入 →
断言字节流/磁盘/请求日志，失败时退出码非 0。

## 运行

```bash
npm run test:e2e        # 等价于 npm run build && python3 packages/cli/e2e/run_e2e.py
```

runner 会依次运行全部 `drive_*.py`，再运行真机脚本（`LIVE_SCRIPTS`，默认 SKIP），
最后汇总三态。退出码契约（脚本 → runner 汇总）：

| 脚本退出码 | 汇总显示 | 影响总体 exit code |
|---|---|---|
| `0` | `PASS` | 否 |
| `77` | `SKIP(原因)` | **否**（未跑不等于失败，但必须单独成行可见） |
| 其他 | `FAIL(n)` | 是（总体 exit 1） |

77 取 autotools 的 SKIP 约定。SKIP 不能用 0：真机脚本没跑却显示 PASS，
等于让发布清单靠一个从未执行的脚本打勾。

## 前提

- macOS / Linux（脚本用 `pty.fork`，Windows 不支持）
- 已 `npm run build`（runner 会检查 `dist/index.js`）
- 固定本地端口空闲：9910（filecard）、9912（clear）、9924（task isolation）；其他 mock 驱动动态分配端口
- 运行环境允许绑定 localhost 端口（沙箱/审批场景需先授权）

每次聚合运行默认创建全新的临时 scratch 目录，保存逐脚本日志、`results.json`、终端捕获和 mock 请求记录。也可指定 scratch 目录：

```bash
SHENLAN_E2E_SCRATCH=/tmp/my-e2e python3 packages/cli/e2e/run_e2e.py
```

## 驱动清单

| 脚本 | 覆盖场景 |
|------|----------|
| `drive_agents.py` | Empty and nonempty Left, Esc, live follow-up order, automatic assignment, ordinary queue fallback at capacity, continuation after the turn, and Agents panel status and results in a 50×16 PTY |
| `drive_background_install.py` | An approved background installer exits and wakes an idle session, which checks the installed version and reports it without another user message |
| `drive_download_monitor.py` | A local HTTP download starts in the background immediately, reports partial-file progress on request, prompts after sustained slow transfer, honors “continue waiting,” then installs and verifies the version from the idle session |
| `drive_mock.py` | 35 轮长任务、模型粘性、write 权限弹窗（y/Shift+Tab bypass）、退出码、无整屏清空 |
| `drive_resume.py` | Session save and resume, suspend and resume signals, termination and fatal error diagnostics with session recovery, and `/clear` without terminal clear sequences |
| `drive_transcript.py` | Live Markdown visibility, OSC 11 light and dark palettes, a tall preview during resize, interruption and replay, frame-height budgets, and native scrollback in 50×16 and 100×30 PTYs |
| `drive_confirm.py` | 确认弹窗 y/Enter/Esc→反馈/Ctrl+C 终止/shell 弹窗，弹窗后界面仍可响应 |
| `drive_queue.py` | Immediate bounded previews during gated SSE, FIFO submission, queue clearing, dequeue waits for a management panel, permission modal Enter, model context and checkpoints, Esc and `/stop` pause, explicit resume, unsent-count exit notice, empty queue after restart, and no screen clear in a 60×20 PTY |
| `drive_slash.py` | Slash suggestion pagination, `/model`, `/permissions`, `/memory`, `/help`, single-marker `/status`, warning, and success rendering without an extra model request |
| `drive_shell_grants.py` | Project grants across restarts, a real fast-forward in a temporary Git checkout, argument and working-directory matching, revocation, four-mode Shell policy, audit events, and compact live and resumed history in a 60×20 PTY |
| `drive_empty.py` | 空回复自动重试、连续空回复兜底、请求负载无空 assistant 消息 |
| `drive_filecard.py` | write 新增/覆盖/edit 三张变更卡片：✏️ Added/Updated、预览行、滚动区持久、磁盘验证 |
| `drive_resume_toolcard.py` | 旧会话（含工具历史）恢复：工具行仍为单行摘要、无卡片残留、不崩溃 |
| `drive_clear.py` | /clear：不清屏（无 `\x1b[2J`/`\x1b[3J`）、旧内容保留可上滑、确认提示紧贴输入框、清空后继续对话、不发起 LLM |
| `drive_typewin.py` | 输入行水平开窗（Windows 左移修复）：193×50 与 60×20 两档 PTY，打字全程无 2J/3J、帧内无满宽行、超宽输入窗口化（… + 光标 █ 恒可见）、DSR 帧尾列 0、中文输入、退出码 0 |
| `vision_e2e.mjs` | **真机**（默认 SKIP）：qwen-vl-max 收到 OpenAI 兼容 `image_url` 内容块并返回描述，见下节 |
| `model_compatibility.mjs` | **Live, default SKIP**: bounded text, streaming, and in-memory tool roundtrip probes for the declared provider matrix |

## 维护约定

- 新增回归场景时在 e2e 目录加 `drive_*.py`，runner 自动纳入。
- 脚本保持自包含（mock、PTY、断言都在一个文件内），便于单跑排查：
  `python3 packages/cli/e2e/drive_filecard.py`

## 视觉真机验证（清单 #11）

`vision_e2e.mjs` 真实验证 qwen-vl-max 收到 OpenAI 兼容 `image_url` 内容块。
Like the model matrix, this script contacts real endpoints and consumes tokens. It requires both explicit live opt-in and a provider key:
`SHENLAN_E2E_LIVE=1`，也要本机有 qwen key，任一缺失即 `exit 77` SKIP。

```bash
# 默认：随套件跑，汇总里显示 SKIP(live test not enabled ...)，不花钱
npm run test:e2e

# 真机：需 SHENLAN_E2E_LIVE=1 + providerKeys.qwen / QWEN_API_KEY
SHENLAN_E2E_LIVE=1 npm run test:e2e
SHENLAN_E2E_LIVE=1 node packages/cli/e2e/vision_e2e.mjs   # 单跑
```

- 不是 `pty.fork`，是普通 node 脚本，**Windows 也能跑**
- PASS: the core provider accepts the HTTP response (2xx) and returns nonempty text for the image-content request (a 1x1 transparent PNG). This does not assess image recognition accuracy.
- 退出码：`0` PASS / `77` SKIP（未 opt-in 或无 key）/ 其他 FAIL
- 若 FAIL：检查 `QWEN_API_KEY` / `providerKeys.qwen` 与 dashscope 端点连通性

## 模型兼容矩阵

矩阵区分协议级覆盖和真实服务验证。自动化 mock 测试不代表对每个厂商服务或模型版本做过真机认证。

| 模型/端点 | 兼容范围 | 验证覆盖 | 真机状态 |
|---|---|---|---|
| DeepSeek、Qwen、OpenAI 及符合 OpenAI Responses API 协议的端点 | 文本对话；工具调用能力取决于端点和模型 | 单元测试与本地 mock E2E 覆盖请求、流式响应和工具循环；具体真机覆盖见下方模型矩阵 | 仅列出的具体模型纳入 opt-in 真机检查；其他端点未纳入定期检查，不得据协议测试推断厂商可用性 |
| Qwen `qwen-vl-max` | OpenAI 兼容 `image_url` 图片输入 | `vision_e2e.mjs` 可选真机检查 | 每次 runner 执行会报告 `PASS`、`FAIL` 或 `SKIP(原因)`；未设置 `SHENLAN_E2E_LIVE=1` 或缺少 Qwen key 时必须显示 `SKIP` |
| 自定义第三方 OpenAI 兼容端点 | 配置 Base URL、Key 和模型 ID 后尝试文本对话；其他能力由服务端决定 | 配置、协议封装和错误处理有本地测试 | 无通用真机保证；未执行的厂商/模型检查应明确记为 `SKIP`，不能记为 `PASS` |

`npm run test:e2e` 的汇总是当前 live 检查状态的事实来源。只有脚本实际连接服务并通过断言才能显示 `PASS`；未 opt-in、缺少凭据或未配置 live 脚本时应显示 `SKIP` 并给出原因。
## Model compatibility matrix

The declared targets and current evidence are in [the compatibility matrix](../../../docs/site/guide/model-compatibility.md). `model_compatibility.mjs` checks `deepseek-v4-flash`, `qwen-plus`, and `gpt-6.2-sol` through the real core provider. Each model has separate text, stream, and tool-roundtrip rows. The echo tool runs only in memory. OpenAI-compatible targets use the Responses API.

```bash
npm run build
node packages/cli/e2e/model_compatibility.mjs
# Expected default: nine SKIP rows, exit 77. No provider request is sent.

# Paid live checks: exact opt-in plus configured provider keys required.
SHENLAN_E2E_LIVE=1 node packages/cli/e2e/model_compatibility.mjs
```

Windows PowerShell: set `$env:SHENLAN_E2E_LIVE = '1'` before the command and remove it afterwards with `Remove-Item Env:SHENLAN_E2E_LIVE`.

Both live scripts require the value exactly `1`; `0` and `false` disable them. Missing keys produce per-provider SKIP; configured request/validation failures produce FAIL. Exit 77 means all rows skipped, exit 1 means any row failed, and exit 0 means at least one PASS without failures (inspect partial SKIPs). Config/build failures are FAIL, not PASS or missing-key SKIP. The suite's summary preserves these statuses.

The batch matrix requires provider-scoped environment keys (including the OpenAI alias) or `providerKeys` entries, and uses core endpoint resolution. It does not forward a generic fallback key to every provider. The normal config loader may associate a legacy/generic key with the configured default provider. Reassigned provider/model pairs fail configuration validation.

The matrix sends at most twelve requests, 2048 output tokens per request, with no retry or provider fallback. It calls the provider directly outside the REPL cost ledger. Streaming requests have a 30-second deadline; non-streaming requests use the core's 120-second deadline; the suite caps the script at 420 seconds. Output contains status metadata only, never raw model replies or provider errors.

Run `npm test -- packages/cli/src/__tests__/model-compatibility.test.ts` for local mock HTTP regressions, including status aggregation properties. Mock PASS is not live provider evidence. All live matrix entries remain SKIP until an explicit run is recorded with its source commit, date, endpoint identity, and individual check statuses.
