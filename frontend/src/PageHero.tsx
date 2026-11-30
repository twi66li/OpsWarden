import type { ReactNode } from 'react';

// 统一页面标题行：标题 + 说明 + 右侧操作；icon 参数保留兼容旧调用，但不再渲染大图标块。
export default function PageHero({title, description, actions}: {
  title: string;
  description?: string;
  icon?: ReactNode;
  actions?: ReactNode;
}) {
  return <header className="page-hero">
    <div className="page-hero-main">
      <h1>{title}</h1>{description && <p>{description}</p>}
    </div>
    {actions && <div className="page-hero-actions">{actions}</div>}
  </header>;
}
