import { Text, Box } from 'ink';
import type { ReactNode } from 'react';
import type { ConfirmPrompt } from '../context.js';
import { isQuestionAnswered, type QuestionPromptState } from '../question-prompt.js';
import { capLine, wrapPlainLine } from '../streaming.js';
import { displayWidth } from '../markdown-utils.js';

const PANEL_RAIL = '  │ ';

function panelContentWidth(width: number): number {
  return Math.max(1, width - displayWidth(PANEL_RAIL) - 1);
}

function ApprovalRow({ children }: { children: ReactNode }) {
  return <Text wrap="truncate-end"><Text dimColor>{PANEL_RAIL}</Text>{children}</Text>;
}

function terminalLiteral(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, character => {
    const escaped = JSON.stringify(character).slice(1, -1);
    return escaped === character ? '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0') : escaped;
  });
}

export function shellScopeRows(
  scope: NonNullable<ConfirmPrompt['shellScope']>,
  selection: NonNullable<ConfirmPrompt['scopeSelection']>,
  width: number,
  chinese: boolean,
): string[] {
  const initialArgs = scope.argv.map(value => JSON.stringify(value));
  const argv = initialArgs.slice(0, selection.argumentCount);
  if (selection.kind === 'prefix') argv.push(chinese ? '<可追加参数>' : '<additional arguments allowed>');
  return [
    (chinese ? '工作目录  ' : 'Working directory  ') + JSON.stringify(scope.cwd),
    (chinese ? '可执行文件  ' : 'Executable  ') + JSON.stringify(scope.file),
    (chinese ? '匹配参数  ' : 'Matching arguments  ') + (argv.join(' ') || '[]'),
    (chinese ? '保存范围  ' : 'Scope  ') + ({
      session: chinese ? '会话' : 'session',
      project: chinese ? '项目' : 'project',
      user: chinese ? '用户' : 'user',
    })[selection.scope ?? 'project'],
    ...(selection.kind === 'prefix' && selection.argumentCount < initialArgs.length
      ? [(chinese ? '本次执行参数  ' : 'Arguments for this run  ') + initialArgs.join(' ')] : []),
  ].flatMap(line => wrapPlainLine('  ' + terminalLiteral(line), panelContentWidth(width)));
}

export function confirmationDetails(prompt: ConfirmPrompt, width: number, rows: number) {
  const prefix = prompt.kind === 'edit' || prompt.kind === 'create' ? '  ✎ '
    : prompt.kind === 'command' || prompt.kind === 'high-risk' ? '  $ ' : '  ';
  const indent = ' '.repeat(displayWidth(prefix));
  const lines = prompt.detail.flatMap((line, index) =>
    wrapPlainLine(terminalLiteral(line), Math.max(1, panelContentWidth(width) - indent.length))
      .map((part, row) => (row === 0 && (index === 0 || prompt.kind !== 'high-risk') ? prefix : indent) + part));
  // Plan 面板额外占用上下两条虚线分隔行
  const reserve = (prompt.feedbackMode ? 3 : prompt.options.length + 2) + (prompt.kind === 'plan' ? 2 : 0);
  const detailRows = Math.max(0, rows - reserve);
  const maxOffset = Math.max(0, lines.length - detailRows);
  const offset = Math.min(prompt.detailOffset ?? 0, maxOffset);
  return { lines: lines.slice(offset, offset + detailRows), offset, maxOffset, remaining: lines.length - offset - detailRows };
}

export function ConfirmPromptView({ prompt, width, rows }: { prompt: ConfirmPrompt; width: number; rows: number }) {
  const chinese = prompt.language === 'zh-CN';
  const contentWidth = panelContentWidth(width);
  const cap = (line: string) => capLine(line, contentWidth);
  const scope = prompt.shellScope;
  const selection = prompt.scopeSelection;
  if (prompt.kind === 'question' && prompt.questionState) {
    return <QuestionPromptView qs={prompt.questionState} width={width} rows={rows} chinese={chinese} />;
  }
  if (scope && selection) {
    const title = selection.kind === 'prefix'
      ? (chinese ? '记住命令前缀' : 'Remember a command prefix')
      : (chinese ? '记住此命令' : 'Remember this command');
    const scopeHint = selection.kind === 'prefix'
      ? (chinese
        ? '下一步：调整前缀参数范围；保存完成后输入框恢复。'
        : 'Next: set prefix scope; input returns after save.')
      : undefined;
    const scopeKeys = chinese ? 's 会话 · p 项目 · u 用户' : 's Session · p Project · u User';
    const details = shellScopeRows(scope, selection, width, chinese);
    const pageRows = Math.max(1, rows - (scopeHint ? 5 : 4));
    const offset = Math.min(selection.offset, Math.max(0, details.length - pageRows));
    const args = selection.kind === 'prefix'
      ? (chinese ? `←/→ 参数 ${selection.argumentCount}/${scope.argv.length}  ` : `←/→ arguments ${selection.argumentCount}/${scope.argv.length}  `)
      : '';
    return (
      <Box flexDirection="column">
        <ApprovalRow><Text bold>{cap(title)}</Text></ApprovalRow>
        {scopeHint && <ApprovalRow><Text dimColor>{cap(scopeHint)}</Text></ApprovalRow>}
        {details.slice(offset, offset + pageRows).map((line, i) => <ApprovalRow key={i}>{line}</ApprovalRow>)}
        <ApprovalRow><Text dimColor>{cap(scopeKeys)}</Text></ApprovalRow>
        <ApprovalRow><Text dimColor>{cap(args + (details.length > pageRows ? '↑/↓  ' : '') + (chinese ? 'Enter 保存 · Esc 返回' : 'Enter save · Esc back'))}</Text></ApprovalRow>
      </Box>
    );
  }

  const footer = prompt.footerHint ?? (
    prompt.kind === 'delete' ? (chinese ? '  Esc 取消 · Ctrl+C 终止' : '  Esc cancel · Ctrl+C abort')
      : prompt.kind === 'high-risk'
        ? (chinese ? '  Enter 输入短语 · Esc 拒绝' : '  Enter phrase · Esc deny')
        : prompt.kind === 'plan'
          ? (chinese ? '  ↑/↓ 选择 · Enter 确认' : '  ↑/↓ select · Enter confirm')
          : (chinese ? '  ↑/↓ Enter · Esc 说明原因 · Ctrl+C 终止' : '  ↑/↓ Enter · Esc explain refusal · Ctrl+C abort')
  );
  const feedback = prompt.feedbackLabel ?? (chinese ? '请说明应如何调整：' : 'Tell me what to do differently:');
  const topSpacer = prompt.kind === 'plan' ? 1 : 0;
  const details = confirmationDetails(prompt, width, Math.max(1, rows - topSpacer));
  const warning = prompt.kind === 'high-risk' || prompt.kind === 'destructive';
  const isPlan = prompt.kind === 'plan';
  const planRule = (label?: string) => {
    const head = label ? '╌╌ ' + label + ' ' : '';
    return head + '╌'.repeat(Math.max(0, contentWidth - displayWidth(head)));
  };
  const moreLines = details.remaining > 0
    ? (chinese ? `←/→ 详情（还有 ${details.remaining} 行）  ` : `←/→ details (${details.remaining} more lines)  `)
    : details.maxOffset ? (chinese ? '←/→ 详情  ' : '←/→ details  ') : '';

  return (
    <Box flexDirection="column">
      {topSpacer > 0 && <Box height={1} />}
      {isPlan && <ApprovalRow><Text dimColor>{planRule(chinese ? '计划' : 'Plan')}</Text></ApprovalRow>}
      <ApprovalRow><Text bold color={warning ? 'yellow' : undefined}>{cap(prompt.title)}</Text></ApprovalRow>
      {details.lines.map((line, i) => (
        <ApprovalRow key={i}>{isPlan && line.startsWith('  ▸ ') ? <Text bold>{line}</Text> : line}</ApprovalRow>
      ))}
      {isPlan && <ApprovalRow><Text dimColor>{planRule()}</Text></ApprovalRow>}
      {prompt.feedbackMode ? (
        <>
          <ApprovalRow><Text dimColor>{cap(feedback)}</Text></ApprovalRow>
          <ApprovalRow>{cap('› ' + terminalLiteral(prompt.feedbackText) + '█')}</ApprovalRow>
        </>
      ) : (
        <>
          {prompt.options.map((option, i) => {
            const selected = i === prompt.selected;
            const labelPrefix = `${selected ? '›' : ' '} ${i + 1}. `;
            const shortcut = /^[a-z]$/u.test(option.key) ? `  [${option.key}]` : '';
            const label = capLine(option.label, contentWidth - displayWidth(labelPrefix + shortcut));
            return (
              <ApprovalRow key={option.key}>
                <Text bold={selected} color={selected ? 'cyan' : undefined}>{labelPrefix + label}</Text>
                <Text dimColor>{shortcut}</Text>
              </ApprovalRow>
            );
          })}
          <ApprovalRow><Text dimColor>{cap(moreLines + footer.trimStart())}</Text></ApprovalRow>
        </>
      )}
    </Box>
  );
}

interface RenderedOptionRow {
  optionIndex: number;
  text: string;
  badge?: string;
  selected: boolean;
  dim?: boolean;
}

const RECOMMENDED_SUFFIX = /(\s*\(Recommended\)|（推荐）)\s*$/iu;

export function splitRecommendedBadge(label: string): { label: string; badge?: string } {
  const match = RECOMMENDED_SUFFIX.exec(label);
  if (!match) return { label };
  return {
    label: label.slice(0, match.index),
    badge: match[1],
  };
}

function QuestionPromptView({
  qs,
  width,
  rows,
  chinese,
}: {
  qs: QuestionPromptState;
  width: number;
  rows: number;
  chinese: boolean;
}) {
  const contentWidth = panelContentWidth(width);
  const cap = (line: string) => capLine(line, contentWidth);
  const q = qs.questions[qs.currentIndex]!;
  const ans = qs.answers[qs.currentIndex]!;
  const cursor = qs.cursors[qs.currentIndex] ?? 0;

  const tabs = qs.questions.length > 1
    ? `[${qs.currentIndex + 1}/${qs.questions.length}]  ` + qs.questions.map((item, idx) => {
      const answered = isQuestionAnswered(item, qs.answers[idx]!);
      const marker = idx === qs.currentIndex ? '›' : answered ? '✓' : '○';
      return `${marker} ${terminalLiteral(item.header)}`;
    }).join('   ')
    : `[${terminalLiteral(q.header)}]`;

  const questionLines = wrapPlainLine(terminalLiteral(q.question), contentWidth);
  const optionRows: RenderedOptionRow[] = [];

  for (let i = 0; i < q.options.length; i++) {
    const opt = q.options[i]!;
    const selected = i === cursor;
    const checked = ans.selectedIndices.includes(i);
    const prefix = q.multiSelect
      ? `${selected ? '›' : ' '} [${checked ? 'x' : ' '}] ${i + 1}. `
      : `${selected ? '›' : ' '} ${i + 1}. `;
    const { label, badge } = splitRecommendedBadge(terminalLiteral(opt.label));
    const badgeWidth = badge ? displayWidth(badge) : 0;
    optionRows.push({
      optionIndex: i,
      text: capLine(prefix + label, Math.max(1, contentWidth - badgeWidth)),
      ...(badge ? { badge } : {}),
      selected,
    });
    if (opt.description) {
      const indent = q.multiSelect ? '         ' : '     ';
      for (const descLine of wrapPlainLine(terminalLiteral(opt.description), Math.max(1, contentWidth - indent.length))) {
        optionRows.push({ optionIndex: i, text: indent + descLine, selected: false, dim: true });
      }
    }
  }

  const otherIndex = q.options.length;
  const otherSelectedCursor = cursor === otherIndex;
  const otherPrefix = q.multiSelect
    ? `${otherSelectedCursor ? '›' : ' '} [${ans.otherSelected ? 'x' : ' '}] ${otherIndex + 1}. `
    : `${otherSelectedCursor ? '›' : ' '} ${otherIndex + 1}. `;
  const otherLabel = chinese ? '其他（自定义输入）' : 'Other (type your own)';
  optionRows.push({
    optionIndex: otherIndex,
    text: capLine(otherPrefix + otherLabel, contentWidth),
    selected: otherSelectedCursor,
  });
  if (qs.typingOther || (ans.otherSelected && ans.otherText.trim())) {
    const indent = q.multiSelect ? '       › ' : '     › ';
    optionRows.push({
      optionIndex: otherIndex,
      text: capLine(indent + terminalLiteral(ans.otherText) + (qs.typingOther ? '█' : ''), contentWidth),
      selected: qs.typingOther,
    });
  }

  const headerAndFooterRows = 2 + questionLines.length;
  const availableOptionRows = Math.max(1, rows - headerAndFooterRows);
  let visibleOptions = optionRows;
  if (optionRows.length > availableOptionRows) {
    const firstSelectedRow = Math.max(0, optionRows.findIndex(r => r.optionIndex === cursor));
    const start = Math.max(0, Math.min(optionRows.length - availableOptionRows, firstSelectedRow - Math.floor(availableOptionRows / 2)));
    visibleOptions = optionRows.slice(start, start + availableOptionRows);
  }

  const isLast = qs.currentIndex === qs.questions.length - 1;
  const tabHint = qs.questions.length > 1 ? (chinese ? ' · ←/→ 切题' : ' · ←/→ tab') : '';
  const confirmLabel = isLast ? (chinese ? '提交' : 'submit') : (chinese ? '下一题' : 'next');
  const footer = qs.typingOther
    ? (chinese ? 'Enter 确认输入 · Esc 返回选项' : 'Enter confirm · Esc back')
    : q.multiSelect
      ? (chinese
        ? `↑/↓ 移动 · Space 勾选 · Enter ${confirmLabel}${tabHint} · Esc 取消`
        : `↑/↓ move · Space toggle · Enter ${confirmLabel}${tabHint} · Esc cancel`)
      : (chinese
        ? `↑/↓ 选择 · 1-9 快选 · Enter ${confirmLabel}${tabHint} · Esc 取消`
        : `↑/↓ select · 1-9 pick · Enter ${confirmLabel}${tabHint} · Esc cancel`);

  return (
    <Box flexDirection="column">
      <ApprovalRow><Text bold color="cyan">{cap(tabs)}</Text></ApprovalRow>
      {questionLines.map((line, i) => <ApprovalRow key={`q-${i}`}><Text bold>{line}</Text></ApprovalRow>)}
      {visibleOptions.map((row, i) => (
        <ApprovalRow key={`o-${i}`}>
          <Text bold={row.selected} color={row.selected ? 'cyan' : undefined} dimColor={row.dim}>{row.text}</Text>
          {row.badge && <Text bold color="green">{row.badge}</Text>}
        </ApprovalRow>
      ))}
      <ApprovalRow><Text dimColor>{cap(footer)}</Text></ApprovalRow>
    </Box>
  );
}
