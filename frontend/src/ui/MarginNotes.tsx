import type { ReactNode } from 'react';

export interface MarginNoteItem {
  id: string;
  title?: string;
  content: ReactNode;
  source?: {
    label: string;
    onClick?: () => void;
  };
}

function NoteList({ notes }: { notes: MarginNoteItem[] }) {
  return (
    <div className="margin-notes-list">
      {notes.map(note => (
        <article key={note.id} className="margin-note">
          {note.title && <h4 className="margin-note-title">{note.title}</h4>}
          <div className="margin-note-body">{note.content}</div>
          {note.source && (
            <div className="margin-note-source">
              {note.source.onClick ? (
                <button type="button" className="margin-note-link" onClick={note.source.onClick}>
                  来源：{note.source.label}
                </button>
              ) : (
                <span>来源：{note.source.label}</span>
              )}
            </div>
          )}
        </article>
      ))}
    </div>
  );
}

// 页边批注：>= 1280px 渲染于正文右侧 240px 独立栏；< 1280px 自动收进正文下方可展开“推理说明”
export default function MarginNotes({
  notes,
  children,
  collapseLabel = '推理说明',
  className,
}: {
  notes: MarginNoteItem[];
  children?: ReactNode;
  collapseLabel?: string;
  className?: string;
}) {
  if (!children) {
    if (!notes.length) return null;
    return (
      <aside className={`margin-notes-rail is-standalone ${className || ''}`.trim()} aria-label={collapseLabel}>
        <NoteList notes={notes} />
      </aside>
    );
  }

  return (
    <div className={`margin-notes-layout ${notes.length ? 'has-notes' : ''} ${className || ''}`.trim()}>
      <div className="margin-notes-main">
        {children}
        {!!notes.length && (
          <details className="margin-notes-inline">
            <summary>{collapseLabel}（{notes.length}）</summary>
            <NoteList notes={notes} />
          </details>
        )}
      </div>
      {!!notes.length && (
        <aside className="margin-notes-rail" aria-label={collapseLabel}>
          <NoteList notes={notes} />
        </aside>
      )}
    </div>
  );
}
