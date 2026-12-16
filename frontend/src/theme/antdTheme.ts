import { theme as antdTheme, type ThemeConfig } from 'antd';
import { font, palette, radius, shadowOverlay, type ThemeMode } from './tokens';

// 从唯一变量源 tokens.ts 生成 antd 6 的主题配置（替代 main.tsx 里的 buildOpsTheme）
export function buildAntdTheme(mode: ThemeMode): ThemeConfig {
  const p = palette[mode];
  return {
    algorithm: mode === 'dark' ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
    token: {
      colorPrimary: p.accent,
      colorPrimaryHover: p['accent-hover'],
      colorLink: p.accent,
      colorLinkHover: p['accent-hover'],
      colorInfo: p.info,
      colorInfoBg: p['info-soft'],
      colorSuccess: p.ok,
      colorSuccessBg: p['ok-soft'],
      colorWarning: p.warn,
      colorWarningBg: p['warn-soft'],
      colorError: p.err,
      colorErrorBg: p['err-soft'],
      colorBgBase: p.paper,
      colorBgLayout: p.paper,
      colorBgContainer: p.sheet,
      colorBgElevated: p.sheet,
      colorBgMask: 'rgba(22,24,31,.32)',
      colorText: p.ink,
      colorTextSecondary: p['ink-2'],
      colorTextTertiary: p['ink-3'],
      colorBorder: p['rule-strong'],
      colorBorderSecondary: p.rule,
      borderRadius: radius.control,
      borderRadiusLG: radius.panel,
      borderRadiusSM: radius.tag,
      boxShadowSecondary: shadowOverlay[mode],
      controlHeight: 34,
      fontSize: 14,
      fontFamily: font.sans,
      fontFamilyCode: font.mono,
    },
    components: {
      Menu: {
        itemBg: 'transparent',
        subMenuItemBg: 'transparent',
        itemColor: p['ink-2'],
        itemSelectedBg: p.sheet,
        itemSelectedColor: p.ink,
        itemHoverBg: p.sheet,
        itemHoverColor: p.ink,
        itemBorderRadius: radius.control,
        itemHeight: 36,
      },
      Button: {
        fontWeight: 500,
        controlHeightSM: 28,
        borderRadius: radius.control,
        defaultShadow: 'none',
        primaryShadow: 'none',
        dangerShadow: 'none',
        primaryColor: p['on-accent'],
      },
      Input: {
        borderRadius: radius.control,
      },
      Select: {
        borderRadius: radius.control,
      },
      Card: {
        headerFontSize: 14,
        borderRadiusLG: radius.panel,
        boxShadowTertiary: 'none',
      },
      Table: {
        headerBg: p['paper-2'],
        headerColor: p['ink-3'],
        rowHoverBg: p['sheet-2'],
        borderColor: p.rule,
        cellPaddingBlock: 11,
      },
      Tabs: {
        inkBarColor: p.accent,
        itemSelectedColor: p.ink,
        itemHoverColor: p.accent,
      },
      Modal: {
        borderRadiusLG: radius.overlay,
        contentBg: p.sheet,
        headerBg: p.sheet,
      },
      Drawer: {
        borderRadiusLG: radius.overlay,
        colorBgElevated: p.sheet,
      },
      Tag: {
        borderRadiusSM: radius.tag,
      },
    },
  };
}
