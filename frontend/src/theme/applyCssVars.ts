import { font, motion, palette, radius, shadowOverlay, space, type ThemeMode } from './tokens';

// 把 tokens 同步写入根元素 CSS 变量，与 data-theme 切换保持一致
export function applyCssVars(mode: ThemeMode) {
  const root = document.documentElement.style;
  for (const [k, v] of Object.entries(palette[mode])) {
    root.setProperty(`--${k}`, v);
  }
  root.setProperty('--shadow-overlay', shadowOverlay[mode]);
  root.setProperty('--font-serif', font.serif);
  root.setProperty('--font-sans', font.sans);
  root.setProperty('--font-mono', font.mono);
  root.setProperty('--mono', font.mono);
  for (const [k, v] of Object.entries(radius)) {
    root.setProperty(`--r-${k}`, `${v}px`);
  }
  for (const [k, v] of Object.entries(space)) {
    root.setProperty(`--space-${k}`, v);
  }
  for (const [k, v] of Object.entries(motion)) {
    root.setProperty(`--${k}`, v);
  }
}
