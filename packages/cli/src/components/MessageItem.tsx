/**
 * 消息项 — 已完成消息的 markdown 渲染（含代码高亮）
 */

import React from 'react';
import { Text, Box } from 'ink';
import { displayWidth } from '../markdown-utils.js';
import { transcriptText, type TranscriptPosition } from '../transcript-markdown.js';
import { truncateWidth, TOOL_SUMMARY_MAX_WIDTH } from '../tool-summary.js';
import type { FileChange } from '../file-change.js';
import { FILE_CHANGE_PREVIEW_MAX_WIDTH } from '../file-change.js';
import { isLightBackground } from '../terminal-background.js';
import { assistantRows, TranscriptRows } from './Transcript.js';
import { wrapPlainLine } from '../streaming.js';
import type { SystemMessageKind } from '../context.js';
import type { Lang } from '@shenlan/core';
import { EXECUTION_UI, formatDuration, langOf } from '../i18n.js';
import {
  formatExplorationSummary,
  type BashCard,
  type ExplorationSummary,
  type MilestoneCard,
} from '../execution-output.js';

interface MessageItemProps {
  role: 'user' | 'assistant' | 'tool' | 'system';
  content: string;
  /** 消息创建时间戳（毫秒），用于轮次分隔线 */
  ts?: number;
  /** 对话轮次序号（从 1 开始），用于轮次分隔线快速定位 */
  turnNumber?: number;
  /** 工具结果行：是否为错误（红色渲染） */
  toolError?: boolean;
  /** Local system-message marker and color; defaults to informational. */
  systemKind?: SystemMessageKind;
  /** 文件变更卡片（write/edit 成功路径；缺失时按旧单行摘要渲染） */
  fileChange?: FileChange;
  /** 里程碑阶段行（task_progress） */
  milestone?: MilestoneCard;
  /** 关键/有状态/失败命令的紧凑 Bash(...) 卡片 */
  bashCard?: BashCard;
  /** 折叠后的探索批次单行摘要 */
  exploration?: ExplorationSummary;
  /** 界面语言（用于时长与本地化文案） */
  language?: Lang;
  /** 静态消息写入时的终端宽度；用户消息按安全宽度预折行 */
  termWidth?: number;
  assistantPosition?: TranscriptPosition;
  /** 是否为该段助手回复的首块（仅首块在首行显示回答起始锚点） */
  assistantStart?: boolean;
}

export const MessageItem = React.memo(function MessageItem({
  role,
  content,
  ts,
  turnNumber,
  toolError,
  systemKind,
  fileChange,
  milestone,
  bashCard,
  exploration,
  language,
  assistantPosition,
  assistantStart,
  termWidth = process.stdout.columns || 80,
}: MessageItemProps) {
  if (!content && !fileChange && !milestone && !bashCard && !exploration) return null;

  const accent = isLightBackground() ? 'blue' : 'cyan';
  const showAssistantAnchor = assistantStart ?? (assistantPosition !== 'continued' && assistantPosition !== 'after-blank');

  return (
    <Box flexDirection="column">
      {role === 'user' && (
        <Box flexDirection="column">
          {ts !== undefined ? (
            <TurnDivider ts={ts} termWidth={termWidth} turnNumber={turnNumber} accent={accent} />
          ) : null}
          <Box flexDirection="column">
            {formatUserBlock(content, termWidth).map((line, i) => (
              <Text key={i}>
                <Text color={i === 0 ? accent : undefined} bold={i === 0}>{line.slice(0, 1)}</Text>
                <Text bold>{line.slice(1)}</Text>
              </Text>
            ))}
          </Box>
        </Box>
      )}
      {role === 'assistant' && (
        <TranscriptRows rows={assistantRows(content, termWidth, assistantPosition, showAssistantAnchor)} />
      )}
      {role === 'tool' && fileChange && (
        <FileChangeCard fileChange={fileChange} termWidth={termWidth} />
      )}
      {role === 'tool' && !fileChange && milestone && (
        <MilestoneLine milestone={milestone} termWidth={termWidth} />
      )}
      {role === 'tool' && !fileChange && !milestone && bashCard && (
        <BashCardView card={bashCard} termWidth={termWidth} language={language} />
      )}
      {role === 'tool' && !fileChange && !milestone && !bashCard && exploration && (
        <ExplorationLine summary={exploration} termWidth={termWidth} language={language} />
      )}
      {role === 'tool' && !fileChange && !milestone && !bashCard && !exploration && (
        <Box flexDirection="row">
          <Text dimColor>  ↳ </Text>
          <Text color={toolError ? 'red' : undefined} dimColor={!toolError}>
            {toolError ? content : compactToolLine(content)}
          </Text>
        </Box>
      )}
      {role === 'system' && <SystemMessageLines content={content} kind={systemKind ?? 'info'} />}
    </Box>
  );
});

const SYSTEM_MARKERS: Record<SystemMessageKind, string> = {
  info: 'ℹ',
  success: '✓',
  warning: '⚠',
  error: '✗',
};

function systemMessageColor(kind: SystemMessageKind): 'blue' | 'cyan' | 'green' | 'yellow' | 'red' {
  if (kind === 'info') return isLightBackground() ? 'blue' : 'cyan';
  if (kind === 'success') return 'green';
  if (kind === 'warning') return 'yellow';
  return 'red';
}

function SystemMessageLines({ content, kind }: { content: string; kind: SystemMessageKind }) {
  const marker = SYSTEM_MARKERS[kind];
  const color = systemMessageColor(kind);
  const continuationIndent = ' '.repeat(2 + displayWidth(marker) + 1);
  const lines = content.split('\n').filter(line => line.trim() !== '');

  return (
    <Box flexDirection="column">
      {lines.map((line, index) => (
        <Text key={index}>
          {index === 0 ? (
            <>{'  '}<Text color={color}>{marker}</Text>{' '}</>
          ) : continuationIndent}
          {renderImportantText(line)}
        </Text>
      ))}
    </Box>
  );
}

function MilestoneLine({ milestone, termWidth }: { milestone: MilestoneCard; termWidth: number }) {
  const maxWidth = Math.max(12, Math.floor(termWidth) - 4);
  const done = milestone.status === 'completed' || milestone.status === 'passed';
  const failed = milestone.status === 'failed';
  const marker = failed ? '✗' : done ? '✓' : '◆';
  const color = failed ? 'red' : done ? 'green' : isLightBackground() ? 'blue' : 'cyan';
  const suffix = milestone.details ? ` (${milestone.details})` : '';
  const body = truncateWidth(`${milestone.title}${suffix}`, maxWidth);
  return (
    <Box flexDirection="row">
      <Text color={color}>{marker}</Text>
      <Text> </Text>
      <Text bold={!done} color={failed ? 'red' : undefined}>
        {body}
      </Text>
    </Box>
  );
}

function BashCardView({ card, termWidth, language }: { card: BashCard; termWidth: number; language?: Lang }) {
  const lang = langOf(language);
  const ui = EXECUTION_UI[lang];
  const width = Math.max(16, Math.floor(termWidth) - 1);
  const dotColor = card.outcome === 'failed'
    ? 'red'
    : card.outcome === 'background'
      ? 'yellow'
      : isLightBackground() ? 'blue' : 'cyan';
  const elapsed = card.durationMs !== undefined ? ` · ${formatDuration(card.durationMs, lang)}` : '';
  const headerBudget = Math.max(10, width - 9 - displayWidth(elapsed));
  const cmdText = truncateWidth(card.command, headerBudget);
  const lineBudget = Math.max(10, width - 5);
  const outcomeIcon = card.outcome === 'failed' ? '✖ ' : card.outcome === 'background' ? '⏳ ' : '';

  return (
    <Box flexDirection="column">
      <Text>
        <Text color={dotColor}>⏺</Text>{' '}
        <Text bold>Bash</Text>
        <Text dimColor>({cmdText}){elapsed}</Text>
      </Text>
      {card.lines.map((line, index) => (
        <Box key={index} flexDirection="row">
          <Text dimColor>{index === 0 ? '  ⎿ ' : '    '}</Text>
          <Text
            color={card.outcome === 'failed' ? 'red' : card.outcome === 'background' && index === 0 ? 'yellow' : undefined}
            dimColor={card.outcome === 'done'}
          >
            {truncateWidth(`${index === 0 ? outcomeIcon : ''}${line}`, lineBudget)}
          </Text>
        </Box>
      ))}
      {card.extraLines ? (
        <Box flexDirection="row">
          <Text dimColor>    {truncateWidth(ui.moreLines(card.extraLines), lineBudget)}</Text>
        </Box>
      ) : null}
    </Box>
  );
}

function ExplorationLine({ summary, termWidth, language }: { summary: ExplorationSummary; termWidth: number; language?: Lang }) {
  const width = Math.max(12, Math.floor(termWidth) - 5);
  return (
    <Box flexDirection="row">
      <Text dimColor>  • {truncateWidth(formatExplorationSummary(summary, language), width)}</Text>
    </Box>
  );
}

/** 文件变更结果：工具动作、写入摘要和紧凑预览。 */
function FileChangeCard({ fileChange, termWidth }: { fileChange: FileChange; termWidth: number }) {
  const action = fileChange.kind === 'add' ? 'Write' : 'Update';
  const previewWidth = Math.min(FILE_CHANGE_PREVIEW_MAX_WIDTH, Math.max(1, Math.floor(termWidth) - 1));
  const lineCount = fileChange.lines.filter(line => line.kind !== 'truncated' && line.kind !== 'notice').length;
  const numberWidth = Math.max(1, ...fileChange.lines.flatMap(line =>
    [line.oldLine, line.newLine].filter((n): n is number => n !== null).map(n => String(n).length),
  ));
  const gutterWidth = numberWidth + 5;
  return (
    <Box flexDirection="column">
      <Text>
        <Text color="magenta">⏺</Text>{' '}
        <Text bold>{action}</Text>
        <Text dimColor>({truncateWidth(fileChange.path, FILE_CHANGE_PREVIEW_MAX_WIDTH)})</Text>
      </Text>
      <Text dimColor>
        {'  ⎿ '}{fileChange.kind === 'add' ? 'Wrote' : 'Updated'} {lineCount} {lineCount === 1 ? 'line' : 'lines'}
      </Text>
      {fileChange.lines.map((line, i) => {
        if (line.kind === 'truncated') {
          return <Box key={i} flexDirection="row"><Text dimColor>{' '.repeat(gutterWidth + 6)}{truncateWidth(line.text, Math.max(1, previewWidth - gutterWidth - 2))}</Text></Box>;
        }
        if (line.kind === 'notice') {
          return <Box key={i} flexDirection="row"><Text dimColor>    {truncateWidth(line.text, Math.max(1, previewWidth - 4))}</Text></Box>;
        }
        const lineNumber = line.kind === 'remove' ? line.oldLine : line.newLine;
        const number = lineNumber === null ? '?' : String(lineNumber);
        const marker = line.kind === 'remove' ? '-' : line.kind === 'add' ? '+' : ' ';
        const gutter = `    ${number.padStart(numberWidth)} `;
        return (
          <Box key={i} flexDirection="row">
            <Text dimColor>{gutter}</Text>
            <Text color={line.kind === 'remove' ? 'red' : line.kind === 'add' ? 'green' : undefined}>
              {marker} {truncateWidth(line.text, Math.max(1, previewWidth - gutterWidth - 2))}
            </Text>
          </Box>
        );
      })}
    </Box>
  );
}

interface DividerParts {
  left: string;
  label: string;
  right: string;
}

function formatDividerParts(ts: number, termWidth: number, turnNumber?: number): DividerParts {
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  // 宽度取 termWidth - 1：与用户消息同理，满宽行会让终端自动换行，
  // 多出一行幻影 → Ink 行计数错位（Windows/Wave 左移的成因之一）。
  const w = Math.max(1, Math.floor(termWidth) - 1);
  const stamp = `${mm}-${dd} ${hh}:${mi}`;
  const label = turnNumber !== undefined && turnNumber > 0 ? ` #${turnNumber} · ${stamp} ` : ` ${stamp} `;
  const labelWidth = displayWidth(label);
  if (w <= labelWidth + 2) {
    return { left: '', label: truncateWidth(label.trim(), w), right: '' };
  }
  const leftWidth = 2;
  const rightWidth = Math.max(0, w - leftWidth - labelWidth);
  return {
    left: '━'.repeat(leftWidth),
    label,
    right: '━'.repeat(rightWidth),
  };
}

function TurnDivider({ ts, termWidth, turnNumber, accent }: {
  ts: number;
  termWidth: number;
  turnNumber?: number;
  accent: 'blue' | 'cyan';
}) {
  const { left, label, right } = formatDividerParts(ts, termWidth, turnNumber);
  return (
    <Text>
      {left ? <Text color={accent} dimColor>{left}</Text> : null}
      <Text color={accent}>{label}</Text>
      {right ? <Text color={accent} dimColor>{right}</Text> : null}
    </Text>
  );
}

/** 轮次分隔线：━━ #N · MM-DD HH:mm ━━...（左对齐粗线，与正文虚线分隔线彻底区分） */
export function formatDivider(ts: number, termWidth: number, turnNumber?: number): string {
  const { left, label, right } = formatDividerParts(ts, termWidth, turnNumber);
  return left + label + right;
}

/** Wrap the full user message and align each continuation under its first row. */
export function formatUserBlock(content: string, termWidth: number): string[] {
  const prefix = termWidth >= 5 ? '❯ ' : '❯';
  const bodyWidth = Math.max(2, Math.floor(termWidth) - 1 - displayWidth(prefix));
  const safe = transcriptText(content.replace(/\r\n?/gu, '\n')).replace(/\t/gu, '    ');
  return safe.split('\n').flatMap(line => wrapPlainLine(line, bodyWidth))
    .map((line, index) => (index === 0 ? prefix : ' '.repeat(displayWidth(prefix))) + line);
}

/**
 * 工具行压缩 — 新行已是 formatter 产出的单行摘要（此处为 no-op）；
 * 兼容旧会话：resume 出的多行原始工具输出仍压缩为单行首行，避免一墙输出。
 */
function compactToolLine(content: string): string {
  const firstLine = content.split('\n').find(l => l.trim()) || '';
  return truncateWidth(firstLine, TOOL_SUMMARY_MAX_WIDTH);
}

const IMPORTANT_KEYWORDS = /\[(?:✓|✔|x|X)\]|\[→\]|\[\s\]|☑|☐|\b[A-Z]-\d+\b|\b(?:main|master)\b|\b(?:error|failure|failed|warning|caution|success|completed|critical|important)\b|全绿|错误|失败|警告|注意|成功|完成|重要|关键|风险|必须|禁止|\b[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+\b|\b[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\b|\bHTTP\/\d(?:\.\d)?\b|\bRFC\s+\d+\b/giu;

function renderImportantText(text: string): React.ReactNode {
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  for (const match of text.matchAll(IMPORTANT_KEYWORDS)) {
    const index = match.index ?? 0;
    if (index > lastIndex) nodes.push(text.slice(lastIndex, index));
    const word = match[0];
    const lower = word.toLowerCase();
    const pending = word === '[ ]' || word === '☐';
    const color = /^(?:\[✓\]|\[✔\]|\[x\]|\[X\]|☑)$/.test(word) || /^(?:success|completed|全绿|成功|完成)$/.test(lower)
      ? 'green'
      : word === '[→]'
        ? 'yellow'
        : /^(?:error|failure|failed)$/.test(lower) || /^(?:错误|失败|禁止)$/.test(word)
      ? 'red'
      : /^(?:warning|caution)$/.test(lower) || /^(?:警告|注意|风险|必须)$/.test(word)
        ? 'yellow'
        : 'cyan';
    nodes.push(<Text key={`keyword-${index}`} color={color} dimColor={pending}>{word}</Text>);
    lastIndex = index + word.length;
  }
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return nodes.length > 0 ? nodes : text;
}
