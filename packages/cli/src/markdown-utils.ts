import stringWidth from 'string-width';

export const graphemes = new Intl.Segmenter();
export const displayWidth = stringWidth;

/** 数学公式：去掉 $$/$ 定界符，常用 LaTeX 命令转 Unicode */
export function mathToUnicode(tex: string): string {
  let s = tex.trim();
  // 去掉块级/行内定界符
  s = s.replace(/^\$\$?/, '').replace(/\$\$?$/, '').trim();

  // 带花括号的结构
  s = s.replace(/\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, (_m, a: string, b: string) => `(${a}/${b})`);
  s = s.replace(/\\frac\s+([^\s\\{}]+)\s+([^\s\\{}]+)/g, (_m, a: string, b: string) => `(${a}/${b})`);
  s = s.replace(/\\sqrt\s*\{([^{}]*)\}/g, (_m, x: string) => `√(${x})`);
  s = s.replace(
    /\\(?:text|mathrm|mathbf|mathit|operatorname|mathbb|mathcal|mathscr|mathfrak|mathsf|boldsymbol|bm)\s*\{([^{}]*)\}/g,
    (_m, x: string) => x,
  );
  s = s.replace(/\\(?:hat|bar|tilde|vec|dot|ddot)\s*\{([^{}]*)\}/g, (_m, x: string) => x);
  s = s.replace(/\\(?:hat|bar|tilde|vec)\s+([a-zA-Z])/g, (_m, x: string) => x);

  // 括号与定界符
  s = s.replace(/\\(?:left|right|big|Big|bigg|Bigg)\b/g, '');
  s = s.replace(/\\\{/g, '{').replace(/\\\}/g, '}').replace(/\\\|/g, '|').replace(/\\_/g, '_').replace(/\\%/g, '%');

  // 空白控制
  s = s.replace(/\\(?:,|:|;|!|quad|qquad|enspace)/g, ' ');

  // 常用符号
  const SYMBOLS: Array<[RegExp, string]> = [
    [/\\sum/g, '∑'], [/\\prod/g, '∏'], [/\\int/g, '∫'], [/\\iint/g, '∬'],
    [/\\infty/g, '∞'], [/\\cdot/g, '·'], [/\\times/g, '×'], [/\\pm/g, '±'],
    [/\\leq/g, '≤'], [/\\geq/g, '≥'], [/\\neq/g, '≠'], [/\\approx/g, '≈'],
    [/\\rightarrow/g, '→'], [/\\Rightarrow/g, '⇒'], [/\\leftarrow/g, '←'],
    [/\\Leftarrow/g, '⇐'], [/\\leftrightarrow/g, '↔'], [/\\Leftrightarrow/g, '⇔'],
    [/\\mapsto/g, '↦'], [/\\to\b/g, '→'], [/\\lvert/g, '|'], [/\\rvert/g, '|'],
    [/\\dots/g, '…'], [/\\ldots/g, '…'], [/\\cdots/g, '⋯'],
    [/\\forall/g, '∀'], [/\\exists/g, '∃'], [/\\in\b/g, '∈'], [/\\notin/g, '∉'],
    [/\\subset/g, '⊂'], [/\\subseteq/g, '⊆'], [/\\cup/g, '∪'], [/\\cap/g, '∩'],
    [/\\nabla/g, '∇'], [/\\partial/g, '∂'], [/\\sqrt/g, '√'], [/\\angle/g, '∠'],
    [/\\degree/g, '°'], [/\\circ/g, '∘'],
    [/\\pi/g, 'π'], [/\\theta/g, 'θ'], [/\\omega/g, 'ω'], [/\\alpha/g, 'α'],
    [/\\beta/g, 'β'], [/\\gamma/g, 'γ'], [/\\delta/g, 'δ'], [/\\lambda/g, 'λ'],
    [/\\mu/g, 'μ'], [/\\sigma/g, 'σ'], [/\\phi/g, 'φ'], [/\\epsilon/g, 'ε'],
    [/\\eta/g, 'η'], [/\\tau/g, 'τ'], [/\\xi/g, 'ξ'], [/\\zeta/g, 'ζ'],
    [/\\Gamma/g, 'Γ'], [/\\Delta/g, 'Δ'], [/\\Theta/g, 'Θ'], [/\\Lambda/g, 'Λ'],
    [/\\Sigma/g, 'Σ'], [/\\Phi/g, 'Φ'], [/\\Omega/g, 'Ω'],
  ];
  for (const [re, sym] of SYMBOLS) s = s.replace(re, sym);

  // 剩余未知命令：去掉反斜杠保留单词（\sin → sin）
  s = s.replace(/\\([a-zA-Z]+)/g, (_m, name: string) => name);
  // 规整连续空格（控制符号转换后可能产生多余空格）
  s = s.replace(/ {2,}/g, ' ');
  return s;
}
