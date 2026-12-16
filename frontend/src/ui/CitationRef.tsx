// 正文内证据引用上标 [E1]：点击后滚动到对应 EvidenceMark 并闪烁 600ms
export default function CitationRef({
  id,
  label,
  onJump,
}: {
  id: string;
  label?: string;
  onJump?: (id: string) => void;
}) {
  const text = label || id;

  function handleClick() {
    const safeId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id.replace(/"/g, '\\"');
    const target = document.querySelector<HTMLElement>(`[data-evidence-id="${safeId}"]`);
    if (target) {
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      target.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'center' });
      if (!reduced) {
        target.classList.remove('is-flash');
        // 触发一次回流以允许连续点击重复闪烁
        void target.offsetWidth;
        target.classList.add('is-flash');
        window.setTimeout(() => target.classList.remove('is-flash'), 650);
      }
    }
    onJump?.(id);
  }

  return (
    <sup className="citation-sup">
      <button
        type="button"
        className="citation-ref"
        onClick={handleClick}
        aria-label={`定位到证据 ${text}`}
        title={`点击查看证据 ${text}`}
      >
        [{text}]
      </button>
    </sup>
  );
}
