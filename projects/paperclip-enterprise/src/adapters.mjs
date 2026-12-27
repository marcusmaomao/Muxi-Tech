// The fault hook runs before each mutation. Only successful calls enter the log.
export function mockAdapters(fault = () => {}) {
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
  return { calls, paperclip, oa: adapter('oa'), ledger: adapter('ledger') }
}
