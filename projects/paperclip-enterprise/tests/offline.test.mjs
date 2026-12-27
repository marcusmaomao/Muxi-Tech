import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sample, invalid } from './sample.mjs'
import { preflight } from '../src/preflight.mjs'
import { authenticate, issueTestToken } from '../src/auth.mjs'
import { createMockFeishuBridge } from '../src/feishu_bridge.mjs'
import { mockAdapters } from '../src/adapters.mjs'

const check = (data, day = '2026-12-26') =>
  preflight(data, 't1', 'hr', { units: [], people: [], jobs: [] }, day)

test('same names, separate grants, inclusive expiry and disabled people', () => {
  const data = sample()
  const preview = check(data)
  assert.deepEqual(preview.issues, [])
  assert.equal(preview.summary.privilege_increases, 2)
  assert.deepEqual(check(data, '2027-03-31').diff.jobs, ['J01','J02','J03','J04'])
  assert.deepEqual(check(data, '2027-04-01').diff.jobs, ['J01','J02','J04'])
  data.org_unit[0].status = 'disabled'
  assert.deepEqual(check(data).diff.jobs, [])
})

for (const [code, change] of [
  ...invalid,
  ['mixed_source', d => d.person[0].source = 'other'],
  ['invalid_date', d => d.assignment[0].valid_from = '2026-02-30'],
  ['invalid_columns', d => d.person[0].display_name = ' '],
  ['missing_page', d => d.complete = false],
  ['empty_table', d => d.assignment = []]
]) test('preflight reports ' + code, () => {
  const d = sample()
  change(d)
  assert.ok(check(d).issues.some(i => i.code === code && i.row && i.entity && i.reason))
})

test('signed actor identity and claim validation', () => {
  const claims = { tenant_id: 't1', kind: 'worker', worker_id: 'hr' }
  const token = issueTestToken(claims, 'test')
  assert.equal(token, issueTestToken(claims, 'test'))
  assert.equal(authenticate('Bearer ' + token, 'test').actor, 'worker:hr')
  assert.throws(() => authenticate('Bearer ' + token, 'wrong'), { status: 401 })
  for (const invalid of [{ tenant_id: 'a b' }, { kind: 'employee' }, { worker_id: '' }]) {
    const bad = issueTestToken({ ...claims, ...invalid }, 'test')
    assert.throws(() => authenticate('Bearer ' + bad, 'test'), { status: 401 })
  }
})

test('mock adapter faults do not record success', async () => {
  const adapters = mockAdapters(({ system }) => {
    if (system === 'ledger') throw new Error('offline')
  })
  await assert.rejects(adapters.ledger('register', 'ref'), /offline/)
  assert.equal(adapters.calls.length, 0)
  assert.equal((await adapters.oa('check', 'ref')).simulated, true)
})

test('private channel retries preserve existing members and report only new additions', async () => {
  const { paperclip } = mockAdapters(call => {
    if (call.action === 'addMember' && call.member === 'blocked') throw new Error('offline')
  })
  await paperclip.createPrivateChannel('channel')
  assert.equal(await paperclip.addMember('channel', 'original'), true)
  await paperclip.createPrivateChannel('channel')
  assert.equal(await paperclip.addMember('channel', 'original'), false)
  await assert.rejects(paperclip.addMember('channel', 'blocked'), /offline/)
  await paperclip.addMember('channel', 'new')
  await paperclip.removeMember('channel', 'new')
  assert.deepEqual(await paperclip.listMembers('channel'), ['original'])
})

test('mock Feishu failures are single-use and snapshots cannot change membership or delivery history', async () => {
  const feishu = createMockFeishuBridge()
  const input = { name:'room',owner_id:'a',members:['b','a'],group_scope:'internal' }
  feishu.failNextCreateChat('offline')
  await assert.rejects(feishu.createChat(input),/offline/)
  assert.deepEqual(feishu.listChats(),[])
  const { chat_id } = await feishu.createChat(input)
  await feishu.addMembers(chat_id,['c','b'])
  feishu.listChats()[0].members.push('other')
  assert.deepEqual(await feishu.listMembers(chat_id),['a','b','c'])
  feishu.injectDriftMembers(chat_id,['other'])
  feishu.removeMembers(chat_id,['other'])
  assert.deepEqual(await feishu.listMembers(chat_id),['a','b','c'])
  feishu.setChatMembers(chat_id,['a'])
  assert.deepEqual(await feishu.listMembers(chat_id),['a'])
  const payload = { text:'hi' }
  await feishu.sendMessage(chat_id,payload)
  payload.text = 'changed'
  feishu.getOutbox()[0].payload.text = 'changed'
  assert.equal(feishu.getOutbox()[0].payload.text,'hi')
})
