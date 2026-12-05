import { Box, Text } from 'ink';
import type { AgentTaskSnapshot, Lang } from '@shenlan/core';
import { agentPanelLines } from '../agents-panel.js';

interface AgentsPanelProps {
  tasks: AgentTaskSnapshot[];
  language: Lang;
  width: number;
  rows: number;
  offset: number;
}

export function AgentsPanel({ tasks, language, width, rows, offset }: AgentsPanelProps) {
  return (
    <Box flexDirection="column">
      {agentPanelLines(tasks, language, width, rows, offset).map((line, index) => (
        <Text key={index} bold={index === 0} wrap="truncate-end">{line}</Text>
      ))}
    </Box>
  );
}
