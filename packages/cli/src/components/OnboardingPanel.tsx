/**
 * 首次引导面板 — 对齐 Codex / Claude Code 首次运行体验
 *
 * 三步入场（模态，Esc 可跳过，之后随时 /keys 再配）：
 *   welcome：欢迎 + 一句话说明（密钥仅存本地）
 *   keys：复用 /keys 密钥面板（第 1 步：配置 API Key，保存后进入 tips）
 *   tips：一次性快速上手（/model /goal /security /keys /help）
 *
 * 完成/跳过时由 InputBox 持久化 onboarding.done 到全局配置（0600），
 * 后续启动不再自动弹出。
 */
import { Box, Text } from 'ink';
import { useContext } from 'react';
import { AppContext } from '../context.js';
import type { KeysPanelState, OnboardingState } from '../context.js';
import { KeysPanelView } from './KeysPanel.js';
import { providerDef } from '../keys.js';
import { capLine } from '../streaming.js';
import { ONBOARDING_UI, langOf } from '../i18n.js';

export function OnboardingPanelView({ onboarding, keysPanel }: {
  onboarding: OnboardingState;
  keysPanel: KeysPanelState | null;
}) {
  const { config, termHeight, termWidth } = useContext(AppContext);
  const ui = ONBOARDING_UI[langOf(config.language)];
  const maxRows = Math.max(1, termHeight - 1);
  const maxWidth = Math.max(8, termWidth - 2);

  if (onboarding.step === 'keys' && keysPanel) {
    // 复用 /keys 面板，顶部加步骤引导行
    return (
      <Box flexDirection="column" maxHeight={maxRows} overflow="hidden" flexShrink={0}>
        <Text bold color="cyan">  {ui.stepOne}</Text>
        <Text dimColor>  {ui.keySubtitle}</Text>
        <Box height={1} />
        <KeysPanelView panel={keysPanel} />
      </Box>
    );
  }

  if (onboarding.step === 'tips') {
    const saved = onboarding.saved;
    const providerName = saved ? providerDef(saved.provider)?.name ?? saved.provider : '';
    const savedText = ui.setupComplete(providerName, saved?.masked ?? '');
    return (
      <Box flexDirection="column" maxHeight={maxRows} overflow="hidden" flexShrink={0}>
        <Text bold color="green">  {savedText}</Text>
        <Box height={1} />
        <Text dimColor>  {ui.quickStart}</Text>
        <Text>  {ui.modelTip}</Text>
        <Text>  {ui.goalTip}</Text>
        <Text>  {ui.securityTip}</Text>
        <Text>  {ui.keysTip}</Text>
        <Text>  {ui.helpTip}</Text>
        <Box height={1} />
        <Text dimColor>  {ui.begin}</Text>
      </Box>
    );
  }

  // welcome
  return (
    <Box flexDirection="column" maxHeight={maxRows} overflow="hidden" flexShrink={0}>
      <Text bold color="cyan">  {ui.welcome}</Text>
      <Box height={1} />
      <Text>  {ui.description}</Text>
      <Box height={1} />
      <Text dimColor>  {ui.configureKey}</Text>
      <Text dimColor>  · {ui.providers}</Text>
      <Text dimColor>  · {ui.envPriority}</Text>
      <Box height={1} />
      <Text>  {ui.startOrSkip}</Text>
      <Box height={1} />
      <Text dimColor>  {capLine(ui.tagline, maxWidth)}</Text>
    </Box>
  );
}
