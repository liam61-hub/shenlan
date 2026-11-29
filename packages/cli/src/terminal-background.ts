/**
 * 终端背景色探测 — 向终端发 OSC 11 查询（`ESC ] 11 ; ? BEL`），按回复的
 * RGB 相对亮度判断浅色/深色背景，供标题等固定配色在浅色终端下切换调色板。
 *
 * 失败兜底策略：非 TTY、终端不回复、超时一律按深色处理（保持历史行为）。
 * 手动覆盖：环境变量 `SHENLAN_TERMINAL_BACKGROUND=light|dark` 优先于探测结果。
 */

let lightBackground = false;

/** 手动/测试写入探测结果（不触发探测本身） */
export function setLightBackground(value: boolean): void {
  lightBackground = value;
}

/** 当前是否浅色背景：环境变量覆盖 > 探测结果（默认深色） */
export function isLightBackground(): boolean {
  const override = process.env.SHENLAN_TERMINAL_BACKGROUND?.toLowerCase();
  if (override === 'light') return true;
  if (override === 'dark') return false;
  return lightBackground;
}

/**
 * 解析 OSC 11 回复（`ESC ] 11 ; rgb:RRRR/GGGG/BBBB ST|BEL`），提取 0-255 分量。
 * 分量按 xterm 惯例右填充：短于 4 位时重复末位（`f` → `ffff`，`fff` → `ffff`）。
 */
export function parseOsc11Reply(chunk: string): { r: number; g: number; b: number } | null {
  const match = chunk.match(
    /\x1b\]11;rgb:([0-9a-fA-F]{1,4})\/([0-9a-fA-F]{1,4})\/([0-9a-fA-F]{1,4})(?:\x1b\\|\x07)/,
  );
  if (!match) return null;
  const scale = (hex: string): number => {
    const padded = hex.padEnd(4, hex.at(-1)!);
    return Math.round(parseInt(padded, 16) / 257);
  };
  return { r: scale(match[1]!), g: scale(match[2]!), b: scale(match[3]!) };
}

/** sRGB 相对亮度 > 0.5 判为浅色背景（分量 0-255） */
export function isLightRgb({ r, g, b }: { r: number; g: number; b: number }): boolean {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 127.5;
}

const OSC11_QUERY = '\x1b]11;?\x07';

/**
 * 探测终端背景色：stdout 写 OSC 11 请求，短时监听 stdin 回复。
 * 必须在 Ink render 之前调用（Ink 挂载后才接管 stdin 监听，此时无竞争方）。
 * 超时/无回复/非 TTY → false（深色兜底）。
 */
export function detectLightBackground(timeoutMs = 250): Promise<boolean> {
  return new Promise((resolve) => {
    if (!process.stdout.isTTY || !process.stdin.isTTY) {
      resolve(false);
      return;
    }
    const override = process.env.SHENLAN_TERMINAL_BACKGROUND?.toLowerCase();
    if (override === 'light' || override === 'dark') {
      resolve(override === 'light');
      return;
    }

    let settled = false;
    let buffer = '';
    let timer: ReturnType<typeof setTimeout>;
    const settle = (light: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off('data', onData);
      resolve(light);
    };
    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString('utf8');
      const rgb = parseOsc11Reply(buffer);
      if (rgb) settle(isLightRgb(rgb));
    };
    timer = setTimeout(() => settle(false), timeoutMs);

    try {
      process.stdin.setRawMode(true);
    } catch {
      // stdin 非 TTY 等场景：上游 isTTY 守卫已拦截，此处兜底
    }
    process.stdin.resume();
    process.stdin.on('data', onData);
    try {
      process.stdout.write(OSC11_QUERY);
    } catch {
      settle(false);
    }
  });
}
