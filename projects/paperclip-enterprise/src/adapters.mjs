import { createLiveFeishuBridge, createMockFeishuBridge } from './feishu_bridge.mjs'
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { canonical } from './common.mjs'

// The fault hook runs before each mutation. Only successful calls enter the log.
export function mockAdapters(fault = () => {}, signingKey = process.env.PCX_OA_SIGNING_KEY || randomBytes(32)) {
  const calls = [], channels = new Map()
  function adapter(system) {
    return async (action, reference, details) => {
      const call = { system, action, reference, ...details }
      await fault(call)
      calls.push(call)
      return { simulated: true, ...call }
    }
  }
  const paperclip = adapter('paperclip')
  paperclip.discuss = (channel, message) => paperclip('discussion', channel, { message })
  paperclip.createPrivateChannel = async ref => {
    await paperclip('createPrivateChannel', ref)
    if (!channels.has(ref)) channels.set(ref, new Set())
    return ref
  }
  paperclip.addMember = async (ref, member, index) => {
    await paperclip('addMember', ref, { member, index })
    const members = channels.get(ref)
    if (members.has(member)) return false
    members.add(member)
    return true
  }
  paperclip.listMembers = async ref => {
    await paperclip('listMembers', ref)
    return [...channels.get(ref)]
  }
  paperclip.removeMember = async (ref, member) => {
    await paperclip('removeMember', ref, { member })
    return channels.get(ref).delete(member)
  }
  const oa = adapter('oa'), sheets = new Map(), instances = new Map()
  oa.signWebhook = body => createHmac('sha256', signingKey).update(canonical(body)).digest('hex')
  oa.verifyWebhookSignature = (body, hmacVal) => typeof hmacVal === 'string' && /^[a-f0-9]{64}$/.test(hmacVal) &&
    timingSafeEqual(Buffer.from(oa.signWebhook(body)), Buffer.from(hmacVal))
  oa.findByRequestNo = async ref => {
    await oa('findByRequestNo', ref)
    return sheets.get(ref)?.sheet
  }
  oa.createApproval = async (ref, packet) => {
    await oa('createApproval', ref, packet)
    if (!sheets.has(ref)) {
      const sheet = { instance_ref: randomUUID(), request_no: ref, ...packet }
      const entry = { sheet, nodes: [] }
      sheets.set(ref, entry)
      instances.set(sheet.instance_ref, entry)
    }
    const { sheet } = sheets.get(ref)
    await fault({ system: 'oa', action: 'createResponse', reference: ref, ...sheet })
    if (oa.dropNextResponse) {
      oa.dropNextResponse = false
      throw new Error('OA response lost')
    }
    return sheet
  }
  oa.addNode = (ref, node) => instances.get(ref).nodes.push({ ...node })
  oa.getApprovalNodes = async ref => {
    await oa('getApprovalNodes', ref)
    return structuredClone(instances.get(ref).nodes)
  }
  oa.cancelApproval = async ref => {
    await oa('cancelApproval', ref)
    instances.get(ref).sheet.cancelled = true
  }
  const ledger = adapter('ledger'), records = new Map()
  Object.assign(ledger, { dropNextResponse: false, corruptReadback: null, unreachable: false,
    failNextNotify: false, writeCount: 0 })
  ledger.listRecords = () => structuredClone([...records.values()])
  ledger.count = () => records.size
  ledger.registerQuote = async record => {
    const { tenant_id, business_no, version_no, action } = record
    const ref = JSON.stringify([tenant_id,business_no,version_no,action])
    ledger.writeCount++
    await ledger('registerQuote',ref)
    if (!records.has(ref)) records.set(ref, { ...record, registration_id: randomUUID(),
      registered_at: new Date().toISOString() })
    if (ledger.dropNextResponse) {
      ledger.dropNextResponse = false
      throw new Error('Ledger response lost')
    }
    return { ...records.get(ref) }
  }
  function read(record) {
    if (!record) return null
    const copy = { ...record }, fault = ledger.corruptReadback
    return Object.assign(copy, typeof fault === 'function' ? fault(copy) : fault)
  }
  ledger.readback = async id => {
    await ledger('readback',id)
    return read([...records.values()].find(r => r.registration_id === id))
  }
  ledger.lookupByBusinessKey = async (tenant, business, version, action) => {
    const ref = JSON.stringify([tenant,business,version,action])
    await ledger('lookupByBusinessKey',ref)
    if (ledger.unreachable) throw new Error('Ledger unavailable')
    return read(records.get(ref))
  }
  ledger.notify = async payload => {
    if (ledger.failNextNotify) {
      ledger.failNextNotify = false
      throw new Error('Notification failed')
    }
    return ledger('notify',payload.registration_id)
  }
  const feishu = process.env.FEISHU_BRIDGE_MODE === 'live' ? createLiveFeishuBridge() : createMockFeishuBridge()
  return { calls, paperclip, oa, ledger, feishu }
}
