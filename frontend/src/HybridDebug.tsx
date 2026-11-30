import {useEffect,useState} from 'react';
import {Alert,Card,Empty,Input,Select,Space,Tag} from 'antd';
import {api,post} from './api';

type Chunk={chunk_id:string;doc_title:string;text:string;score:number;rrf_score?:number;matched_text?:string;parent_id?:string};
type Result={dense:Chunk[];bm25:Chunk[];final:Chunk[];kb_version:string;vector_backend:string;
  reranked:boolean;cache_hit:boolean;cache_enabled:boolean;latency_ms:number};
type Site={id:string;name:string};

export default function HybridDebug() {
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
    try{setResult(await post<Result>('/api/kb/debug-search',{query:value.trim(),scope,site_id:scope==='official'?undefined:siteId}));}
    catch(e){setError((e as Error).message);}
    finally{setBusy(false);}
  }
  return <div className="page-stack">
    <Space wrap>
      <Select aria-label="检索知识域" value={scope} disabled={busy} onChange={value=>{setScope(value);setResult(undefined);}}
        options={[{value:'official',label:'官方资料'},{value:'personal',label:'网站手册'},{value:'workspace',label:'工作区资料'}]}/>
      {scope!=='official'&&<Select aria-label="限制到站点" allowClear value={siteId} disabled={busy} onChange={value=>{setSiteId(value);setResult(undefined);}}
        placeholder="全部可见站点" options={sites.map(site=>({value:site.id,label:site.name}))}/>}
      <Input.Search aria-label="检索调试问题" placeholder="输入关键词或运维问题" maxLength={500}
        enterButton="对比三路结果" loading={busy} onSearch={value=>void search(value)}/>
    </Space>
    {error&&<Alert type="error" title={error}/>}
    {result&&<>
      <Space wrap><Tag>KB {result.kb_version}</Tag><Tag>{result.latency_ms} ms</Tag>
        <Tag>{result.cache_hit?'缓存命中':result.cache_enabled?'未命中缓存':'缓存未启用'}</Tag></Space>
      <div className="ops-rag-columns">
        {([[result.vector_backend==='milvus'?'Milvus 向量召回':'内存向量召回',result.dense],
          ['BM25 关键词召回',result.bm25],[result.reranked?'RRF + Rerank':'RRF 融合',result.final]] as const).map(([title,rows])=>
          <Card key={title} size="small" title={title}>
            {rows.length?rows.map(chunk=><div className="ops-rag-hit" key={chunk.chunk_id}>
              <strong>{chunk.doc_title}</strong>
              <div><Tag>{chunk.score.toFixed(4)}</Tag>{chunk.rrf_score!==undefined&&result.reranked&&rows===result.final&&
                <Tag>RRF {chunk.rrf_score.toFixed(4)}</Tag>}</div>
              <details><summary>{chunk.matched_text?'命中子块与父块':'命中片段'}</summary>
                {chunk.matched_text&&<pre>{chunk.matched_text}</pre>}<pre>{chunk.text}</pre>
              </details>
            </div>):<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前范围无命中"/>}
          </Card>)}
      </div>
    </>}
  </div>;
}
