import { createContext, useContext, useEffect, useId, useState, type ReactNode } from 'react';
import { Button } from 'antd';
import { applyCssVars } from './theme/applyCssVars';
import { palette, type ThemeMode } from './theme/tokens';

export type { ThemeMode };

const STORAGE_KEY = 'opspilot.theme';

interface ThemeContextValue {
  mode: ThemeMode;
  toggle: () => void;
}

const ThemeContext = createContext<ThemeContextValue>({ mode: 'light', toggle: () => {} });

function readInitialMode(): ThemeMode {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'dark' || saved === 'light') return saved;
  } catch {
    // 浏览器禁用存储时使用默认主题。
  }
  return 'light';
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [mode, setMode] = useState<ThemeMode>(readInitialMode);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', mode);
    document.documentElement.style.colorScheme = mode;
    applyCssVars(mode);
    let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'theme-color';
      document.head.appendChild(meta);
    }
    meta.content = palette[mode].paper;
  }, [mode]);

  const toggle = () =>
    setMode(prev => {
      const next: ThemeMode = prev === 'dark' ? 'light' : 'dark';
      try {
        localStorage.setItem(STORAGE_KEY, next);
      } catch {
        // 忽略存储写入限制
      }
      return next;
    });

  return <ThemeContext.Provider value={{ mode, toggle }}>{children}</ThemeContext.Provider>;
}

export function useThemeMode() {
  return useContext(ThemeContext);
}

export function BrandMark({ size = 28, mono = false }: { size?: number; mono?: boolean }) {
  const { mode } = useThemeMode();
  const maskId = `opsw-mark-${useId().replace(/:/g, '')}`;
  const highlightColor = mode === 'dark' ? 'var(--highlight-edge)' : 'var(--highlight)';
  return (
    <span className={`brand-logo ${mono ? 'is-mono' : ''}`} style={{ width: size, height: size }} aria-hidden="true">
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        <defs>
          <mask id={maskId}>
            <rect width="24" height="24" fill="white" />
            <path d="M2.8 13.4 21.2 9.2" stroke="black" strokeWidth={mono ? 4.2 : 4.4} strokeLinecap="round" />
          </mask>
        </defs>
        <path
          d="M5.5 2.5h13a1.5 1.5 0 0 1 1.5 1.5v17.5l-8-4.6-8 4.6V4a1.5 1.5 0 0 1 1.5-1.5Z"
          fill="currentColor"
          mask={`url(#${maskId})`}
        />
        {!mono && (
          <path d="M2.8 13.4 21.2 9.2" stroke={highlightColor} strokeWidth="3.2" strokeLinecap="round" />
        )}
      </svg>
    </span>
  );
}

export function BrandWordmark({
  size = 24,
  subtitle,
  mono = false,
}: {
  size?: number;
  subtitle?: string;
  mono?: boolean;
}) {
  return (
    <span className="brand-wordmark">
      <BrandMark size={size} mono={mono} />
      <span className="brand-wordmark-text">
        <strong className="brand-wordmark-name">OpsWarden</strong>
        {subtitle && <span className="brand-wordmark-sub">{subtitle}</span>}
      </span>
    </span>
  );
}

export function ThemeToggleButton({ compact = false }: { compact?: boolean }) {
  const { mode, toggle } = useThemeMode();
  const isDark = mode === 'dark';
  const label = isDark ? '切换为浅色模式' : '切换为深色模式';
  return (
    <Button
      type={compact ? 'text' : 'default'}
      size={compact ? 'middle' : 'small'}
      className={`theme-toggle-btn ${compact ? 'compact' : ''}`}
      aria-label={label}
      title={label}
      onClick={toggle}
      icon={
        isDark ? (
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="4" />
            <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
          </svg>
        ) : (
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
          </svg>
        )
      }
    >
      {!compact && (isDark ? '浅色模式' : '深色模式')}
    </Button>
  );
}
