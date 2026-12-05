/**
 * StatusBar — Claude Code 风格的头部（村民头 logo）
 *
 *   ╷╷╷╷╷╷   SHENLAN v0.4.90
 *   █•██•█   deepseek-v4-flash · NORMAL · master
 *   ▘▘  ▝▝   /Users/edy/work/code/shenlan
 *
 * 画法沿用 Claude Code CLI（v2.1.272，PTY 抓帧比对）：
 *  - **实心块 = 背景色涂空格**（`backgroundColor`），**不用 `█`/`▐`/`▌` 任何整块字形**
 *    —— 这正是旧版村民头「方块字形缺失 → 整张脸空心」的根因所在；
 *  - 眼睛是圆点 `•`（原村民头同款、已验证可渲染），画在实心脸上；深色终端走默认前景，
 *    浅色终端用白色前景，确保与青蓝色脸部背景有对比；**不用格子挖洞**（挖洞会露出方形的底，很难看）；
 *  - 发用 `╷`（U+2577 竖线**下半段**，长度只有 `│` 的一半、下端仍接住脸）。
 *  - 浅色终端用固定青蓝色（#007f96），避免 ANSI 蓝色受终端调色板影响显得过亮；深色终端保留原村民青。
 *
 * The three logo rows use eight columns and a one-column gutter.
 */
import { Text, Box } from 'ink';
import type { ReactNode } from 'react';
import { useContext, useMemo } from 'react';
import { execSync } from 'node:child_process';
import { AppContext } from '../context.js';
import { modeLabel } from '../mode.js';
import { capLine } from '../streaming.js';
import { displayWidth } from '../markdown-utils.js';
import { isLightBackground } from '../terminal-background.js';

type LogoColor = 'cyan' | '#007f96';
/** 深色终端保留原村民青；浅色终端使用不刺眼且对比清晰的青蓝色 */
const DARK_LOGO_COLOR: LogoColor = 'cyan';
const LIGHT_LOGO_COLOR: LogoColor = '#007f96';
const LOGO_WIDTH = 8;
const LOGO_GUTTER = 1;
const LOGO_HEIGHT = 3;

/** 实心块：n 个空格加背景色（不依赖任何字形） */
function Block({ n, color }: { n: number; color: LogoColor }) {
  return <Text backgroundColor={color}>{' '.repeat(n)}</Text>;
}

/** 发与腿使用随终端背景切换的轮廓色。 */
function Corners({ s, color }: { s: string; color: LogoColor }) {
  return <Text color={color}>{s}</Text>;
}

/**
 * 眼睛：圆点 `•`（原村民头同款、终端已验证可渲染），画在实心脸上。
 * 深色终端走默认前景；浅色终端改用白色，确保与蓝色背景有对比。
 */
function Eye({ backgroundColor, color }: { backgroundColor: LogoColor; color?: 'white' }) {
  return <Text color={color} backgroundColor={backgroundColor}>•</Text>;
}

/**
 * 村民头 logo，3 行 × 8 列（含左右留白）：短发、一行脸、腿。
 *   row0  发  ：6 个 `╷` 竖线（半长）
 *   row1  脸  ：实心 + 两颗圆点眼睛
 *   row2  腿  ：左右各一组 `▘▘` / `▝▝`
 *
 * 发为什么用 `╷`：`│`（U+2502）是**整格高**的竖线，显得头发太长；`╷`（U+2577
 * 「下」半线）只填格子**下半段**，长度恰为一半，且下端仍落在格底、接住下一行的脸，
 * 观感是"贴着脑袋的短发"。它同样位于格子水平正中，8 个并排仍居中对称、与脸左右对齐。
 * （若要头发离头悬空半格、上半段有发梢，则改用上半线 `╵` U+2575。）
 */
function LogoRow({ index, color, eyeColor }: {
  index: number;
  color: LogoColor;
  eyeColor?: 'white';
}) {
  switch (index) {
    case 0: // 发：6 根半长竖线（╷ = 只占下半格，长度减半、下端接脸）
      return (
        <Text>
          {' '}
          <Corners s="╷╷╷╷╷╷" color={color} />
          {' '}
        </Text>
      );
    case 1: // 脸 + 两颗圆点眼睛（眼睛上移到这一行）
      return (
        <Text>
          {' '}
          <Block n={1} color={color} />
          <Eye backgroundColor={color} color={eyeColor} />
          <Block n={2} color={color} />
          <Eye backgroundColor={color} color={eyeColor} />
          <Block n={1} color={color} />
          {' '}
        </Text>
      );
    case 2: // 两条腿：保留原有角字形并居中到 8 列宽
      return (
        <Text>
          {' '}
          <Corners s="▘▘" color={color} />
          {'  '}
          <Corners s="▝▝" color={color} />
          {' '}
        </Text>
      );
    default:
      return null;
  }
}

function gitBranch(): string {
  try {
    return execSync('git branch --show-current', {
      encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch { return ''; }
}

export function StatusBar({ version }: { version: string }) {
  const { model, mode, termWidth } = useContext(AppContext);
  const cwd = process.cwd();
  const branch = useMemo(() => gitBranch(), []);
  const lightBackground = isLightBackground();
  const logoColor = lightBackground ? LIGHT_LOGO_COLOR : DARK_LOGO_COLOR;
  const eyeColor = lightBackground ? 'white' : undefined;

  const modeColor =
    mode === 'plan' ? 'yellow' : mode === 'bypassPermissions' ? 'red' : 'green';
  const modeShort = modeLabel(mode);

  // Reserve the terminal's final column, including the logo and its gutter.
  const rowWidth = Math.max(0, termWidth - 1);
  const showLogo = rowWidth > LOGO_WIDTH + LOGO_GUTTER;
  const infoWidth = rowWidth - (showLogo ? LOGO_WIDTH + LOGO_GUTTER : 0);
  const brand = capLine('SHENLAN', infoWidth);
  const versionText = capLine(` v${version}`, infoWidth - displayWidth(brand));
  const modelText = capLine(model, infoWidth);
  const modeText = capLine(` · ${modeShort}`, infoWidth - displayWidth(modelText));
  const branchText = branch
    ? capLine(` · ${branch}`, infoWidth - displayWidth(modelText + modeText))
    : '';

  // 3 行信息：品牌 / 状态（模型 · 模式 · 分支）/ 路径
  const infoLines: ReactNode[] = [
    <>
      <Text bold>{brand}</Text>
      <Text dimColor>{versionText}</Text>
    </>,
    <>
      <Text>{modelText}</Text>
      <Text color={modeColor}>{modeText}</Text>
      <Text dimColor>{branchText}</Text>
    </>,
    <Text dimColor>{capLine(cwd, infoWidth)}</Text>,
  ];
  const rowCount = showLogo ? LOGO_HEIGHT : infoLines.length;

  return (
    <Box flexDirection="column">
      {/* 顶部留白：与上方终端内容（命令行/提示符）隔开 */}
      <Box height={1} />
      {Array.from({ length: rowCount }, (_, i) => i).map(i => (
        <Box key={i} flexDirection="row" alignItems="center">
          {showLogo && (
            <Box width={LOGO_WIDTH} marginRight={LOGO_GUTTER} flexShrink={0}>
              <LogoRow index={i} color={logoColor} eyeColor={eyeColor} />
            </Box>
          )}
          {infoLines[i] && (
            <Box width={infoWidth} height={1} overflow="hidden">
              <Text wrap="truncate-end">{infoLines[i]}</Text>
            </Box>
          )}
        </Box>
      ))}
    </Box>
  );
}
