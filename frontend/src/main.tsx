import { BrowserRouter } from 'react-router-dom';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { App as AntApp, ConfigProvider, theme as antdTheme } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import App from './App';
import { isChunkLoadError } from './ErrorBoundary';
import { ThemeProvider, useThemeMode } from './themeMode';
import './styles.css';
import './workbench-v3.css';
import './operations-v21.css';

function buildOpsTheme(isDark: boolean) {
  return {
    algorithm: isDark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
    token: isDark
      ? {
          colorPrimary: '#2dd4bf',
          colorInfo: '#2dd4bf',
          colorSuccess: '#34d399',
          colorWarning: '#fbbf24',
          colorError: '#f87171',
          colorBgBase: '#0b1215',
          colorBgLayout: '#0b1215',
          colorBgContainer: '#101a1e',
          colorBgElevated: '#152227',
          colorText: '#e6f0f2',
          colorTextSecondary: '#94adb4',
          colorTextTertiary: '#68828a',
          colorBorder: '#243840',
          colorBorderSecondary: '#1c2d34',
          borderRadius: 8,
          controlHeight: 34,
          fontSize: 14,
          fontFamily: '"Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif',
          fontFamilyCode: '"Cascadia Mono", Consolas, "Microsoft YaHei", monospace',
        }
      : {
          colorPrimary: '#0d7368',
          colorInfo: '#0d7368',
          colorSuccess: '#16805a',
          colorWarning: '#b4690e',
          colorError: '#c53939',
          colorInfoBg: '#e6f4f2',
          colorInfoBorder: '#b2ddd6',
          colorSuccessBg: '#e7f5ee',
          colorSuccessBorder: '#bce2ce',
          colorWarningBg: '#fdf3e2',
          colorWarningBorder: '#efd6a8',
          colorErrorBg: '#fcebeb',
          colorErrorBorder: '#f2c0c0',
          colorBgBase: '#ffffff',
          colorBgLayout: '#f6f8fa',
          colorBgContainer: '#ffffff',
          colorBgElevated: '#ffffff',
          colorText: '#0f1f24',
          colorTextSecondary: '#4b6068',
          colorTextTertiary: '#70858d',
          colorBorder: '#d5dfe4',
          colorBorderSecondary: '#e5ecf0',
          borderRadius: 8,
          controlHeight: 34,
          fontSize: 14,
          fontFamily: '"Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif',
          fontFamilyCode: '"Cascadia Mono", Consolas, "Microsoft YaHei", monospace',
        },
    components: {
      Button: { fontWeight: 500, controlHeightSM: 28, borderRadius: 8, defaultShadow: 'none', primaryShadow: 'none', dangerShadow: 'none' },
      Input: { borderRadius: 8 },
      Select: { borderRadius: 8 },
      Card: { headerFontSize: 14, borderRadiusLG: 12 },
      Table: {
        headerBg: isDark ? '#0e171b' : '#f6f8fa',
        headerColor: isDark ? '#94adb4' : '#4b6068',
        cellPaddingBlock: 11,
      },
    },
  };
}

function RootApp() {
  const { mode } = useThemeMode();
  return (
    <ConfigProvider locale={zhCN} theme={buildOpsTheme(mode === 'dark')} button={{ autoInsertSpace: false }}>
      <AntApp message={{ top: 68 }}>
        <BrowserRouter>
          <App />
        </BrowserRouter>
      </AntApp>
    </ConfigProvider>
  );
}

// 一个标签页对同一版本入口只自动刷新一次，后续失败交给页面错误边界。
window.addEventListener('vite:preloadError', event => {
  if (!isChunkLoadError((event as Event & {payload?: unknown}).payload)) return;
  const key = `opspilot.preload-reload:${import.meta.url}`;
  try {
    if (sessionStorage.getItem(key)) return;
    sessionStorage.setItem(key, '1');
  } catch {
    return; // 存储不可用时交给错误边界，避免重复刷新。
  }
  event.preventDefault();
  window.location.reload();
});

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ThemeProvider>
      <RootApp />
    </ThemeProvider>
  </React.StrictMode>,
);
