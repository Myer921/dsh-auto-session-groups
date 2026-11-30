export function modelContext(output, options = {}) {
  const calls = []
  const finish = options.finish ?? { kind: 'stop' }
  return {
    calls,
    llm: {
      listProviders: () => [{ id: 'provider-a' }, { id: 'provider-b' }],
      listModels: async () => [{ id: 'model-a', name: 'Model A' }],
      stream: async function* (request) {
        calls.push(request)
        if (options.error !== undefined) throw options.error
        if (options.chunks !== undefined) {
          for (const chunk of options.chunks) yield chunk
          return
        }
        yield { type: 'text-delta', text: typeof output === 'string' ? output : JSON.stringify(output) }
        yield { type: 'finish', reason: finish }
      },
    },
  }
}

export function memoryStore() {
  const taxonomies = new Map()
  const sessions = new Map()
  const plans = new Map()
  return {
    taxonomies: { get: key => taxonomies.get(key), put: async (key, value) => taxonomies.set(key, value), entries: () => taxonomies.entries() },
    sessions: { get: key => sessions.get(key), put: async (key, value) => sessions.set(key, value), entries: () => sessions.entries() },
    plans: { get: key => plans.get(key), put: async (key, value) => plans.set(key, value), entries: () => plans.entries() },
    getTaxonomy: key => taxonomies.get(key),
    putTaxonomy: async (key, value) => taxonomies.set(key, value),
    getSession: key => sessions.get(key),
    putSession: async (key, value) => sessions.set(key, value),
    getPlan: key => plans.get(key),
    putPlan: async (key, value) => plans.set(key, value),
    listPlans: (limit = 20) => [...plans.entries()].map(([planId, value]) => ({ planId, ...value })).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit),
  }
}

export function titleEvent(seq, title, source = { kind: 'user' }) {
  return { type: 'session/title', seq, time: seq * 1000, data: { title, messageSeqs: [], source } }
}
