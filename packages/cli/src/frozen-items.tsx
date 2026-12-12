/** Append-only history written by Ink Static into native terminal scrollback. */
import type { ReactNode } from 'react';
import { Text, Box } from 'ink';
import type { Lang } from '@shenlan/core';
import type { AppState, HistoryRole } from './context.js';
import { StatusBar } from './components/StatusBar.js';
import { MessageItem } from './components/MessageItem.js';
import { formatDuration } from './i18n.js';

export function buildFrozenItems(state: AppState, version: string, termWidth = process.stdout.columns || 80, language?: Lang): ReactNode[] {
  const items: ReactNode[] = [
    <StatusBar key="header" version={version} />,
  ];
  let prevRole: HistoryRole | null = null;
  let userTurn = 0;
  for (const item of state.history) {
    if (item.role === 'tool-step' && item.toolStep) {
      if (prevRole === 'user') {
        items.push(<Box key={`${item.key}-gap`} height={1} />);
      }
      const { name, detail, outcome, durationMs, runs = 1 } = item.toolStep;
      const elapsed = formatDuration(durationMs, language);
      items.push(
        <Box key={item.key} flexDirection="row">
          <Text>  </Text>
          <Text color={outcome === 'done' ? 'green' : undefined}>
            {outcome === 'done' ? '✔' : '✖'}
          </Text>
          <Text> </Text>
          <Text bold>{name}</Text>
          {detail ? <Text dimColor> {detail}</Text> : null}
          <Text dimColor> ({elapsed}{runs > 1 ? ` ×${runs}` : ''})</Text>
        </Box>,
      );
      prevRole = item.role;
    } else if (item.role !== 'tool-step' && (item.content || item.fileChange || item.milestone || item.bashCard || item.exploration)) {
      const needsUserGap = item.role === 'user' && items.length > 1;
      const needsAfterUserGap = prevRole === 'user' && (item.role === 'assistant' || item.role === 'tool');
      const needsReplyGap = item.role === 'assistant' && (prevRole === 'tool' || prevRole === 'tool-step');
      if (needsUserGap || needsAfterUserGap || needsReplyGap) {
        items.push(<Box key={`${item.key}-gap`} height={1} />);
      }
      const turnNumber = item.role === 'user' ? ++userTurn : undefined;
      items.push(
        <MessageItem
          key={item.key}
          role={item.role}
          content={item.content}
          ts={item.ts}
          turnNumber={turnNumber}
          toolError={item.toolError}
          systemKind={item.systemKind}
          fileChange={item.fileChange}
          milestone={item.milestone}
          bashCard={item.bashCard}
          exploration={item.exploration}
          language={language}
          termWidth={termWidth}
          assistantPosition={item.assistantPosition}
          assistantStart={item.role === 'assistant' ? prevRole !== 'assistant' : undefined}
        />,
      );
      prevRole = item.role;
    } else {
      continue;
    }
  }
  return items;
}
