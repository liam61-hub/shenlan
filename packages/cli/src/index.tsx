#!/usr/bin/env node
/**
 * shenlan CLI — Ink-based full-screen TUI
 */
import { createElement } from 'react';
import { loadConfig, loadConfigWithNotices, readConfigLanguage, loadDotEnvFiles, ensureProjectConfigFiles, registerAllTools, createSession, flushAllSessions, syncSessionMessages, writeSessionMeta, loadSession, listSessions, connectMcpServers, disconnectAll, hasAnyProviderKey, setAgentConfig, setSafetyConfig, setTranscribeRunner, whisperTranscribeRunner, checkDeepseekBalance, resolveApiKey, resolveModelProvider, upgradeLegacySystemPrompt, purgeExpiredTrash, notifyTaskEvent } from '@shenlan/core';
import { getEffectiveModel, initRoutingFromConfig } from './router.js';
import { runWizard } from './wizard.js';
import { gitRoot, installPreCommitHook, hookStatus } from './security.js';
import { currentPlanPolicy, getApprovedPlan, planActionInScope, setMode } from './mode.js';
import { permissionContext } from './commands/permissions.js';
import { setAgentActionRestriction, setAgentPermissions, setAgentPlanPolicy, setAgentRuleContext } from '@shenlan/core';
import { installSuspendHandlers } from './signals.js';
import { detectLightBackground, setLightBackground } from './terminal-background.js';
import type { Lang, Message, Session } from '@shenlan/core';
import { writeFileSync, writeSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { VERSION } from './version.js';
import { printHelp } from './help.js';
import { capLine } from './streaming.js';
import { formatResumeCommand } from './resume-hint.js';
import { CLI_UI, QUEUE_UI, langOf } from './i18n.js';
import {
  checkForUpdate,
  formatUpdateResult,
  shouldRunAutomaticUpdateCheck,
} from './update-check.js';
import { buildTaskNotificationPayload } from './task-notifications.js';

/**
 * 内存防线：React DEV 模式的 performance.measure 会把每次渲染的 props
 * （含 <Static> 的全量 items 数组）挂到 performance 时间线，Node 不自动清理；
 * 流式输出持续渲染时旧元素被无限保留，最终 JavaScript heap OOM（实测 4GB 崩溃）。
 * 每 2s 清空时间线，解除对旧 fiber/元素的引用（不影响 DevTools，其走 Observer）。
 */
const perfCleanupTimer = setInterval(() => {
  try {
    performance.clearMarks();
    performance.clearMeasures();
  } catch { /* 非浏览器环境忽略 */ }
}, 2000);
perfCleanupTimer.unref?.();

// ---- 统一退出例程（幂等） ----
let gracefulExited = false;
let exitLanguage: Lang = 'en';
type ExitReason = 'SIGTERM' | 'SIGHUP' | 'SIGINT' | 'uncaught exception' | 'unhandled rejection';

/**
 * 统一退出：全量落盘当前会话 → 恢复终端 → 打印 resume 提示 → 退出。
 * 所有退出路径（/exit、Ctrl+C/D、SIGTERM、SIGHUP、未捕获异常）都走这里，
 * 保证会话不丢、挂起后能 `shenlan --resume <id>` 找回。
 */
/**
 * 启动期异步告警的可用宽度：终端宽度 - 1（留一列防自动换行），
 * 无 TTY 信息时按 80 兜底。
 */
function noticeWidth(): number {
  return Math.max(1, (process.stdout.columns || 80) - 1);
}

function gracefulExit(code: number, reason?: ExitReason, errorType?: string): void {
  if (gracefulExited) return;
  gracefulExited = true;
  // Cancel every pending timer and drain any session buffers before process.exit.
  try { flushAllSessions(); } catch { /* continue best-effort shutdown */ }
  // 断开全部 MCP 连接，避免 stdio 子进程残留
  try { disconnectAll(); } catch { /* ignore */ }
  let session: Session | undefined;
  const msgs: Message[] = (globalThis as any).__shenlanMessages || [];
  try {
    session = (globalThis as any).__shenlanSession as Session | undefined;
    if (session) {
      try {
        // 全量同步：flush 批量缓冲 + 截断重写为当前内存消息，
        // 保证最后一条尚未刷盘的消息也不丢，且文件内容与当前对话一致
        session.messages = msgs;
        syncSessionMessages(session.id, msgs);
        writeSessionMeta(session, { updatedAt: new Date().toISOString() });
      } catch { /* 落盘失败不阻塞退出 */ }
    }
  } catch { /* ignore */ }
  // 先卸载 Ink：恢复被 patch 的 console + 擦除动态帧。
  // 否则 console.log 会被 Ink 拦截进帧重绘（提示与残留 TUI 纠缠），
  // 且 process.exit 立即打断，导致 resume 提示在终端上看不到。
  try {
    const ink = (globalThis as any).__shenlanInk;
    if (ink?.clear) ink.clear();
    if (ink?.unmount) ink.unmount();
  } catch { /* 终端已失效等场景忽略 */ }
  if (reason) {
    // Write only the category and flush it before process.exit, including when stderr is piped.
    try { writeSync(process.stderr.fd, `${CLI_UI[exitLanguage].processStopped(reason, errorType ?? '')}\n`); } catch { /* stderr may be unavailable */ }
  }
  const unsentCount = (globalThis as any).__shenlanPendingCount ?? 0;
  if (code === 0 && unsentCount > 0) {
    try { console.log(`  ${QUEUE_UI[exitLanguage].unsent(unsentCount)}`); } catch { /* stdout may be unavailable */ }
  }
  if (session && msgs.length > 0) {
    try {
      console.log('');
      console.log(CLI_UI[exitLanguage].savedSession(session.id));
      console.log(CLI_UI[exitLanguage].resumeSession(formatResumeCommand(session.id)));
      // 与 shell 提示符之间留空行
      console.log('');
    } catch { /* SIGHUP 等 stdout 失效场景忽略 */ }
  }
  try { process.stdin.setRawMode(false); } catch { /* ignore */ }
  try { process.stdout.write('\x1b[?25h'); } catch { /* ignore */ }
  process.exit(code);
}

/** 安装信号/异常兜底：SIGTERM/SIGHUP/SIGINT 优雅退出，未捕获异常先保存再退出 */
function safeErrorType(error: unknown): string {
  if (!(error instanceof Error)) return 'Unknown error';
  return /^[A-Za-z][A-Za-z0-9]*$/.test(error.name) ? error.name : 'Unknown error';
}

function installGracefulExitHandlers(): void {
  process.on('SIGTERM', () => gracefulExit(0, 'SIGTERM'));
  process.on('SIGHUP', () => gracefulExit(0, 'SIGHUP'));
  // raw 模式下 Ctrl+C 是普通字节（InputBox 处理），真实 SIGINT 仅来自外部 kill -INT
  process.on('SIGINT', () => gracefulExit(0, 'SIGINT'));
  process.on('uncaughtException', (error: Error) => gracefulExit(1, 'uncaught exception', safeErrorType(error)));
  process.on('unhandledRejection', (reason: unknown) => gracefulExit(1, 'unhandled rejection', safeErrorType(reason)));
}

function reportSessionRecovery(session: Session, language: ReturnType<typeof langOf>): void {
  if (!session.recovery) return;
  console.log(CLI_UI[language].recoveredSession(session.projectPath || 'unknown project', session.recovery.line, session.messages.length));
}

function sameProjectPath(left: string, right: string): boolean {
  const normalizedLeft = resolve(left);
  const normalizedRight = resolve(right);
  return process.platform === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

async function startInteractive(options: { continueLast?: boolean; resumeId?: string } = {}): Promise<void> {
  // 首帧前的准备工作尽量并行：
  //  - 浅色终端探测（OSC 11，最多 ~250ms；非 TTY/无回复按深色兜底，SHENLAN_TERMINAL_BACKGROUND 可覆盖）
  //  - Ink / App / repl 模块加载（TUI 模块图约 0.8s，非交互命令不需要）
  //  - MCP 连接（见下，放到后台，不阻塞首帧）
  const backgroundProbe = detectLightBackground();
  const uiModules = Promise.all([import('ink'), import('./app.js'), import('./repl.js')]);
  // git 子进程只跑一次：既作项目根，也用于后面的钩子检查
  const repoRoot = gitRoot(process.cwd());
  const projectPath = repoRoot || resolve(process.cwd());
  let resumedSession: Session | null = null;
  if (options.resumeId) {
    const resumeUi = CLI_UI[langOf(readConfigLanguage(projectPath))];
    resumedSession = loadSession(options.resumeId);
    if (!resumedSession) throw new Error(resumeUi.resumeNotFound(options.resumeId));
    if (!resumedSession.projectPath) throw new Error(resumeUi.resumeMissingProject(options.resumeId));
    if (!sameProjectPath(resumedSession.projectPath, projectPath)) {
      throw new Error(resumeUi.resumeWrongProject(options.resumeId, resumedSession.projectPath));
    }
  }

  // 首次运行懒生成：项目 .shenlan 目录 + 配置样例（全局目录由 loadConfig 生成）
  ensureProjectConfigFiles(process.cwd());
  // .env 加载（项目 cwd/.env + 全局 ~/.shenlan/.env），先于配置合并与引导判断
  loadDotEnvFiles(process.cwd());
  const { config, notices } = loadConfigWithNotices();
  const language = langOf(config.language);
  for (const notice of notices) console.log(notice);
  // Connect MCP servers：各 server 并行连接，且不阻塞首帧——先发起、与模块加载重叠；
  // 结果晚于首帧到达也没关系：工具注册进全局 registry，下一轮请求即可见，
  // /mcp 面板按需读取实时状态。退出时 disconnectAll 会关闭迟到的连接。
  if (config.mcpServers?.length) {
    void connectMcpServers(config.mcpServers).catch(() => 0);
  }
  // 恢复持久化的路由策略 / 手动锁定模型（/model 写入全局配置）
  initRoutingFromConfig(config);
  // 启动时用配置里的权限模式初始化运行时模式（此后 Shift+Tab 切换即时生效）
  setMode(config.permissions.mode);
  const [inkModule, appModule, replModule] = await uiModules;
  setAgentPermissions(replModule.interactivePermissions);
  setAgentActionRestriction((agentConfig) => {
    const approved = getApprovedPlan();
    if (!approved) return;
    return (name, args, cwd, shell, destructive) => planActionInScope(approved, name, args, cwd, shell, destructive, agentConfig);
  });
  setAgentPlanPolicy(currentPlanPolicy);
  setAgentRuleContext(() => permissionContext(projectPath));
  await registerAllTools();

  // 首次引导判定：无任何 provider key 且引导未完成（fresh user）
  const firstRun = !hasAnyProviderKey(config) && !config.onboarding?.done;

  // Session management
  let messages: Message[] = [];

  if (options.resumeId) {
    messages.push(...resumedSession!.messages);
    reportSessionRecovery(resumedSession!, language);
    console.log(CLI_UI[language].resumed(options.resumeId, projectPath, resumedSession!.messages.length));
  } else if (options.continueLast) {
    const sessions = listSessions().filter((candidate) =>
      candidate.projectPath && sameProjectPath(candidate.projectPath, projectPath),
    );
    if (sessions.length > 0) {
      const prev = loadSession(sessions[0].id);
      if (prev) {
        messages.push(...prev.messages);
        reportSessionRecovery(prev, language);
        console.log(CLI_UI[language].continued(sessions[0].id, projectPath, prev.messages.length));
      }
    } else {
      console.log(CLI_UI[language].noSavedSession(projectPath));
    }
  }

  const systemIndex = messages.findIndex((message) => message.role === 'system');
  const restoredSystem = messages[systemIndex];
  if (typeof restoredSystem?.content === 'string') {
    const content = upgradeLegacySystemPrompt(restoredSystem.content);
    if (content !== restoredSystem.content) messages[systemIndex] = { ...restoredSystem, content };
  }

  const session = createSession(undefined, projectPath);
  writeSessionMeta(session);
  (globalThis as any).__shenlanSession = session;

  // 首次引导：无 key、未完成引导且是全新会话 → App 挂载后打开欢迎流程；
  // 恢复会话（--resume/--continue）不打断已有上下文。
  const onboarding = firstRun && messages.length === 0;

  // 引导已完成但无 key：给一行轻提示（/keys 随时可配），不打断使用
  if (!onboarding && !hasAnyProviderKey(config)) {
    console.log(CLI_UI[language].noApiKey);
  }

  // Save terminal dimensions before Ink patches stdout
  const termWidth = process.stdout.columns || process.stderr.columns || 200;
  const termHeight = process.stdout.rows || process.stderr.rows || 24;
  // Write width to a temp file so components can read it
  // (Ink's stdout wrapper returns column position, not terminal width)
  const widthFile = join(process.cwd(), '.shenlan', '.term-width');
  try { writeFileSync(widthFile, String(termWidth)); } catch {}

  // Inject config for agent tool (sub-agent spawning)
  setAgentConfig(config, getEffectiveModel());
  // 动作安全网依赖（protectedPaths 等）
  setSafetyConfig(config);
  // 按保留天数自动清理超期回收站条目（无 .shenlan/trash 时直接跳过）
  try { purgeExpiredTrash(config.actionSafety?.trashRetentionDays); } catch { /* ignore */ }
  // 转写管线默认 runner（whisper CLI；可替换实现）
  setTranscribeRunner(whisperTranscribeRunner);

  // DeepSeek 余额启动预检（默认开，§21 L2；无 key 静默跳过，失败不阻断启动）。
  // 触发收紧（#13）：主力模型不在 deepseek 上时不查——余额是 deepseek 路由/故障转移
  // 的信用前置，配了 deepseek key 但主力 openai/qwen 时该检查无决策价值（噪音）。
  if (
    config.balanceCheck?.enabled !== false
    && resolveApiKey(config, 'deepseek')
    && resolveModelProvider(config, getEffectiveModel()) === 'deepseek'
  ) {
    checkDeepseekBalance(config).then((r) => {
      if (!r.checked) return;
      // 预检是 fire-and-forget，回调可能在 Ink 已渲染后触发（patchConsole 将其并入帧上方）。
      // 这类异步告警必须按终端宽度 - 1 截断：满宽行会让终端自动换行、多出一行幻影，
      // 使 Ink 行计数错位（Windows/Wave 打字界面左移的成因之一）。
      const notice = (text: string) => console.log(capLine(text, noticeWidth()));
      if (!r.available) {
        notice(CLI_UI[language].balanceUnavailable(r.error ?? '', Boolean(r.error)));
      } else if (
        r.balanceCny !== undefined
        && r.balanceCny < (config.balanceCheck?.lowBalanceWarnThreshold ?? 1)
      ) {
        notice(CLI_UI[language].lowBalance(r.balanceCny.toFixed(2), String(config.balanceCheck?.lowBalanceWarnThreshold ?? 1)));
      }
    }).catch(() => { /* 预检失败不影响启动 */ });
  }

  // 信号兜底（会话创建后即可安装；挂起透明化只针对交互模式）
  exitLanguage = langOf(config.language);
  installGracefulExitHandlers();
  installSuspendHandlers();

  // Launch Ink TUI（配色需在 render 前就位）
  setLightBackground(await backgroundProbe);
  const inkInstance = inkModule.render(
    createElement(appModule.App, {
      config,
      model: getEffectiveModel(),
      version: VERSION,
      termWidth,
      termHeight,
      initialMessages: messages,
      session,
      onboarding,
    }),
    // 主屏渲染：历史和已经确定的 Markdown 块经 <Static> 写入终端原生回滚区，
    // 动态帧有界（见 dynamic-budget.ts）避免 Ink 整屏清空模式
    { patchConsole: true, exitOnCtrlC: false },
  );
  // 退出时先 clear+unmount 恢复原生 console 并擦除帧，再打印 resume 提示
  (globalThis as any).__shenlanInk = inkInstance;

  // 提交时安全检查：检测到 git 仓库且 pre-commit 不存在 → 静默安装本产品钩子；
  // 已存在非本产品钩子不覆盖，打印提示交 /security 处理。
  // 两次 git 子进程（约 80ms）放到首帧之后，输出经 patchConsole 落在帧上方。
  if (repoRoot) {
    try {
      const st = hookStatus(process.cwd());
      if (!st.hookExists) {
        installPreCommitHook(process.cwd(), { silent: true, language });
      } else if (!st.ours) {
        console.log(capLine(CLI_UI[language].foreignHook, noticeWidth()));
      }
    } catch { /* 钩子检查失败不影响启动 */ }
  }

  // 启动版本检查：只在交互 TTY、非首次引导、未显式关闭时触发。
  // 直接请求 registry，24 小时缓存；完全异步，失败/已是最新均静默。
  // 通知写入 Static 历史，且逐行按 termWidth 留足系统消息前缀与最后一列。
  if (!firstRun && shouldRunAutomaticUpdateCheck({ enabled: config.updateCheck?.enabled })) {
    checkForUpdate(VERSION).then((result) => {
      if (result.status !== 'update') return;
      const dispatch = (globalThis as any).__shenlanDispatch;
      if (!dispatch) return;
      const content = formatUpdateResult(result, language)
        .split('\n')
        .map(line => capLine(line, Math.max(1, termWidth - 5)))
        .join('\n');
      dispatch({ type: 'ADD_SYSTEM_MSG', content });
    }).catch(() => { /* 更新检查失败不影响启动 */ });
  }

  // Don't rely on Ink's waitUntilExit (it exits prematurely on Windows)
  // Instead, keep process alive ourselves, with clean exit via global handler
  await new Promise<void>((resolve) => {
    (globalThis as any).__shenlanExit = () => {
      exitLanguage = langOf(config.language);
      gracefulExit(0);
    };
  });
}

// ---- Entry ----
const a = process.argv.slice(2);
if (a.includes('--version') || a.includes('-v')) { console.log(`shenlan v${VERSION}`); process.exit(0); }
if (a.includes('--help') || a.includes('-h')) {
  printHelp(readConfigLanguage());
  process.exit(0);
}

// MCP / skills 管理子命令（非交互）
if (a[0] === 'acp') {
  import('./acp/server.js').then(({ runAcp }) => runAcp()).catch(() => {
    console.error('shenlan acp: protocol server failed');
    process.exitCode = 2;
  });
} else if (a[0] === 'mcp') {
  import('./mcp.js').then(async ({ runMcpCommand }) => {
    const code = await runMcpCommand(a.slice(1), readConfigLanguage());
    process.exit(code);
  }).catch(e => { console.error(`mcp: ${(e as Error).message}`); process.exit(2); });
} else if (a[0] === 'skills') {
  import('./skills.js').then(async ({ runSkillsCommand }) => {
    const code = await runSkillsCommand(a.slice(1), readConfigLanguage());
    process.exit(code);
  }).catch(e => { console.error(`skills: ${(e as Error).message}`); process.exit(2); });
} else if (a[0] === 'security') {
  import('./security.js').then(async ({ runSecurityCommand }) => {
    const code = await runSecurityCommand(a.slice(1), readConfigLanguage());
    process.exit(code);
  }).catch(e => { console.error(`security: ${(e as Error).message}`); process.exit(2); });
} else if (a[0] === 'audit') {
  import('./commands/audit.js').then(async ({ runAuditCommand }) => {
    const code = await runAuditCommand(a.slice(1));
    process.exit(code);
  }).catch(e => { console.error(`audit: ${(e as Error).message}`); process.exit(2); });
} else if (a[0] === 'cleanup') {
  import('./commands/maintenance.js').then(({ runCleanupCommand }) => {
    const code = runCleanupCommand(a.slice(1), readConfigLanguage());
    process.exit(code);
  }).catch(e => { console.error(`cleanup: ${(e as Error).message}`); process.exit(2); });
} else if (a[0] === 'trash') {
  import('./commands/maintenance.js').then(({ runTrashCommand }) => {
    const code = runTrashCommand(a.slice(1), readConfigLanguage());
    process.exit(code);
  }).catch(e => { console.error(`trash: ${(e as Error).message}`); process.exit(2); });
} else if (a[0] === 'connections') {
  import('./connections.js').then(async ({ runConnectionsCommand }) => {
    const result = await runConnectionsCommand(a.slice(1));
    console.log(result.message);
    process.exit(result.exitCode);
  }).catch(e => { console.error(`connections: ${(e as Error).message}`); process.exit(2); });
} else if (a[0] === 'config') {
  import('./commands/config.js').then(({ configCommand }) => {
    console.log(configCommand(a.slice(1).join(' ')));
    process.exit(0);
  }).catch(e => { console.error(`config: ${(e as Error).message}`); process.exit(2); });
} else if (a[0] === 'update') {
  const { runUpdateCommand } = await import('./commands/update.js');
  process.exitCode = runUpdateCommand(a.slice(1), readConfigLanguage());
}

// Setup wizard
else if (a.includes('--setup')) {
  runWizard(readConfigLanguage()).then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
  process.stdin.resume();
}

// Headless single-task mode
else if (a[0] === 'run') {
  (async () => {
    ensureProjectConfigFiles(process.cwd());
    loadDotEnvFiles(process.cwd());
    const config = loadConfig();
    // headless 同样恢复持久化路由状态（manual 锁定对 shenlan run 生效）
    initRoutingFromConfig(config);
    await registerAllTools();
    setAgentConfig(config, getEffectiveModel());
    setSafetyConfig(config);
    setTranscribeRunner(whisperTranscribeRunner);
    if (config.mcpServers?.length) {
      try { await connectMcpServers(config.mcpServers); } catch { /* skip */ }
    }

    const { runTask, parseRunArgs, loadPlanTaskPrompt } = await import('./run.js');
    const parsed = parseRunArgs(a.slice(1));
    if (parsed.error) {
      console.error(CLI_UI[langOf(config.language)].runUsage);
      process.exit(2);
    }

    let task = parsed.task;
    if (parsed.planFile) {
      const loaded = loadPlanTaskPrompt(parsed.planFile, parsed.task, process.cwd());
      if (!loaded.ok) {
        console.error(CLI_UI[langOf(config.language)].runFailed(loaded.error));
        process.exit(2);
      }
      task = loaded.prompt;
    }

    const startedAt = Date.now();
    const result = await runTask(task, config, { readonly: parsed.readonly });

    console.log(JSON.stringify({
      status: result.status,
      steps: result.steps,
      usage: result.usage,
      summary: result.summary,
      ...(result.error ? { error: result.error } : {}),
    }, null, 2));

    if (result.output) {
      console.log('\n' + result.output);
    }

    await notifyTaskEvent(config, buildTaskNotificationPayload({
      event: result.status,
      source: 'headless',
      lang: langOf(config.language),
      durationMs: Math.max(0, Date.now() - startedAt),
      project: basename(process.cwd()),
    }));

    try { disconnectAll(); } catch { /* ignore */ }
    process.exit(result.status === 'completed' ? 0 : result.status === 'failed' ? 2 : 3);
  })().catch(e => { console.error(CLI_UI[readConfigLanguage()].runFailed(e.message)); process.exit(2); });
} else {
  const continueLast = a.includes('--continue') || a.includes('-c');
  const resumeIdx = a.indexOf('--resume');
  const resumeId = resumeIdx >= 0 ? a[resumeIdx + 1] : undefined;
  if (resumeIdx >= 0 && (!resumeId || resumeId.startsWith('-'))) {
    console.error(CLI_UI[readConfigLanguage()].resumeRequiresId);
    process.exit(1);
  }
  startInteractive({ continueLast, resumeId }).catch(e => { console.error(CLI_UI[readConfigLanguage()].failed(e.message)); process.exit(1); });
}
