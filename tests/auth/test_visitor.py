"""访客走原有登录与会话校验，独立示例只读；全程不调用模型。"""

import hashlib
from types import SimpleNamespace
from uuid import uuid4

import pytest

from app.config import get_settings
from app.db.base import SessionLocal
from app.db.models import ApprovalRequest, ApprovalTicket, ChatSession, Document, Incident, SupportCase
from app.services.visitor_examples import INCIDENTS
from app.services.visitor_handbooks import HANDBOOKS
from app.services.visitor_service import VISITOR_ID, VISITOR_TENANT, VISITOR_USERNAME, ensure_visitor
from tests.conftest import register
from tests.rag.test_knowledge_files import text_pdf


def visitor_login(client):
    response = client.post('/auth/guest')
    assert response.status_code == 200, response.text
    auth = response.json()
    assert auth['is_guest'] and auth['session_mode'] == 'guest'
    return {'Authorization': 'Bearer ' + auth['access_token']}


def test_visitor_three_platform_turns_and_byok_bypass(client, monkeypatch):
    from app.services import custom_model, managed_assist

    calls = []

    async def stream(*args, **kwargs):
        calls.append(kwargs.get('custom_model'))
        yield {'type': 'token', 'text': '已核对测试证据'}
        yield {'type': 'done'}

    monkeypatch.setattr(managed_assist, 'stream', stream)
    monkeypatch.setattr(custom_model, '_resolve_host', lambda *_: ['93.184.216.34'])
    client.cookies.clear()
    headers = visitor_login(client)
    path = '/api/managed/sites/visitor-example-site/assist'
    req = {'question': '检查状态', 'request_id': str(uuid4())}
    assert client.post(path, headers=headers, json=req).is_success
    assert client.post(path, headers=headers, json=req).status_code == 409
    for _ in range(2):
        assert client.post(path, headers=headers, json={**req, 'request_id': str(uuid4())}).is_success
    req['request_id'] = str(uuid4())
    assert client.post(path, headers=headers, json=req).status_code == 429
    byok = {**headers, 'X-OpsPilot-Model-Endpoint': 'https://gateway.example/v1',
            'X-OpsPilot-Model-Id': 'guest-model', 'X-OpsPilot-Model-Key': 'synthetic-key'}
    assert client.post(path, headers=byok, json=req).is_success
    assert len(calls) == 4 and calls[-1].model == 'guest-model'
    report = client.get('/api/assistant/usage', headers=headers).json()
    assert report['chats'] == {'used': 3, 'limit': 3}
    assert report['tokens']['limit'] == 1_000_000
    client.cookies.clear()
    assert client.get('/api/assistant/usage', headers=visitor_login(client)).json()['chats']['used'] == 0


def test_visitor_pdf_limit_isolation_and_free_search(client, monkeypatch, tmp_path):
    from app.container import get_container
    from app.services.assistant_quota import model_allowance, model_ledgers
    from app.services.budget import BudgetExceededError
    from app.services.ingestion_service import process_version

    container = get_container()
    monkeypatch.setattr(container.settings, 'kb_storage_path', str(tmp_path))
    monkeypatch.setattr(container.settings, 'pdf_parser_mode', 'mineru')
    monkeypatch.setattr('app.api.router_kb.enqueue', process_version)
    client.cookies.clear()
    first = visitor_login(client)
    path = '/api/support/documents/upload'

    def upload(texts):
        return client.post(path, headers=first, files={'file': ('visitor.pdf', text_pdf(*texts), 'application/pdf')})

    assert upload(['sample'] * 21).status_code == 400
    response = upload([f'ISOLATED_PDF_POOL runbook section {number}' for number in range(1, 21)])
    assert response.status_code == 202, response.text
    doc, version = response.json()['doc_id'], response.json()['version_id']
    version_url = '/api/kb/versions/' + version
    result = client.get(version_url, headers=first).json()
    assert result['status'] == 'ready' and result['parser'] == 'pypdf' and len(result['pages']) == 20, result
    assert upload(['different PDF']).status_code == 429
    assert client.get('/api/assistant/usage', headers=first).json()['uploads'] == {'used': 1, 'limit': 1}
    assert client.get(version_url + '/file', headers=first).status_code == 200
    with SessionLocal() as db:
        upload_owner = db.get(Document, doc).created_by
    with model_allowance(upload_owner, VISITOR_TENANT):
        ledger, = model_ledgers(SimpleNamespace(model_limits={'embedding-test': 2_000_000, 'chat-test': 2_000_000}))
        ledger.commit(ledger.reserve('embedding', 'embedding-test', 999_999), 999_999)
        with pytest.raises(BudgetExceededError):
            ledger.reserve('chat', 'chat-test', 2)
    assert client.get('/api/assistant/usage', headers=first).json()['tokens']['used'] == 999_999

    def no_embedding(*_):
        pytest.fail('访客关键词检索不应使用 Embedding')

    monkeypatch.setattr(container.embedder, 'embed', no_embedding)
    client.cookies.clear()
    second = visitor_login(client)
    assert client.get(version_url, headers=second).status_code == 404
    assert client.get('/api/kb/documents/' + doc, headers=second).status_code == 404
    query = {'query': 'ISOLATED_PDF_POOL', 'doc_ids': [doc], 'include_official': False}
    search = '/api/maintenance/retrieval-test'
    assert client.post(search, headers=second, json=query).json()['hits'] == []
    assert {row['doc_id'] for row in client.post(search, headers=first, json=query).json()['hits']} == {doc}
    preview = client.post('/api/support/evidence/preview', headers=second,
                          json={'text': 'password=visitor-proof-secret', 'label': '输入日志'})
    assert preview.is_success and 'visitor-proof-secret' not in preview.json()['text']


def test_visitor_operations_samples_use_consistent_read_only_records(client):
    import asyncio

    from app.services.managed_assist import collect_evidence

    with SessionLocal() as db:
        ensure_visitor(db)
    headers = visitor_login(client)
    root = '/api/managed'
    alerts = client.get(root + '/incidents', headers=headers).json()
    assert len(alerts) == 3 and all(row['demo'] for row in alerts)
    assert {row['status'] for row in alerts} == {'open', 'resolved'}
    control = client.get(root + '/control', headers=headers).json()
    assert (control['active_alerts'], control['pending_approvals']) == (1, 1)
    recent = client.get('/api/maintenance/capabilities', headers=headers).json()['recent']
    assert recent and all(row['reason'] == '已保存回答' and row['question'] != '未记录问题' for row in recent)
    assert all(row['url'].startswith('/demo/cases/') and row['url'].endswith('-chat') for row in recent)
    for row in alerts:
        site = f"{root}/sites/{row['site_id']}"
        incident = f"{root}/incidents/{row['id']}"
        operations = client.get(site + '/demo-operations', headers=headers).json()
        assert operations['rule']['incident_id'] == row['id']
        assert len(operations['metrics']) == 5 and len(operations['backups']) >= 2
        assert len(operations['runs']) == 3
        audit = client.get(root + '/audit', params={'site_id': row['site_id']}, headers=headers).json()['items']
        assert len(audit) == 3 and all(item['tokens'] and item['tools'] and item['phase'] for item in audit)
        linked = client.get(incident, headers=headers).json()['related_threads']
        assert linked == [row['id'].removesuffix('-incident') + '-chat']
        for run in audit:
            record = client.get(root + '/audit/run/' + run['id'], headers=headers).json()
            assert (record['site_id'], record['incident_id'], record['session_id']) == (row['site_id'], row['id'], linked[0])
            searches = [step['status'] for step in record['trace'] if step.get('name') == 'search_runbook']
            assert searches == (['no_samples', 'ok'] if run['id'] == 'visitor-demo-help-index-incident-run' else ['ok'])
        snapshot = client.get(incident + '/snapshot', headers=headers).json()
        assert snapshot['items'] and snapshot['demo']
        facts, *_ = asyncio.run(collect_evidence(None, row['site_id'], {}, snapshot))
        assert facts['logs'] == snapshot['logs']
        change, = [item for item in snapshot['items'] if item['category'] == 'site_change']
        assert change['at'] in [line['at'] for line in facts['logs'][1]['lines']]
        changes = client.get(f"/api/maintenance/sites/{row['site_id']}/timeline", headers=headers).json()['events']
        assert change['at'] == next(event['at'] for event in changes if event['kind'] == 'site_change')
        assert len(next(log['lines'] for log in snapshot['logs'] if log['source'] == 'application')) >= 10
        log = client.get(site + '/demo-logs?source_id=nginx_access', headers=headers).json()
        assert log['text'].splitlines() == [line['text'] for line in snapshot['logs'][0]['lines']]
        assert client.get(site + '/logs?source_id=nginx_access', headers=headers).status_code == 403
        reports = client.get(site + '/reports', headers=headers).json()['items']
        assert reports[0]['scope'] == 'incident' and reports[0]['samples'] == len(operations['metrics'])
        assert reports[0]['new_incidents'][0]['id'] == row['id']
        if row['status'] == 'resolved':
            detail = client.get(incident, headers=headers).json()
            assert detail['case_id'] and detail['report']['verification']['verdict'] == 'sample_recovered'
            case = client.get('/api/support/cases/' + detail['case_id'], headers=headers).json()
            assert case['sample_checks']['verification'] == case['report']['verification'] == detail['report']['verification']
            assert case['report']['summary'] == case['solution']
    owner = register(client, 'visitor_operations_other_owner', 'pass123456')
    assert client.get(root + '/incidents', headers=owner).json() == []
    assert client.get(root + '/sites/visitor-example-site/demo-operations', headers=owner).status_code == 404


def test_demo_v2_upgrade_preserves_profile_and_does_not_duplicate_samples(client):
    from app.db.models import AgentRunEvent, WebsiteProfile
    from app.services.visitor_operations import refresh_demo_operations

    with SessionLocal() as db:
        site = db.get(WebsiteProfile, 'visitor-demo-site-billing')
        ops = site.data['demo_operations']
        site.data = {**site.data, 'notes': '保留原备注', 'demo_operations': {**ops, 'sample_version': 2}}
        db.flush()
        refresh_demo_operations(db)
        db.flush()
        refresh_demo_operations(db)
        upgraded = site.data['demo_operations']
        assert site.data['notes'] == '保留原备注' and upgraded['sample_version'] == 4
        assert len(upgraded['backups']) == 5
        assert site.data['demo_node']['metrics']['disk_pct'] == upgraded['metrics'][-1]['disk'] == 68
        assert all(line.count(' rid=') == 1 for line in upgraded['logs']['nginx_access'])
        events = db.query(AgentRunEvent).filter_by(run_id='visitor-demo-ledger-export-incident-run')
        stats = [event.detail['status'] for event in events.order_by(AgentRunEvent.seq)
                 if event.detail.get('name') == 'get_container_stats']
        assert stats == ['timeout', 'ok']


def test_visitor_has_examples_and_seeding_is_idempotent(client):
    options = client.get('/auth/options').json()
    assert options['guest_enabled'] is True and 'visitor' not in options and 'password' not in options
    headers = visitor_login(client)
    assert client.get('/auth/me', headers=headers).json()['is_guest'] is True
    sites = client.get('/api/support/sites', headers=headers).json()
    assert {site['name'] for site in sites} == {'山岚户外商城','禾账商户服务台','栖木售后帮助中心'}
    assert all('.example/' in site['url'] and site['environment']=='production' for site in sites)
    replay = client.get('/api/managed/demo-replay', headers=headers).json()
    assert replay['incident']['after'] == [200, 200] and replay['incident']['before'] == 503
    assert replay['trend']['series']['mem_pct']['samples'] == len(replay['observations']['host'])
    assert replay['trend']['series']['elapsed_ms']['samples'] == len(replay['observations']['probes'])
    primary = next(site for site in sites if site['id'] == 'visitor-example-site')
    assert '模拟' in primary['notes'] and len(primary.get('probe_history', [])) == 5
    assert primary['doc_ids'] == [HANDBOOKS['ridge-checkout'][0]]
    docs = client.get('/api/workspace/documents', headers=headers).json()['items']
    assert len(docs) == 3 and all(doc['active_version_id'] for doc in docs)
    timeline = client.get('/api/maintenance/sites/visitor-example-site/timeline', headers=headers).json()['events']
    assert sum(ev['kind'] == 'site_change' for ev in timeline) == 1
    cases = client.get('/api/workspace/cases', headers=headers).json()['items']
    assert len(cases) == 3
    assert {case['created_at'][5:7] for case in cases} == {'11','12'}
    detail = client.get('/api/support/cases/visitor-demo-ridge-checkout-case', headers=headers).json()
    assert 'pool.wait_p95_ms=1860' in detail['evidence'][0]['text']
    assert detail['report']['observations'][0]['evidence_id'] == 'E1'
    assert client.get('/api/support/library', headers=headers).json()
    with SessionLocal() as db:
        session_count = db.query(ChatSession).filter_by(user_id=VISITOR_ID).count()
        approval_count = db.query(ApprovalRequest).filter_by(tenant_id=VISITOR_TENANT).count()
        ensure_visitor(db)
        assert db.query(ChatSession).filter_by(user_id=VISITOR_ID).count() == session_count
        assert db.query(SupportCase).filter_by(user_id=VISITOR_ID).count() == len(cases)
        assert db.query(ApprovalRequest).filter_by(tenant_id=VISITOR_TENANT).count() == approval_count


def test_demo_source_password_and_guest_share_workspace_without_write_access(client, monkeypatch):
    from pydantic import SecretStr

    from app.services.managed_monitor import _sites_with_work

    secret = "demo-test-private-credential"
    monkeypatch.setattr(get_settings(), "demo_source_password", SecretStr(secret))
    with SessionLocal() as db:
        ensure_visitor(db)
    logged = client.post('/auth/login', json={'username': VISITOR_USERNAME, 'password': secret})
    assert logged.status_code == 200 and logged.json()['session_mode'] == 'full'
    full = {'Authorization': 'Bearer ' + logged.json()['access_token']}
    guest = visitor_login(client)
    assert logged.json()['tenant_id'] == client.get('/auth/me', headers=guest).json()['tenant_id']
    site = client.post('/api/support/sites', headers=full, json={'name': '同源站点'}).json()
    managed = '/api/managed/sites/' + site['id']
    assert client.get(managed + '/topology', headers=guest).status_code == 200
    for method, path, body in (
        ('GET', '/api/managed/credentials', None),
        ('POST', managed + '/agent-token', None),
        ('POST', '/api/managed/approvals/bogus/decision', {'approved': True}),
    ):
        assert client.request(method, path, headers=guest, json=body).status_code == 403

    with SessionLocal() as db:
        # 已有审批结果的测试告警无需后台诊断，否则会占用其他用例的分析名额。
        incident = Incident(tenant_id=VISITOR_TENANT, site_id=site['id'], fingerprint='demo-mode-test',
                            kind='application', severity='P1', data={'analysis_complete': True})
        db.add(incident)
        db.flush()
        ticket = ApprovalTicket(tenant_id=VISITOR_TENANT, incident_id=incident.id, action='restart_container',
                                status='rejected', decided_by=VISITOR_ID, expected_state_hash='state',
                                thread_id='demo-mode-test', expires_at=incident.opened_at)
        db.add(ticket)
        db.commit()
        incident_id, ticket_id = incident.id, ticket.id
    outcome = '/api/managed/approvals/' + ticket_id + '/decision'
    assert client.get('/api/managed/incidents/' + incident_id, headers=guest).json()['ticket']['status'] == 'rejected'
    assert client.post(outcome, headers=full, json={'approved': False}).status_code == 200
    assert client.post(outcome, headers=full, json={'approved': True}).status_code == 409
    with SessionLocal() as db:
        row = db.get(Incident, incident_id)
        row.data = {**row.data, 'demo': True}
        db.commit()
    assert client.post(outcome, headers=full, json={'approved': True}).status_code == 403
    assert incident_id not in {item[0] for item in _sites_with_work()}


@pytest.mark.parametrize('method,path,body', [
    ('POST', '/api/support/sites', {'name': '不能新增'}),
    ('POST', '/api/support/cases', {'title': '不能新增'}),
    ('DELETE', '/api/support/cases/visitor-example-502', None),
    ('POST', '/api/agent/chat', {'session_id': 'visitor-example-502', 'message': '不能调用模型'}),
    ('POST', '/auth/password', {'current_password': 'invalid-password', 'new_password': 'changed-pass-123'}),
    ('POST', '/api/sessions/delete', {'ids': ['visitor-example-502']}),
    ('PUT', '/api/maintenance/cases/visitor-example-502/metadata', {'severity': 'P0', 'labels': []}),
    ('POST', '/api/agent/approvals/visitor-demo-export-approval/decide', {'approved': True}),
])
def test_visitor_cannot_write_or_start_analysis(client, method, path, body):
    response = client.request(method, path, headers=visitor_login(client), json=body)
    assert response.status_code == 403
    assert '只读体验' in response.json()['detail']


def test_visitor_cannot_read_personal_data_or_upload_non_pdf(client):
    personal = register(client, 'visitor_isolation_owner', 'pass123456')
    own_site = client.post('/api/support/sites', headers=personal, json={'name': '私人网站'}).json()
    visitor = visitor_login(client)
    assert client.get('/api/support/sites/' + own_site['id'], headers=visitor).status_code == 404
    assert client.get('/api/support/sites/visitor-example-site', headers=personal).status_code == 404
    upload = client.post('/api/support/documents/upload', headers=visitor,
                         files={'file': ('manual.txt', b'cannot upload', 'text/plain')})
    assert upload.status_code == 400


def test_visitor_reads_only_published_demo_approvals_and_evaluations(client):
    headers = visitor_login(client)
    with SessionLocal() as db:
        db.add(ApprovalRequest(id="visitor-test-unpublished", tenant_id=VISITOR_TENANT,
                               session_id="private-sample", ticket_draft={"title": "内部讨论"}))
        db.commit()
    approvals = client.get('/api/workspace/approvals', headers=headers).json()['items']
    assert len(approvals) == 3
    assert {row['status'] for row in approvals} == {'approved', 'pending'}
    assert {row['created_at'][5:7] for row in approvals} == {'11','12'}
    tickets = client.get('/api/workspace/tickets', headers=headers).json()['items']
    assert {row['approval_id'] for row in tickets} == {row['id'] for row in approvals if row['status'] == 'approved'}
    detail = client.get('/api/maintenance/operations/' + approvals[0]['id'], headers=headers).json()
    assert detail['record']['session_id'] and detail['run'] is None
    assert client.get('/api/maintenance/operations/visitor-test-unpublished', headers=headers).status_code == 404
    runs = client.get('/api/eval/runs?include_development=true', headers=headers).json()['runs']
    assert {row['id'][-2:] for row in runs} == {'12'}
    assert [row['question_count'] for row in runs] == [3]
    report = client.get('/api/eval/results', params={'run': runs[0]['id']}, headers=headers).json()
    assert report['summary']['口径'] == '合成演示样本' and report['questions']
    assert client.get('/api/eval/results?run=night20261031/real_run', headers=headers).status_code == 404
    compare = client.get('/api/eval/compare', params={'baseline': runs[-1]['id'], 'candidate': runs[0]['id']}, headers=headers)
    assert compare.json()['common_questions'] == 3


def test_visitor_demo_conversations_are_read_only_and_outside_chat_quota(client):
    headers = visitor_login(client)
    threads = client.get('/api/assistant/conversations', headers=headers).json()
    demo = [thread for thread in threads if thread.get('read_only')]
    assert len(demo) == 3 and {thread['created_at'][5:7] for thread in demo} == {'11','12'}
    url = '/api/assistant/conversations/' + demo[-1]['id']
    detail = client.get(url, headers=headers).json()
    assert detail['read_only'] and len(detail['messages']) >= 6
    times = [item['created_at'] for item in detail['messages']]
    assert times == sorted(set(times))
    assert len({thread['created_at'][11:] for thread in demo}) == len(demo)
    assert client.patch(url, json={'title': '不可修改'}, headers=headers).status_code == 403
    assert client.delete(url, headers=headers).status_code == 403
    assert client.get('/api/assistant/usage', headers=headers).json()['chats']['used'] == 0


def test_product_demo_reads_only_published_case_conversations(client):
    root = '/api/assistant/demo-cases'
    assert client.get(root).status_code == 401
    owner = register(client, 'demo-reader', 'synthetic-password')
    private = client.post('/api/assistant/conversations', headers=owner, json={'title': '私有对话'}).json()['id']
    cases = client.get(root, headers=owner).json()
    assert len(cases) == 3 and all(case['id'].startswith('visitor-demo-') for case in cases)
    selected = client.get(root + '/' + cases[0]['id'], headers=owner).json()
    assert selected['read_only'] and len(selected['messages']) >= 6
    assert selected['context']['site'] and selected['context']['evidence']
    assert client.get(root + '/' + private, headers=owner).status_code == 404
    citation = next(message['meta']['hits'][0] for message in selected['messages'] if message['meta'].get('hits'))
    assert client.get('/api/kb/chunks/' + citation['chunk_id'], headers=owner).is_success
    assert client.post('/api/kb/versions/' + citation['version_id'] + '/activate', headers=owner).status_code == 404


@pytest.mark.parametrize(('example', 'query'), zip(INCIDENTS, ('pool.wait_p95_ms', 'R1738', 'index_revision=183'), strict=True))
def test_visitor_handbook_links_match_site_case_logs_and_approval(client, example, query):
    headers = visitor_login(client)
    root = 'visitor-demo-' + example.key
    doc_id, title, _ = HANDBOOKS[example.key]
    site = client.get('/api/support/sites/' + example.site_id, headers=headers).json()
    assert site['doc_ids'] == [doc_id]
    case = client.get('/api/support/cases/' + root + '-case', headers=headers).json()
    assert case['profile']['doc_ids'] == site['doc_ids']
    assert case['site_id'] == example.site_id
    assert case['report']['references'] == [1, 2, 3]
    approval = client.get('/api/maintenance/operations/' + root + '-approval', headers=headers).json()
    assert approval['record']['session_id'] == case['id']
    assert approval['record']['status'] == example.review.status and approval['impact'] == example.impact

    snapshot = client.get('/api/managed/incidents/' + root + '-incident/snapshot', headers=headers).json()
    application = next(log for log in snapshot['logs'] if log['source'] == 'application')
    app_log = client.get('/api/managed/sites/' + example.site_id + '/demo-logs',
                         headers=headers, params={'source_id': 'application'}).json()['text']
    assert app_log.splitlines() == [line['text'] for line in application['lines']]
    assert example.evidence in app_log

    messages = client.get('/api/assistant/demo-cases/' + root + '-chat', headers=headers).json()['messages']
    chat_hits = [message['meta']['hits'][0] for message in messages if message['role'] == 'assistant']
    assert [hit['chunk_id'] for hit in chat_hits] == [hit['chunk_id'] for hit in case['report_hits']]
    for hit in chat_hits:
        source = client.get('/api/kb/chunks/' + hit['chunk_id'], headers=headers).json()
        assert source['active'] and source['doc_id'] == doc_id and source['doc_title'] == title
        assert source['parent_text']
    version = client.get('/api/kb/versions/' + chat_hits[0]['version_id'], headers=headers).json()
    assert version['has_original_file'] and version['index_config']['demo'] is True
    raw = client.get('/api/kb/versions/' + version['id'] + '/file', headers=headers).content
    assert hashlib.sha256(raw).hexdigest() == version['content_hash']
    manual = raw.decode().replace('\r\n', '\n')
    assert len(manual) > 1000 and example.evidence in manual and '合成演示' in manual
    assert example.verification in manual and example.verification in app_log

    results = client.post('/api/maintenance/retrieval-test', headers=headers,
                          json={'query': query, 'doc_ids': [doc_id], 'include_official': False}).json()['hits']
    assert results and {hit['version_id'] for hit in results} == {version['id']}


def test_visitor_handbook_upgrade_preserves_old_chunks_and_uploaded_pdf(monkeypatch, tmp_path):
    from sqlalchemy import create_engine
    from sqlalchemy.orm import Session

    from app.db.models import Base, DocumentChunk, DocumentParent, DocumentVersion, Message, Tenant, WebsiteProfile
    from app.rag.bm25 import BM25Retriever
    from app.rag.embeddings import MockEmbedding
    from app.rag.vector_store import InMemoryVectorStore
    from app.services import visitor_handbooks
    from app.services.knowledge_access import personal_namespace

    index = SimpleNamespace(embedder=MockEmbedding(), vector_store=InMemoryVectorStore(), bm25=BM25Retriever())
    monkeypatch.setattr(visitor_handbooks, 'get_container', lambda: index)
    engine = create_engine('sqlite://')
    Base.metadata.create_all(engine)
    namespace = personal_namespace(VISITOR_ID)
    old_pool = HANDBOOKS['ridge-checkout'][0]
    old_gateway = visitor_handbooks.RETIRED_HANDBOOK
    pdf = tmp_path / 'original.pdf'
    pdf.write_bytes(text_pdf('USER_UPLOADED_MANUAL'))

    with Session(engine) as db:
        with monkeypatch.context() as old_seed:
            old_seed.setattr(visitor_handbooks, 'ensure_visitor_handbooks', lambda _: None)
            ensure_visitor(db)
        db.add(Tenant(id=namespace, name='共享访客资料'))
        db.flush()
        for doc_id in (old_pool, old_gateway, 'original-upload'):
            version_id = doc_id + '-v1'
            db.add(Document(id=doc_id, tenant_id=namespace, created_by=VISITOR_ID, title=doc_id, content=doc_id,
                            chunk_count=1, active_version_id=version_id))
            db.flush()
            uploaded = doc_id == 'original-upload'
            db.add(DocumentVersion(id=version_id, doc_id=doc_id, tenant_id=namespace, number=1,
                                   filename=pdf.name if uploaded else 'old.md', original_path=str(pdf) if uploaded else '',
                                   content_hash=hashlib.sha256(pdf.read_bytes()).hexdigest() if uploaded else 'old',
                                   status='ready', pages=[{'page': None, 'text': doc_id}],
                                   index_config={} if uploaded else {'demo': True}))
            parent_id = version_id + ':p0'
            hit = {'doc_id': doc_id, 'chunk_id': version_id + ':c0', 'version_id': version_id,
                   'parent_id': parent_id, 'citation_id': 1, 'text': doc_id}
            db.add(DocumentParent(id=parent_id, tenant_id=namespace, doc_id=doc_id, version_id=version_id, text=doc_id))
            db.add(DocumentChunk(id=hit['chunk_id'], tenant_id=namespace, doc_id=doc_id, version_id=version_id,
                                 parent_id=parent_id, payload=hit))

        checkout = db.get(SupportCase, 'visitor-demo-ridge-checkout-case')
        old_hit = db.get(DocumentChunk, old_gateway + '-v1:c0').payload
        checkout.data = {**checkout.data, 'report_hits': [old_hit],
                         'report': {**checkout.data['report'], 'references': [1]}}
        old_message = db.query(Message).filter_by(session_id=checkout.session_id, role='assistant').first()
        old_message.content += ' [1]'
        old_message.meta = {'hits': [old_hit]}
        site = db.get(WebsiteProfile, checkout.site_id)
        site.data = {**site.data, 'doc_ids': [old_gateway, old_pool, 'original-upload']}
        db.commit()

        ensure_visitor(db)
        assert db.get(Document, old_pool).active_version_id == old_pool + '-v2'
        assert db.get(Document, old_gateway).deleted_at is not None
        assert db.get(DocumentChunk, old_gateway + '-v1:c0').payload == old_hit
        assert db.get(DocumentChunk, old_pool + '-v1:c0').payload['text'] == old_pool
        assert checkout.data['report_hits'][0] == old_hit and old_message.meta['hits'][0] == old_hit
        assert checkout.data['report']['references'] == [1, 2, 3, 4]
        assert site.data['doc_ids'] == [old_pool, 'original-upload']
        assert db.get(Document, 'original-upload').active_version_id == 'original-upload-v1'
        uploaded_version = db.get(DocumentVersion, 'original-upload-v1')
        assert uploaded_version.original_path == str(pdf)
        assert hashlib.sha256(pdf.read_bytes()).hexdigest() == uploaded_version.content_hash

        version_count = db.query(DocumentVersion).count()
        first_answer = old_message.content
        ensure_visitor(db)
        assert db.query(DocumentVersion).count() == version_count
        assert old_message.content == first_answer
    engine.dispose()


def test_guest_has_one_recorded_sandbox_and_no_seeded_drills(client, enable_drill):
    headers = visitor_login(client)
    assert client.get('/api/workspace/sessions', headers=headers).json()['items'] == []
    replay = client.get('/api/managed/demo-replay', headers=headers).json()
    assert replay['incident']['after'] == [200, 200]


def test_visitor_logout_only_revokes_current_session(client):
    first, second = visitor_login(client), visitor_login(client)
    assert client.post('/auth/logout', headers=first).status_code == 200
    assert client.get('/auth/me', headers=first).status_code == 401
    assert client.get('/auth/me', headers=second).status_code == 200


def test_disabled_visitor_hides_entry_and_rejects_existing_token(client, monkeypatch):
    visitor = visitor_login(client)
    monkeypatch.setattr(get_settings(), 'visitor_enabled', False)
    assert client.get('/auth/options').json()['guest_enabled'] is False
    assert client.post('/auth/guest').status_code == 403
    assert client.get('/auth/me', headers=visitor).status_code == 403
    assert client.post('/auth/logout', headers=visitor).status_code == 200


def test_demo_chart_windows_share_samples_and_preserve_checkout_peak(client):
    from datetime import datetime

    headers = visitor_login(client)
    url = '/api/managed/sites/visitor-example-site/metrics-series'
    replay = client.get('/api/managed/sites/visitor-demo-docker-replay/metrics-series?range=7d', headers=headers).json()
    assert replay['range'] == '2h'
    assert (datetime.fromisoformat(replay['until']) - datetime.fromisoformat(replay['from'])).total_seconds() == 7200
    seen = {}
    for window, minutes, count in [('30m', 30, 61), ('1h', 60, 61), ('24h', 1440, 289), ('7d', 10080, 337)]:
        chart = client.get(url, params={'range': window}, headers=headers).json()
        assert chart['range'] == window and chart['source'] == 'demo'
        assert (datetime.fromisoformat(chart['until']) - datetime.fromisoformat(chart['from'])).total_seconds() == 60 * minutes
        for key, panel in chart['panels'].items():
            points = panel['series'][0]['points']
            assert len(points) >= count and len({value for _, value in points}) > 4
            assert points[0][0] == chart['from'] and points[-1][0] == chart['until']
            for at, value in points:
                assert seen.setdefault((key, at), value) == value
        assert [s['unit'] for s in chart['panels']['disk']['series']] == ['%', 'Count/s']
        latency = chart['panels']['latency']['series'][0]['points']
        assert latency[-1][1] == 286
        if window != '30m':
            assert max(value for _, value in latency) == 2410


def test_visitor_full_visibility_overview_topology_and_metrics_series(client):
    owner = register(client, 'metrics_isolation_owner', 'pass123456')
    own_site = client.post('/api/support/sites', headers=owner, json={'name': '私有站点'}).json()['id']
    headers = visitor_login(client)

    control = client.get('/api/managed/control', headers=headers).json()
    assert control['online'] == 3 and control['total'] == 3 and control['demo_agents'] is True

    overview = client.get('/api/managed/overview', headers=headers).json()
    demo_rows = [row for row in overview if row['id'].startswith('visitor-')]
    assert {row['name'] for row in demo_rows} == {'山岚户外商城', '禾账商户服务台', '栖木售后帮助中心'}
    for row in demo_rows:
        assert len(row['history']) == 5
        assert row['node']['online'] is True and row['node']['demo'] is True
        assert row['node']['metrics']['cpu_pct'] > 0
        assert len(row['node']['containers']) >= 5
        topo = client.get(f"/api/managed/sites/{row['id']}/topology", headers=headers).json()['data']
        assert len(topo['routes']) >= 2 and len(topo['compose_services']) >= 4
    for site_id, expected_source in (('visitor-demo-docker-replay', 'replay'), ('visitor-example-site', 'demo')):
        series = client.get(f'/api/managed/sites/{site_id}/metrics-series?range=1h', headers=headers).json()
        assert series['source'] == expected_source
        for key in ('cpu', 'memory', 'latency', 'disk'):
            assert series['panels'][key]['series'][0]['points']

    assert client.get(f'/api/managed/sites/{own_site}/metrics-series', headers=headers).status_code == 404
