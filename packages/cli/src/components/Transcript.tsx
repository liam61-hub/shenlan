import { Box, Text } from 'ink';
import type { TranscriptPosition } from '../transcript-markdown.js';
import { layoutTranscript } from '../transcript-layout.js';
import { isLightBackground } from '../terminal-background.js';

export function assistantRows(source: string, termWidth: number, position: TranscriptPosition = 'start'): string[] {
  const indent = Math.min(4, Math.max(0, termWidth - 3));
  return layoutTranscript(source, termWidth - indent - 1, isLightBackground(), position)
    .map(row => row ? ' '.repeat(indent) + row : '');
}

export function TranscriptRows({ rows }: { rows: string[] }) {
  return (
    <Box flexDirection="column" flexShrink={0}>
      {rows.map((row, index) => row ? <Text key={index} wrap="truncate-end">{row}</Text> : <Box key={index} height={1} />)}
    </Box>
  );
}
