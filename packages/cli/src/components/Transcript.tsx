import chalk from 'chalk';
import { Box, Text } from 'ink';
import type { TranscriptPosition } from '../transcript-markdown.js';
import { layoutTranscript } from '../transcript-layout.js';
import { isLightBackground } from '../terminal-background.js';

export function assistantRows(
  source: string,
  termWidth: number,
  position: TranscriptPosition = 'start',
  showAnchor = false,
): string[] {
  const indent = Math.min(2, Math.max(0, termWidth - 3));
  const anchor = showAnchor && indent >= 2 ? `${chalk.green('✦')} ` : null;
  let anchored = false;
  return layoutTranscript(source, termWidth - indent - 1, isLightBackground(), position)
    .map((row) => {
      if (!row) return '';
      if (anchor && !anchored) {
        anchored = true;
        return anchor + row;
      }
      return ' '.repeat(indent) + row;
    });
}

export function TranscriptRows({ rows }: { rows: string[] }) {
  return (
    <Box flexDirection="column" flexShrink={0}>
      {rows.map((row, index) => row ? <Text key={index} wrap="truncate-end">{row}</Text> : <Box key={index} height={1} />)}
    </Box>
  );
}
