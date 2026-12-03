import InfoTip from './InfoTip';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useEffect, useState } from 'react';
import { App, Button, Card, Input, Select, Space, Tabs, Tag } from 'antd';
import { api } from './api';
import type { Hit, SupportEntry } from './types';
import Knowledge from './Knowledge';
import ScenarioGuides from './ScenarioGuides';
import RetrievalLab from './RetrievalLab';
import HybridDebug from './HybridDebug';

interface Article { doc_id: string; title: string; product: string; applicable_version: string; checked_at: string; url: string; content: string }
export default function OfficialLibrary({onSource,assist}: {onSource: (hit: Hit) => void;assist:(entry:SupportEntry)=>void}) {
  const {message} = App.useApp();
  const location=useLocation(),navigate=useNavigate(),[params,setParams]=useSearchParams(),docId=location.pathname.split('/')[2];
  const [articles, setArticles] = useState<Article[]>([]), [query, setQuery] = useState('');
  const [product, setProduct] = useState<string>();
  useEffect(() => {api<Article[]>('/api/support/library').then(setArticles).catch(e => message.error(e.message));}, [message]);
  const tab=params.get('tab') || (docId?'private':'scenarios');
  const guides=tab==='scenarios'||tab==='official';
  return <div className="page-stack v21-page"><div className="page-title"><div><h2>知识库 <InfoTip label="资料库使用说明">内置资料可直接使用；私人手册用于补充网站环境差异，上传不是必需步骤。</InfoTip></h2><p>按故障现象查指南，或搜索已生效的手册。</p></div></div>
    <Card className="ops-kb-shell"><Tabs activeKey={guides?'guides':tab==='hybrid'?'retrieval':tab}
      onChange={key=>setParams({tab:key==='guides'?'scenarios':key})} items={[{key:'guides',label:'排障指南',children:<>
      <Space className="section-bottom"><Button type={tab==='scenarios'?'primary':'default'} onClick={()=>setParams({tab:'scenarios'})}>按异常场景查找</Button>
        <Button type={tab==='official'?'primary':'default'} onClick={()=>setParams({tab:'official'})}>官方来源排障库</Button></Space>
      {tab!=='official'?<ScenarioGuides onSource={onSource} assist={assist}/>:<>
      <div className="library-help info-inline-label"><span>整理自官方文档，请结合适用版本核对</span><InfoTip label="官方资料说明">指南依据官方资料整理，保留出处与核对日期；请核对适用版本，资料不是实时监控结果。</InfoTip></div>
      <Space className="section-gap section-bottom" wrap><Input.Search aria-label="搜索内置资料" placeholder="搜索连接池、502、Redis、K8s、JVM…" value={query} onChange={e => setQuery(e.target.value)} style={{width:300}} /><Select aria-label="按技术组件筛选资料" allowClear value={product} onChange={setProduct} placeholder="全部组件" style={{width:180}} options={[...new Set(articles.map(a=>a.product))].map(p=>({value:p,label:p}))} /></Space>
      <div className="home-cards">{articles.filter(a => (!product || a.product === product) && (a.title + a.product + a.content).toLowerCase().includes(query.toLowerCase())).map(a => <Card key={a.doc_id} title={a.title}>
        <Tag>{a.product}</Tag><p>{a.content.slice(0, 100)}…</p><p className="muted">{a.applicable_version}<br />核对日期：{a.checked_at}</p>
        <div className="card-actions"><Button onClick={() => onSource({chunk_id: '', doc_id: a.doc_id, doc_title: a.title, text: a.content, parent_text: a.content,
          source: a.url, source_kind: 'official', applicable_version: a.applicable_version, checked_at: a.checked_at})}>阅读指南与来源</Button><Button type="primary" onClick={()=>assist({workflow:"consult",question:`请解释「${a.title}」（适用版本：${a.applicable_version}）的关键检查方法和适用条件。我还未提交本次故障证据。`})}>询问这份指南</Button></div>
      </Card>)}</div>
    </>}</>}, {key: 'private', label: '我的手册', children: <Knowledge onSource={onSource} canWrite personal initialId={docId} opened={id=>navigate('/knowledge/'+id+'?tab=private')}/>}, {key:'retrieval',label:'搜索',children:<>
      <RetrievalLab onSource={onSource}/>
      <details open={tab==='hybrid'} onToggle={event=>{
        const open=event.currentTarget.open;
        if(open !== (tab==='hybrid')) setParams({tab:open?'hybrid':'retrieval'},{replace:true});
      }}><summary>高级检索调试</summary>{tab==='hybrid'&&<HybridDebug/>}</details></>}]} /></Card>
  </div>;
}
