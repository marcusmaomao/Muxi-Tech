#!/usr/bin/env python3
"""只读检查 Q017 v3 的示例约定。不会请求 Paperclip、读取凭据或写 OA。"""
import json
import sys
from pathlib import Path

PIN = 'f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7'
ROOM = 'quotes/q017'
COMPANY = '/api/companies/{{companyId}}/'
ISSUE = '/api/issues/{{%sId}}/'
MEMBERS = COMPANY + 'channels/members'
LIST = MEMBERS + '?channel=quotes%2Fq017'
STREAM = COMPANY + 'events/stream?channel=quotes%2Fq017'
CLAIM = COMPANY + 'tasks/claim'
TOKEN = 'X-Paperclip-Claim-Token'
USER, FINANCE = '发起人', '财务复核人'
STEPS = ('create initialMembers finance add_price add_terms add_cost add_check verifyMembers '
         'stream discuss batch fetchLease termsLease renew handoff costLease termsDone '
         'costDone reviewLease confirm approve resumeLease reviewDone').split()
CASES = dict(wrongScope=403, outsider=404, forbiddenInvite=403, badPost=403,
             replay=200, keyConflict=409, cycle=422, tooSoon=409, empty=204,
             staleStage=409, expired=409, release=200, fail=200, staleResult=409,
             missingSchema=422, agentApproval=403, decline=200, duplicateDecision=409,
             noEvents=403, reconnect=200)


def require(ok, label):
    if not ok:
        raise ValueError(label)


def unique(pairs):
    obj = {}
    for key, value in pairs:
        require(key not in obj, 'JSON 重复字段 ' + key)
        obj[key] = value
    return obj


def validate(doc):
    require(doc['commit'] == PIN and doc['release'] == 'v2026.1221.0', '版本不符')
    require(doc['mode'] == 'offline-example' and doc['channel'] == ROOM
            and doc['scenario'] == 'Q017 v3', '示例范围不符')
    require([x['id'] for x in doc['steps']] == STEPS, '主线缺失、重名或顺序不符')
    require(len(doc['cases']) == len(CASES)
            and {x['id']: x['expect'] for x in doc['cases']} == CASES, '分支缺失或状态码不符')
    rows = {x['id']: x for x in doc['steps'] + doc['cases']}
    for key, step in rows.items():
        fields = {'id', 'method', 'path', 'actor', 'expect', 'headers', 'body'}
        if key in CASES:
            fields.update(('when', 'action', 'code'))
            require(step['when'] and step['action'], key + ' 缺少前提或处置办法')
        require(set(step) <= fields, key + ' 非预期元数据')
        require(step['method'] == ('POST' if 'body' in step else 'GET'), key + ' 请求方式')
        require(set(step.get('headers', {})) <= {'Accept', 'Last-Event-ID', TOKEN}, key + ' 请求头')

    def check(key, actor, path, fields='', status=200, headers=None):
        x = rows[key]
        require((x['actor'], x['path'], x['expect']) == (actor, path, status), key + ' 身份、路径或状态')
        require(x.get('headers', {}) == (headers or {}), key + ' 请求头与租约来源')
        body = x.get('body', {})
        require(set(body) == set(fields.split()) and bool(fields) == ('body' in x), key + ' 正文字段')
        require(body.get('channel', ROOM) == ROOM, key + ' 频道不符')
        for field, val in body.items():
            if field in ('text', 'message', 'title', 'reason', 'note', 'comment', 'prompt', 'idempotencyKey'):
                require(isinstance(val, str) and val.strip(), key + ' 空字段 ' + field)
        return body

    def leased(key, lease, issue, suffix, fields, status=200):
        body = check(key, rows[lease]['actor'], ISSUE % issue + suffix,
                     'claimEpoch ' + fields, status, {TOKEN: '{{' + lease + '.claimToken}}'})
        require(body['claimEpoch'] == '{{' + lease + '.claimEpoch}}', key + ' 租约代次')
        return body

    create = check('create', USER, COMPANY + 'channels', 'path visibility defaultProjectId', 201)
    require(create == dict(path=ROOM, visibility='private', defaultProjectId='{{projectId}}'), '建房须私有且绑定项目')
    for key in ['initialMembers', 'verifyMembers']:
        check(key, USER, LIST)
    require(check('finance', USER, MEMBERS, 'channel userId', 201)['userId'] == '{{financeUserId}}', '财务身份')
    for agent in ('price', 'terms', 'cost', 'check'):
        require(check('add_' + agent, USER, MEMBERS, 'channel agent', 201)['agent'] == '@' + agent, '成员不符')
    sse = {'Accept': 'text/event-stream'}
    check('stream', USER, STREAM + '&after=evt_0', headers=sse)
    post = check('discuss', USER, COMPANY + 'channels/posts', 'channel text idempotencyKey', 201)
    plan = check('batch', USER, COMPANY + 'issues/batch', 'channel idempotencyKey tasks', 201)
    require(post['idempotencyKey'] == 'q017-v3-discussion' and plan['idempotencyKey'] == 'q017-v3-plan', '版本与幂等键')
    tasks = {t['key']: t for t in plan['tasks']}
    require(len(plan['tasks']) == 3 and set(tasks) == {'price', 'terms', 'review'}, '任务集合')
    for key, stage in [('price', 'fetch'), ('terms', 'terms'), ('review', 'review')]:
        t = tasks[key]
        needs = ['price', 'terms'] if key == 'review' else []
        require(set(t) == {'key', 'title', 'labels'} | ({'needs'} if needs else set()), key + ' 任务字段')
        require(t['labels'] == {'stage': stage, 'rev': 'v3'} and t['title'].strip()
                and t.get('needs', []) == needs, key + ' 依赖或任务标签')

    for key, actor, stage in [('fetchLease', '@price', 'fetch'), ('termsLease', '@terms', 'terms'),
                              ('costLease', '@cost', 'cost'), ('reviewLease', '@check', 'review')]:
        wanted = dict(channel=ROOM, labels=['stage=' + stage, 'rev=v3'], ready=True, leaseSec=300, waitSec=15)
        if key == 'costLease':
            wanted['assignee'] = 'me'
        body = check(key, actor, CLAIM, ' '.join(wanted))
        require(body == wanted and body['ready'] is True, key + ' 领取范围')
    require(leased('renew', 'fetchLease', 'price', 'claim/renew', 'leaseSec')['leaseSec'] == 300, '续租时长')
    hand = leased('handoff', 'fetchLease', 'price', 'handoff', 'assignee status ifLabels labels comment')
    require(hand['ifLabels'] == tasks['price']['labels'] and hand['labels'] == {'stage': 'cost'}
            and hand['assignee'] == '@cost' and hand['status'] == 'todo' and '{{priceRef}}' in hand['comment'], '顺序交接')
    for key, lease, issue, ref in [('termsDone', 'termsLease', 'terms', 'termsRef'),
                                   ('costDone', 'costLease', 'price', 'costRef'),
                                   ('reviewDone', 'resumeLease', 'review', 'digest')]:
        body = leased(key, lease, issue, 'claim/complete', 'message')
        require('{{' + ref + '}}' in body['message'] and 'Q017 v3' in body['message'], key + ' 结果引用')
    confirm = leased('confirm', 'reviewLease', 'review', 'confirm',
                     'prompt humanOnly continuationPolicy idempotencyKey')
    require(confirm['humanOnly'] is True and confirm['continuationPolicy'] == 'requeue_on_resolve'
            and confirm['idempotencyKey'] == 'q017-v3-confirm-{{digest}}'
            and all(t in confirm['prompt'] for t in ('Q017 v3', '{{digest}}', '{{draftRef}}')), '真人确认和版本绑定')
    review = ISSUE % 'review'
    require(check('approve', FINANCE, review + 'approve', 'interactionId note')['interactionId']
            == '{{confirm.id}}', '通过必须指定确认记录')
    require(check('resumeLease', '@check', CLAIM, 'issueId leaseSec') ==
            dict(issueId='{{reviewId}}', leaseSec=300), '恢复后须重新领取')

    for key, origin in [('wrongScope', 'create'), ('outsider', 'verifyMembers'),
                        ('forbiddenInvite', 'add_cost'), ('replay', 'batch'),
                        ('tooSoon', 'resumeLease'), ('empty', 'reviewLease'),
                        ('expired', 'renew'), ('agentApproval', 'approve'),
                        ('duplicateDecision', 'approve'), ('noEvents', 'stream')]:
        expected_actor = {'outsider': '未入群同事', 'forbiddenInvite': FINANCE, 'agentApproval': '@check'}
        src, row = rows[origin], rows[key]
        require(row['actor'] == expected_actor.get(key, src['actor'])
                and all(row.get(f) == src.get(f) for f in ('method', 'path', 'body', 'headers')), key + ' 分支关联')
    require(check('badPost', USER, COMPANY + 'channels/posts', 'channel text status', 403)['status'] == 'todo', '发帖越权')
    changed = check('keyConflict', USER, COMPANY + 'issues/batch', 'channel idempotencyKey tasks', 409)
    require(changed['idempotencyKey'] == plan['idempotencyKey'] and changed['tasks'] != plan['tasks'], '幂等冲突')
    cycle = check('cycle', USER, COMPANY + 'issues/batch', 'channel idempotencyKey tasks', 422)
    require(cycle['idempotencyKey'] != plan['idempotencyKey'] and cycle['tasks'][0]['needs'] == ['review']
            and 'price' in cycle['tasks'][2]['needs'], '循环依赖')
    stale = leased('staleStage', 'fetchLease', 'price', 'handoff', 'assignee status ifLabels labels comment', 409)
    require(stale['ifLabels'] != hand['ifLabels'], '标签冲突')
    leased('release', 'fetchLease', 'price', 'claim/release', 'comment')
    require(leased('fail', 'termsLease', 'terms', 'claim/fail', 'reason requeue')['requeue'] is False, '失败停止')
    leased('staleResult', 'reviewLease', 'review', 'claim/complete', 'message', 409)
    schema = leased('missingSchema', 'termsLease', 'terms', 'claim/complete', 'resultSchema data', 422)
    require(schema['resultSchema'] == 'quoteterms@1' and schema['data']['revision'] == 'v3', '结果结构')
    require(check('decline', FINANCE, review + 'reject', 'interactionId reason')['interactionId']
            == '{{confirm.id}}', '驳回指定记录')
    check('reconnect', USER, STREAM, headers={**sse, 'Last-Event-ID': '{{lastEventId}}'})


if __name__ == '__main__':
    try:
        source = Path(__file__).with_name('requests.json')
        validate(json.loads(source.read_text(encoding='utf-8'), object_pairs_hook=unique))
    except (ValueError, OSError, KeyError, TypeError, AttributeError, IndexError) as exc:
        sys.exit('示例检查失败 — ' + str(exc))
    print(f'离线校验通过，主线 {len(STEPS)} 步，分支 {len(CASES)} 例。未调用 Paperclip 或 OA。')
