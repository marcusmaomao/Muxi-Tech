// Local simulation only. Tests can inject a failure before recording a call.
export function mockAdapters(fault = () => {}) {
  const calls = []
  function adapter(system) {
    return async (action, reference) => {
      const call = { system, action, reference }
      await fault(call)
      calls.push(call)
      return { simulated: true, ...call }
    }
  }
  return { calls, paperclip: adapter('paperclip'), oa: adapter('oa'), ledger: adapter('ledger') }
}
