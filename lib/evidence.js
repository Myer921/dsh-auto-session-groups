import { createHash } from 'node:crypto'
import { service } from './runtime.js'

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
}

function compact(value, limit = 320) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length <= limit ? text : text.slice(0, limit - 1) + '…'
}

function pickSnippets(messages, count = 5) {
  if (messages.length <= count) return messages
  const middle = Math.floor(messages.length / 2)
  const indexes = [...new Set([0, 1, middle, messages.length - 2, messages.length - 1])]
  return indexes.filter(index => index >= 0 && index < messages.length).map(index => messages[index])
}

function latestTitle(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'session/title') {
      return {
        title: String(event.data?.title ?? ''),
        eventSeq: Number(event.seq ?? -1),
        source: String(event.data?.source?.kind ?? ''),
      }
    }
  }
  return { title: '', eventSeq: null, source: '' }
}

function hash(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 24)
}

export async function listInventory(ctx, cfg, scope = 'visible', signal) {
  const query = service(ctx, 'sessionQuery')
  const registry = service(ctx, 'workspaceRegistry')
  if (typeof query?.listSessions !== 'function') throw new Error('sessionQuery.listSessions is unavailable')
  if (typeof registry?.list !== 'function') throw new Error('workspaceRegistry.list is unavailable')
  const records = await query.listSessions(signal)
  const archived = new Set(registry.archivedSessionIds ?? [])
  const workspaceFilter = new Set(cfg.workspaces ?? [])
  const owners = new Map()
  for (const workspace of registry.list()) {
    if (workspaceFilter.size > 0 && !workspaceFilter.has(workspace.path)) continue
    for (const sessionId of workspace.sessionIds ?? []) {
      owners.set(sessionId, {
        workspaceId: workspace.id,
        workspaceTitle: workspace.title,
        workspacePath: workspace.path,
      })
    }
  }
  const rows = []
  for (const record of records) {
    const owner = owners.get(record.header.id)
    if (owner === undefined) continue
    const isArchived = archived.has(record.header.id)
    if (scope === 'visible' && isArchived) continue
    if (cfg.includeSubagents !== true && record.header.origin === 'subagent') continue
    rows.push({
      sessionId: record.header.id,
      header: record.header,
      live: record.live === true,
      persisted: record.persisted === true,
      archived: isArchived,
      ...owner,
    })
  }
  return rows
}

export async function readEvidence(ctx, inventory, cfg, signal) {
  const query = service(ctx, 'sessionQuery')
  if (typeof query?.readSession !== 'function') throw new Error('sessionQuery.readSession is unavailable')
  const snapshot = await query.readSession(inventory.sessionId, signal)
  const events = snapshot.events ?? []
  const title = latestTitle(events)
  const human = []
  const assistant = []
  const toolNames = []
  let lastUserSeq = null
  let lastContentSeq = null
  for (const event of events) {
    if (event?.type !== 'session/title') lastContentSeq = Number(event.seq)
    if (event?.type === 'user/message' && event.data?.source?.kind === 'user') {
      const text = textOf(event.data.content)
      if (text !== '') {
        human.push({ seq: Number(event.seq), text })
        lastUserSeq = Number(event.seq)
      }
    } else if (event?.type === 'assistant/message') {
      const text = textOf(event.data?.message?.content)
      if (text !== '') assistant.push(text)
    } else if (event?.type === 'tool/call' && typeof event.data?.name === 'string') {
      toolNames.push(event.data.name)
    }
  }
  const uniqueTools = [...new Set(toolNames)].slice(0, 20)
  const humanSnippets = pickSnippets(human).map(entry => `用户[${entry.seq}]：${compact(entry.text)}`)
  const assistantSnippets = [assistant[0], assistant.at(-1)]
    .filter((value, index, array) => value !== undefined && array.indexOf(value) === index)
    .map(value => `助手：${compact(value, 280)}`)
  const toolLine = uniqueTools.length > 0 ? `工具：${uniqueTools.join('、')}` : ''
  const lines = [
    `标题：${title.title || '[无标题]'}`,
    `工作区：${inventory.workspaceTitle}`,
    `路径：${inventory.workspacePath}`,
    ...humanSnippets,
    ...assistantSnippets,
    ...(toolLine === '' ? [] : [toolLine]),
  ]
  const maxChars = Math.max(400, Math.min(Number(cfg.evidenceChars) || 1200, 6000))
  let text = lines.join('\n')
  if (text.length > maxChars) text = text.slice(0, maxChars - 1) + '…'
  const lastSeq = events.at(-1)?.seq ?? -1
  return {
    sessionId: inventory.sessionId,
    workspaceId: inventory.workspaceId,
    workspaceTitle: inventory.workspaceTitle,
    workspacePath: inventory.workspacePath,
    title: title.title,
    titleEventSeq: title.eventSeq,
    titleSource: title.source,
    lastUserSeq,
    lastSeq: Number(lastSeq),
    humanCount: human.length,
    assistantCount: assistant.length,
    toolNames: uniqueTools,
    text,
    contentHashBase: hash([inventory.sessionId, lastUserSeq, lastContentSeq].join('|')),
  }
}

export async function readEvidenceMany(ctx, inventory, cfg, { concurrency = 4, signal } = {}) {
  const rows = new Array(inventory.length)
  let cursor = 0
  const worker = async () => {
    for (;;) {
      signal?.throwIfAborted()
      const index = cursor
      cursor += 1
      if (index >= inventory.length) return
      try {
        rows[index] = await readEvidence(ctx, inventory[index], cfg, signal)
      } catch (error) {
        signal?.throwIfAborted()
        rows[index] = {
          sessionId: inventory[index].sessionId,
          workspaceId: inventory[index].workspaceId,
          workspaceTitle: inventory[index].workspaceTitle,
          workspacePath: inventory[index].workspacePath,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }
  }
  const count = Math.max(1, Math.min(Number(concurrency) || 4, inventory.length))
  await Promise.all(Array.from({ length: count }, worker))
  return rows
}
