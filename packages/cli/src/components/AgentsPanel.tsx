import { useEffect, useState } from 'react';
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
  const hasRunning = tasks.some(task => task.status === 'running');
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!hasRunning) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasRunning]);
  return (
    <Box flexDirection="column">
      {agentPanelLines(tasks, language, width, rows, offset, now).map((line, index) => (
        <Text key={index} bold={index === 0} wrap="truncate-end">{line}</Text>
      ))}
    </Box>
  );
}
