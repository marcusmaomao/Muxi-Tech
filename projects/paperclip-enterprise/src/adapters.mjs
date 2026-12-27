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
  return { calls, paperclip, oa, ledger: adapter('ledger') }
}
