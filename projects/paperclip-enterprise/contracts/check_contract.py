"""检查关键接口样例及约束，不发起网络请求。不替代联调或完整 OpenAPI 规范验证。"""
import json, re, csv
from pathlib import Path
from jsonschema import Draft202012Validator, FormatChecker
base=Path(__file__).resolve().parent
def read(f):
    return json.loads((base/f).read_text(encoding='utf8'))
spec=read('openapi.json')
schemas=spec['components']['schemas']
for k,v in schemas.items():
    Draft202012Validator.check_schema(v)
ops=set()
def validator(schema):
    return Draft202012Validator({**schema,"components":spec['components']},format_checker=FormatChecker())
writes=0
for p,methods in spec['paths'].items():
    assert p.startswith('/v1/')
    for verb,op in methods.items():
        assert op['operationId'] not in ops
        ops.add(op['operationId'])
        assert op['security'] and all(set(r) <= {'employee','worker'} and r for r in op['security'])
        path={d['name'] for d in op['parameters'] if d['in']=='path' and d['required']}
        assert path==set(re.findall(r'\{(.*?)\}',p))
        headers={d['name'] for d in op['parameters'] if d['in']=='header' and d['required']}
        if verb=='post':
            assert '202' in op['responses'] and 'Idempotency-Key' in headers
            if path:
                assert 'If-Match' in headers
            body=op['requestBody']['content']['application/json']
            v=validator(body['schema'])
            v.validate(body['example'])
            assert not v.is_valid({**body['example'],'tenant_id':'untrusted'})
            writes+=1
        else:
            assert verb=='get' and 'ETag' in op['responses']['200']['headers']
        for entry in op['responses'].values():
            assert entry['content']['application/json']['schema']['$ref'].split('/')[-1] in schemas
assert len(ops)==21
sample=dict(business_no='Q-017',version_no=3,action='register_quote',state='VERIFIED',snapshot_digest='example',oa_instance='OA-0001',registration_id='REG-0001',verified_at='2026-12-26T10:00:00+08:00',evidence_refs=['proof-1'])
v=validator(schemas['Receipt'])
v.validate(sample)
for k in ['verified_at','oa_instance','registration_id']:
    assert not v.is_valid({**sample,k:None})
assert not v.is_valid({**sample,'evidence_refs':[]})
m=read('oa/mapping.json')
assert m['live_calls']==m['send_external']==False and m['action']==sample['action']
assert m['example']==m['ledger']['create_body']['fields']
assert set(m['example'])==set(m['ledger']['search_body']['field_names'])==set(m['ledger']['local_verified_fields'])
assert [i['value'] for i in json.loads(m['approval']['create_body']['form'])]==[str(t) for t in m['example'].values()]
a=m['example']
assert (a['price_fen']-a['cost_fen'])*100==15*a['price_fen'] and m['policy']['margin_threshold_bps']==1800
tests=list(csv.DictReader((base/'acceptance.csv').open(encoding='utf-8-sig')))
assert len(tests)==42 and all(r['实际状态']=='待现场验证' for r in tests)
assert {f'FR{i:02}' for i in range(1,28)}<=set(re.findall('FR[0-9]{2}',' '.join(r['需求编号'] for r in tests)))
assert len(read('sources.json'))==63
print(f'PASS  {len(ops)} 个端点、{writes} 个请求示例、{len(schemas)} 个结构、回执必要字段、OA 六项数据、42 条验收覆盖。仅离线。')
