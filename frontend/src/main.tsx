import { BrowserRouter } from 'react-router-dom';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { StyleProvider } from '@ant-design/cssinjs';
import { App as AntApp, ConfigProvider } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import App from './App';
import { isChunkLoadError } from './ErrorBoundary';
import { ThemeProvider, useThemeMode } from './themeMode';
import { buildAntdTheme } from './theme/antdTheme';
import './styles/index.css';

function RootApp() {
  const { mode } = useThemeMode();
  return (
    <StyleProvider layer>
      <ConfigProvider locale={zhCN} theme={buildAntdTheme(mode)} button={{ autoInsertSpace: false }}>
        <AntApp message={{ top: 68 }}>
          <BrowserRouter>
            <App />
          </BrowserRouter>
        </AntApp>
      </ConfigProvider>
    </StyleProvider>
  );
}

// 一个标签页对同一版本入口只自动刷新一次，后续失败交给页面错误边界。
window.addEventListener('vite:preloadError', event => {
  if (!isChunkLoadError((event as Event & { payload?: unknown }).payload)) return;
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
