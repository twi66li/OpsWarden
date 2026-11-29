import type { ReactNode } from 'react';

export default function PageHero({title, description, icon, actions}: {
  title: string;
  description?: string;
  icon: ReactNode;
  actions?: ReactNode;
}) {
  return <header className="page-hero">
    <div className="page-hero-main">
      <span className="page-hero-icon" aria-hidden="true">{icon}</span>
      <div><h1>{title}</h1>{description && <p>{description}</p>}</div>
    </div>
    {actions && <div className="page-hero-actions">{actions}</div>}
  </header>;
}
