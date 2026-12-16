import type { ReactNode } from 'react';

// 页面顶栏标题（替代 PageHero）：宋体 h1 + 可选概况一句话 + 右侧操作，无卡片无渐变
export default function PageHeader({
  title,
  description,
  actions,
  meta,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  meta?: ReactNode;
  className?: string;
}) {
  return (
    <header className={`page-header ${className || ''}`.trim()}>
      <div className="page-header-main">
        <div className="page-header-title-row">
          <h1 className="page-header-title">{title}</h1>
          {meta && <div className="page-header-meta">{meta}</div>}
        </div>
        {description && <p className="page-header-desc">{description}</p>}
      </div>
      {actions && <div className="page-header-actions">{actions}</div>}
    </header>
  );
}
