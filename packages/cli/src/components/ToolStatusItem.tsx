/**
 * 工具状态行 — spinner + 英文工具名 + 结果
 */
import { Text, Box, useAnimation } from 'ink';
import type { Lang } from '@shenlan/core';
import { Spinner } from './Spinner.js';
import type { ToolStatus } from '../context.js';
import { formatDuration } from '../i18n.js';
import { capLine } from '../streaming.js';
import { displayWidth } from '../markdown-utils.js';

interface ToolStatusItemProps {
  status: ToolStatus;
  language: Lang;
  termWidth?: number;
}

export function ToolStatusItem({ status, language, termWidth }: ToolStatusItemProps) {
  const running = status.state === 'running';
  useAnimation({ interval: 1000, isActive: running });

  const endTime = running ? Date.now() : status.endTime;
  const elapsed = endTime == null ? null : formatDuration(endTime - status.startTime, language);
  const elapsedText = elapsed ? ` (${elapsed})` : '';
  const isBash = status.name === 'Bash';
  const rawDetail = status.detail ? (isBash ? `(${status.detail})` : ` ${status.detail}`) : '';
  const maxDetailWidth = termWidth
    ? Math.max(8, Math.floor(termWidth) - 5 - displayWidth(status.name) - displayWidth(elapsedText))
    : undefined;
  const detailText = maxDetailWidth && rawDetail ? capLine(rawDetail, maxDetailWidth) : rawDetail;

  return (
    <Box>
      <Text>  </Text>
      {running ? (
        <Spinner />
      ) : status.state === 'done' ? (
        <Text color="green">✔</Text>
      ) : (
        <Text color="red">✖</Text>
      )}
      <Text> </Text>
      <Text bold>{status.name}</Text>
      {detailText ? (
        <Text dimColor>{detailText}</Text>
      ) : null}
      {elapsedText ? (
        <Text dimColor>{elapsedText}</Text>
      ) : null}
    </Box>
  );
}
