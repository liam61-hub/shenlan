/** Append-only history written by Ink Static into native terminal scrollback. */
import type { ReactNode } from 'react';
import { Text, Box } from 'ink';
import type { AppState } from './context.js';
import { StatusBar } from './components/StatusBar.js';
import { MessageItem } from './components/MessageItem.js';
export function buildFrozenItems(state: AppState, version: string, termWidth = process.stdout.columns || 80): ReactNode[] {
  const items: ReactNode[] = [
    <StatusBar key="header" version={version} />,
  ];
  for (const item of state.history) {
    if (item.role === 'user' && items.length > 1) items.push(<Box key={`${item.key}-gap`} height={1} />);
    if (item.role === 'tool-step' && item.toolStep) {
      const { name, detail, outcome, durationMs, runs = 1 } = item.toolStep;
      const elapsed = `${(durationMs / 1000).toFixed(1)}s`;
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
    } else if (item.role !== 'tool-step' && item.content) {
      items.push(
        <MessageItem
          key={item.key}
          role={item.role}
          content={item.content}
          ts={item.ts}
          toolError={item.toolError}
          systemKind={item.systemKind}
          fileChange={item.fileChange}
          termWidth={termWidth}
          assistantPosition={item.assistantPosition}
        />,
      );
    } else {
      continue;
    }
  }
  return items;
}
