// 唯一设计变量来源（方案第 3.2～3.4 节与 8.2 节「案卷」规范）

export type ThemeMode = 'light' | 'dark';

export const palette = {
  light: {
    paper: '#F6F7F9',
    'paper-2': '#EEF0F4',
    sheet: '#FFFFFF',
    'sheet-2': '#F9FAFB',
    ink: '#16181F',
    'ink-2': '#4A505E',
    'ink-3': '#6B7280',
    rule: '#E3E6EC',
    'rule-strong': '#C9CED8',
    accent: '#2742C9',
    'accent-hover': '#1F35A8',
    'accent-soft': '#E9EDFB',
    'accent-line': '#BCC7F2',
    'on-accent': '#FFFFFF',
    highlight: '#FFE58A',
    'highlight-edge': '#F5C842',
    ok: '#18794C',
    'ok-soft': '#E7F3EC',
    warn: '#9A5B00',
    'warn-soft': '#FBF0DD',
    err: '#C8322B',
    'err-soft': '#FBE8E6',
    info: '#42617D',
    'info-soft': '#EAF0F5',
    'chart-1': '#2742C9',
    'chart-2': '#B45AA0',
    'chart-3': '#6B7280',
  },
  dark: {
    paper: '#101217',
    'paper-2': '#0B0D11',
    sheet: '#171A21',
    'sheet-2': '#1E222B',
    ink: '#E8EAF0',
    'ink-2': '#A9AFBC',
    'ink-3': '#7D8494',
    rule: '#262B35',
    'rule-strong': '#353B48',
    accent: '#8FA2FF',
    'accent-hover': '#A9B8FF',
    'accent-soft': 'rgba(143,162,255,.14)',
    'accent-line': 'rgba(143,162,255,.35)',
    'on-accent': '#0B1033',
    highlight: 'rgba(255,214,90,.24)',
    'highlight-edge': '#E8C547',
    ok: '#4CC38A',
    'ok-soft': 'rgba(76,195,138,.14)',
    warn: '#E5A23A',
    'warn-soft': 'rgba(229,162,58,.14)',
    err: '#F2706A',
    'err-soft': 'rgba(242,112,106,.14)',
    info: '#8FB0CF',
    'info-soft': 'rgba(143,176,207,.14)',
    'chart-1': '#8FA2FF',
    'chart-2': '#D98AC4',
    'chart-3': '#7D8494',
  },
} as const;

export const radius = {
  tag: 4,
  control: 6,
  panel: 10,
  overlay: 14,
} as const;

export const space = {
  1: '4px',
  2: '8px',
  3: '12px',
  4: '16px',
  5: '24px',
  6: '32px',
  7: '48px',
} as const;

export const font = {
  serif: '"Noto Serif SC", "Songti SC", serif',
  sans: '-apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif',
  mono: '"JetBrains Mono", "Cascadia Mono", Consolas, monospace',
} as const;

export const shadowOverlay: Record<ThemeMode, string> = {
  light: '0 12px 32px rgba(22,24,31,.12), 0 2px 6px rgba(22,24,31,.06)',
  dark: '0 12px 32px rgba(0,0,0,.5)',
};

export const motion = {
  ease: 'cubic-bezier(.2,.7,.2,1)',
  'dur-fast': '120ms',
  'dur-base': '200ms',
} as const;
