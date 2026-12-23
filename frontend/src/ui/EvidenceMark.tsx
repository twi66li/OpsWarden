import type { ReactNode } from 'react';

// 荧光笔证据高亮：前 3 处首次渲染可从左到右划出；支持被 CitationRef 定位闪烁
export default function EvidenceMark({
  id,
  children,
  animateIndex,
  className,
}: {
  id?: string;
  children: ReactNode;
  animateIndex?: number;
  className?: string;
}) {
  const shouldSweep = typeof animateIndex === 'number' && animateIndex >= 0 && animateIndex < 3;
  const sweepClass = shouldSweep ? `is-sweep is-sweep-${animateIndex}` : '';
  return (
    <mark
      data-evidence-id={id}
      className={`ev-mark ${sweepClass} ${className || ''}`.trim()}
    >
      {children}
    </mark>
  );
}
