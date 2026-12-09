import {Fragment, type ReactNode} from 'react';
import type {Hit} from './types';

type SourceClick = (hit:Hit) => void;

function inline(text:string, hits:Hit[], onSource:SourceClick):ReactNode {
  // Model output becomes React text nodes, including raw HTML and URLs.
  return text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[1-9]\d*\])/g).map((part,index)=>{
    if(part.startsWith('`') && part.endsWith('`') && part.length>2) return <code key={index}>{part.slice(1,-1)}</code>;
    if(part.startsWith('**') && part.endsWith('**') && part.length>4) {
      return <strong key={index}>{inline(part.slice(2,-2),hits,onSource)}</strong>;
    }
    const number=/^\[(\d+)\]$/.exec(part);
    const source=number&&hits.find(hit=>hit.citation_id===Number(number[1]));
    if(source) return <button key={index} type="button" className="assistant-inline-source"
      aria-label={`参考片段 ${number[1]} ${source.doc_title}`} onClick={()=>onSource(source)}>{part}</button>;
    return <Fragment key={index}>{part}</Fragment>;
  });
}

const tableRow=(line:string)=>line.trim().replace(/^\||\|$/g,'').split(/(?<!\\)\|/).map(cell=>cell.trim().replace(/\\\|/g,'|'));
const isTableDivider=(line:string)=>line.includes('|')&&tableRow(line).every(cell=>/^:?-{3,}:?$/.test(cell));
const listItem=/^\s*(?:([-*+])|(\d+)\.)\s+(.+)$/;
const heading=/^(#{1,6})\s+(.+)$/;
const fence=/^\s*```(.*)$/;

export default function AssistantMarkdown({content,hits=[],onSource}:{content:string;hits?:Hit[];onSource:SourceClick}) {
  const rows=content.replace(/\r\n/g,'\n').split('\n');
  const blocks:ReactNode[]=[];
  const render=(text:string)=>inline(text,hits,onSource);
  for(let index=0;index<rows.length;) {
    const start=index;
    const line=rows[index++];
    if(!line.trim()) continue;
    if(fence.test(line)) {
      const code:string[]=[];
      while(index<rows.length&&!fence.test(rows[index])) code.push(rows[index++]);
      if(index<rows.length) index++;
      blocks.push(<pre key={start}><code>{code.join('\n')}</code></pre>);
    } else if(line.includes('|')&&index<rows.length&&isTableDivider(rows[index])) {
      const headers=tableRow(line), body:string[][]=[];
      index++;
      while(index<rows.length&&rows[index].trim()&&rows[index].includes('|')) body.push(tableRow(rows[index++]));
      blocks.push(<div className="assistant-markdown-table" key={start}><table>
        <thead><tr>{headers.map((cell,i)=><th key={i}>{render(cell)}</th>)}</tr></thead>
        <tbody>{body.map((cells,i)=><tr key={i}>{headers.map((_,j)=><td key={j}>{render(cells[j]||'')}</td>)}</tr>)}</tbody>
      </table></div>);
    } else if(heading.test(line)) {
      const [,marks,text]=heading.exec(line)!;
      const HeadingTag=marks.length<=2?'h3':'h4';
      blocks.push(<HeadingTag key={start}>{render(text)}</HeadingTag>);
    } else if(listItem.test(line)) {
      const first=listItem.exec(line)!;
      const ordered=!!first[2], ListTag=ordered?'ol':'ul', items=[first[3]];
      for(let item=listItem.exec(rows[index]||'');item&&!!item[2]===ordered;item=listItem.exec(rows[index]||'')) {
        items.push(item[3]);
        index++;
      }
      blocks.push(<ListTag key={start} start={ordered?Number(first[2]):undefined}>
        {items.map((item,i)=><li key={i}>{render(item)}</li>)}
      </ListTag>);
    } else if(/^>\s?/.test(line)) {
      blocks.push(<blockquote key={start}>{render(line.replace(/^>\s?/,''))}</blockquote>);
    } else {
      const paragraph=[line];
      while(index<rows.length&&rows[index].trim()&&!fence.test(rows[index])&&!heading.test(rows[index])
        &&!listItem.test(rows[index])&&!/^>/.test(rows[index])
        &&!(rows[index].includes('|')&&isTableDivider(rows[index+1]||''))) paragraph.push(rows[index++]);
      blocks.push(<p key={start}>{render(paragraph.join('\n'))}</p>);
    }
  }
  return <div className="assistant-markdown">{blocks}</div>;
}
