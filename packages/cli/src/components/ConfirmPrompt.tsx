import { Text, Box } from 'ink';
import type { ReactNode } from 'react';
import type { ConfirmPrompt } from '../context.js';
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
    ...(selection.kind === 'prefix' && selection.argumentCount < initialArgs.length
      ? [(chinese ? '本次执行参数  ' : 'Arguments for this run  ') + initialArgs.join(' ')] : []),
  ].flatMap(line => wrapPlainLine('  ' + terminalLiteral(line), panelContentWidth(width)));
}

export function confirmationDetails(prompt: ConfirmPrompt, width: number, rows: number) {
  const prefix = prompt.kind === 'edit' || prompt.kind === 'create' ? '  ✎ '
    : prompt.kind === 'command' || prompt.kind === 'high-risk' ? '  $ ' : '  ';
  const indent = ' '.repeat(displayWidth(prefix));
  const detailWidth = Math.max(1, panelContentWidth(width) - indent.length);
  const resumePrefix = 'shenlan --resume ';
  const lines = prompt.detail.flatMap((line, index) => {
    const literal = terminalLiteral(line);
    // Keep the resume ID intact whenever the terminal can fit it on its own row.
    const parts = prompt.taskIsolation && literal.startsWith(resumePrefix) && literal.length > detailWidth
      ? [resumePrefix.trimEnd(), literal.slice(resumePrefix.length)]
      : [literal];
    return parts.flatMap(part => wrapPlainLine(part, detailWidth))
      .map((part, row) => (row === 0 && (index === 0 || prompt.kind !== 'high-risk') ? prefix : indent) + part);
  });
  const reserve = prompt.feedbackMode ? 3 : prompt.options.length + 2;
  const detailRows = Math.max(0, rows - reserve);
  const maxOffset = Math.max(0, lines.length - detailRows);
  const offset = Math.min(prompt.detailOffset ?? 0, maxOffset);
  return { lines: lines.slice(offset, offset + detailRows), offset, maxOffset };
}

export function ConfirmPromptView({ prompt, width, rows }: { prompt: ConfirmPrompt; width: number; rows: number }) {
  const chinese = prompt.language === 'zh-CN';
  const contentWidth = panelContentWidth(width);
  const cap = (line: string) => capLine(line, contentWidth);
  const scope = prompt.shellScope;
  const selection = prompt.scopeSelection;
  if (scope && selection) {
    const title = selection.kind === 'prefix'
      ? (chinese ? '当前项目记住命令前缀' : 'Remember a command prefix for this project')
      : (chinese ? '当前项目记住此命令' : 'Remember this command for this project');
    const details = shellScopeRows(scope, selection, width, chinese);
    const pageRows = Math.max(1, rows - 3);
    const offset = Math.min(selection.offset, Math.max(0, details.length - pageRows));
    const args = selection.kind === 'prefix'
      ? (chinese ? `←/→ 参数 ${selection.argumentCount}/${scope.argv.length}  ` : `←/→ arguments ${selection.argumentCount}/${scope.argv.length}  `)
      : '';
    return (
      <Box flexDirection="column">
        <ApprovalRow><Text bold>{cap(title)}</Text></ApprovalRow>
        {details.slice(offset, offset + pageRows).map((line, i) => <ApprovalRow key={i}>{line}</ApprovalRow>)}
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
  const details = confirmationDetails(prompt, width, rows);
  const warning = prompt.kind === 'high-risk' || prompt.kind === 'destructive';

  return (
    <Box flexDirection="column">
      <ApprovalRow><Text bold color={warning ? 'yellow' : undefined}>{cap(prompt.title)}</Text></ApprovalRow>
      {details.lines.map((line, i) => <ApprovalRow key={i}>{line}</ApprovalRow>)}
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
          <ApprovalRow><Text dimColor>{cap((details.maxOffset ? (chinese ? '←/→ 详情  ' : '←/→ details  ') : '') + footer.trimStart())}</Text></ApprovalRow>
        </>
      )}
    </Box>
  );
}
