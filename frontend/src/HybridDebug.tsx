import {useEffect,useState} from 'react';
import {Alert,Card,Empty,Input,Select,Space,Tag} from 'antd';
import {api,post,savedAuth} from './api';

type Chunk={chunk_id:string;doc_title:string;text:string;score:number;rrf_score?:number;matched_text?:string;parent_id?:string};
type Result={dense:Chunk[];bm25:Chunk[];final:Chunk[];kb_version:string;vector_backend:string;
  reranked:boolean;cache_hit:boolean;cache_enabled:boolean;latency_ms:number};
type Site={id:string;name:string};

export default function HybridDebug() {
  const guest=!!savedAuth()?.is_guest;
  const [scope,setScope]=useState('official'),[sites,setSites]=useState<Site[]>([]),[siteId,setSiteId]=useState<string>();
  const [result,setResult]=useState<Result>(),[busy,setBusy]=useState(false),[error,setError]=useState('');
  useEffect(()=>{
    const request=new AbortController();
    void api<Site[]>('/api/support/sites',{signal:request.signal}).then(setSites)
      .catch(e=>{if(!request.signal.aborted)setError(e.message);});
    return()=>request.abort();
  },[]);
  async function search(value:string) {
    if(!value.trim())return;
    setBusy(true);setError('');setResult(undefined);
    try{setResult(await post<Result>('/api/kb/debug-search',{query:value.trim(),scope,site_id:scope==='official'||guest&&scope==='personal'?undefined:siteId}));}
    catch(e){setError((e as Error).message);}
    finally{setBusy(false);}
  }
  const columns: [string,string,Chunk[]][] = !result?[]:guest?[['bm25','BM25 关键词召回',result.bm25]]:[
    ['dense',result.vector_backend==='milvus'?'Milvus 向量召回':'内存向量召回',result.dense],
    ['bm25','BM25 关键词召回',result.bm25],
    ['final',result.reranked?'RRF + Rerank':'RRF 融合',result.final],
  ];
  return <div className="page-stack">
    <Card size="small" className="ops-rag-search-bar">
      <div className="ops-rag-toolbar">
        <Select aria-label="检索知识域" value={scope} disabled={busy} onChange={value=>{setScope(value);setResult(undefined);}}
          options={[{value:'official',label:'官方资料'},{value:'personal',label:'网站手册'},{value:'workspace',label:'工作区资料'}]}/>
        {scope!=='official'&&!(guest&&scope==='personal')&&<Select aria-label="限制到站点" allowClear value={siteId} disabled={busy} onChange={value=>{setSiteId(value);setResult(undefined);}}
          placeholder="全部可见站点" options={sites.map(site=>({value:site.id,label:site.name}))}/>}
        <Input.Search aria-label="检索调试问题" placeholder="输入运维报错或关键词，例如 Nginx 502 upstream" maxLength={500}
          enterButton={guest?'检查关键词召回':'对比三路结果'} loading={busy} onSearch={value=>void search(value)}/>
      </div>
    </Card>
    {error&&<Alert type="error" title={error}/>}
    {result ? <>
      {!guest&&<div className="ops-rag-meta-strip">
        <Tag className="mono">KB {result.kb_version}</Tag>
        <Tag className="mono">{result.latency_ms} ms</Tag>
        <Tag color={result.cache_hit?'green':'default'}>{result.cache_hit?'缓存命中':result.cache_enabled?'未命中缓存':'缓存未启用'}</Tag>
      </div>}
      <div className={guest?'page-stack':'ops-rag-columns'}>
        {columns.map(([tone,title,rows],idx)=>
          <Card key={title} size="small" className={`ops-rag-col is-${tone}`}
            title={<span className="ops-rag-col-title"><em className="mono">{idx+1}.</em> {title}</span>}
            extra={<span className="muted mono">{rows.length} 条</span>}>
            {rows.length?rows.map((chunk,rank)=><div className="ops-rag-hit" key={chunk.chunk_id}>
              <div className="ops-rag-hit-head">
                <strong title={chunk.doc_title}><em className="mono">#{rank+1}</em> {chunk.doc_title}</strong>
                <Space size={4}>
                  <span className={`ops-rag-score is-${tone} mono`}>{chunk.score.toFixed(4)}</span>
                  {chunk.rrf_score!==undefined&&result.reranked&&rows===result.final&&
                    <span className="ops-rag-score is-muted mono">RRF {chunk.rrf_score.toFixed(4)}</span>}
                </Space>
              </div>
              <details className="ops-rag-snippet"><summary>{chunk.matched_text?'展开命中子块与父块':'展开命中片段'}</summary>
                {chunk.matched_text&&<pre>{chunk.matched_text}</pre>}<pre>{chunk.text}</pre>
              </details>
            </div>):<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前范围无命中"/>}
          </Card>)}
      </div>
    </> : (
      <Card className="ops-rag-empty-card">
        <div className="ops-rag-columns">
          <div className="ops-rag-guide-tile is-dense"><strong>1. Milvus 向量召回</strong><p>语义相似度检索，适合自然语言故障描述与同义表达。</p></div>
          <div className="ops-rag-guide-tile is-bm25"><strong>2. BM25 关键词召回</strong><p>精确匹配错误码、状态码与配置指令（如 502 / Exit 137）。</p></div>
          <div className="ops-rag-guide-tile is-final"><strong>3. RRF + Rerank 精排</strong><p>倒数排名融合并交叉重排，输出 Top K 父子上下文片段。</p></div>
        </div>
      </Card>
    )}
  </div>;
}
