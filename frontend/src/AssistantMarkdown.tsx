import { Fragment, type ReactNode } from 'react';
import type { Hit } from './types';

type SourceClick = (hit: Hit) => void;

function inline(text: string, hits: Hit[], onSource: SourceClick): ReactNode {
  // 模型输出保持为 React 文本节点，不注入原始 HTML。
  return text
    .split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\(https?:\/\/[^)\s]+\)|\[[1-9]\d*\]|[（(](?:证实|排除|待补充)[）)])/g)
    .map((part, index) => {
      if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
        return <code key={index}>{part.slice(1, -1)}</code>;
      }
      if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
        return <strong key={index}>{inline(part.slice(2, -2), hits, onSource)}</strong>;
      }
      const link = /^\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(part);
      if (link) {
        return (
          <a key={index} href={link[2]} target="_blank" rel="noreferrer">
            {link[1]}
          </a>
        );
      }
      const verdict = /^[（(](证实|排除|待补充)[）)]$/.exec(part);
      if (verdict) {
        const tone =
          verdict[1] === '证实' ? 'is-confirmed' : verdict[1] === '排除' ? 'is-ruled-out' : 'is-pending';
        return (
          <span key={index} className={`md-verdict ${tone}`}>
            {verdict[1] === '证实' ? '✓ 成立' : verdict[1] === '排除' ? '已排除' : '待验证'}
          </span>
        );
      }
      const number = /^\[(\d+)\]$/.exec(part);
      const source = number && hits.find(hit => hit.citation_id === Number(number[1]));
      if (source) {
        return (
          <button
            key={index}
            type="button"
            className="citation-ref"
            aria-label={`参考片段 ${number[1]} ${source.doc_title}`}
            onClick={() => onSource(source)}
          >
            {part}
          </button>
        );
      }
      return <Fragment key={index}>{part}</Fragment>;
    });
}

const tableRow = (line: string) =>
  line
    .trim()
    .replace(/^\||\|$/g, '')
    .split(/(?<!\\)\|/)
    .map(cell => cell.trim().replace(/\\\|/g, '|'));
const isTableDivider = (line: string) =>
  line.includes('|') && tableRow(line).every(cell => /^:?-{3,}:?$/.test(cell));
const listItem = /^\s*(?:([-*+])|(\d+)\.)\s+(.+)$/;
const heading = /^(#{1,6})\s+(.+)$/;
const fence = /^\s*```(.*)$/;

/** 识别「假设名（排除）：理由」格式，按案卷删除线风格呈现被排除假设。 */
function renderHypothesisItem(item: string, hits: Hit[], onSource: SourceClick): ReactNode {
  const excluded = /^([^：:]+?)[（(]排除[）)]([：:].*)$/.exec(item);
  if (excluded) {
    return (
      <span className="md-hypothesis is-ruled-out">
        <span className="md-hypothesis-title">{inline(excluded[1].trim(), hits, onSource)}</span>
        <span className="md-verdict is-ruled-out">已排除</span>
        <span className="md-hypothesis-detail">{inline(excluded[2], hits, onSource)}</span>
      </span>
    );
  }
  const confirmed = /^([^：:]+?)[（(]证实[）)]([：:].*)$/.exec(item);
  if (confirmed) {
    return (
      <span className="md-hypothesis is-confirmed">
        <strong className="md-hypothesis-title">{inline(confirmed[1].trim(), hits, onSource)}</strong>
        <span className="md-verdict is-confirmed">✓ 成立</span>
        <span className="md-hypothesis-detail">{inline(confirmed[2], hits, onSource)}</span>
      </span>
    );
  }
  return inline(item, hits, onSource);
}

export default function AssistantMarkdown({
  content,
  hits = [],
  onSource,
}: {
  content: string;
  hits?: Hit[];
  onSource: SourceClick;
}) {
  const rows = content.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  const render = (text: string) => inline(text, hits, onSource);
  for (let index = 0; index < rows.length; ) {
    const start = index;
    const line = rows[index++];
    if (!line.trim()) continue;
    if (fence.test(line)) {
      const code: string[] = [];
      while (index < rows.length && !fence.test(rows[index])) code.push(rows[index++]);
      if (index < rows.length) index++;
      blocks.push(
        <pre key={start}>
          <code>{code.join('\n')}</code>
        </pre>,
      );
    } else if (line.includes('|') && index < rows.length && isTableDivider(rows[index])) {
      const headers = tableRow(line);
      const body: string[][] = [];
      index++;
      while (index < rows.length && rows[index].trim() && rows[index].includes('|')) body.push(tableRow(rows[index++]));
      blocks.push(
        <div className="assistant-markdown-table" key={start}>
          <table>
            <thead>
              <tr>
                {headers.map((cell, i) => (
                  <th key={i}>{render(cell)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {body.map((cells, i) => (
                <tr key={i}>
                  {headers.map((_, j) => (
                    <td key={j}>{render(cells[j] || '')}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
    } else if (heading.test(line)) {
      const [, marks, text] = heading.exec(line)!;
      const HeadingTag = marks.length <= 2 ? 'h3' : 'h4';
      blocks.push(<HeadingTag key={start}>{render(text)}</HeadingTag>);
    } else if (listItem.test(line)) {
      const first = listItem.exec(line)!;
      const ordered = !!first[2];
      const ListTag = ordered ? 'ol' : 'ul';
      const items = [first[3]];
      for (
        let item = listItem.exec(rows[index] || '');
        item && !!item[2] === ordered;
        item = listItem.exec(rows[index] || '')
      ) {
        items.push(item[3]);
        index++;
      }
      blocks.push(
        <ListTag key={start} start={ordered ? Number(first[2]) : undefined}>
          {items.map((item, i) => (
            <li key={i}>{ordered ? render(item) : renderHypothesisItem(item, hits, onSource)}</li>
          ))}
        </ListTag>,
      );
    } else if (/^>\s?/.test(line)) {
      blocks.push(<blockquote key={start}>{render(line.replace(/^>\s?/, ''))}</blockquote>);
    } else {
      const paragraph = [line];
      while (
        index < rows.length &&
        rows[index].trim() &&
        !fence.test(rows[index]) &&
        !heading.test(rows[index]) &&
        !listItem.test(rows[index]) &&
        !/^>/.test(rows[index]) &&
        !(rows[index].includes('|') && isTableDivider(rows[index + 1] || ''))
      ) {
        paragraph.push(rows[index++]);
      }
      blocks.push(<p key={start}>{render(paragraph.join('\n'))}</p>);
    }
  }
  return <div className="assistant-markdown">{blocks}</div>;
}
