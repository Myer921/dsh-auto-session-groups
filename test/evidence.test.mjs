import test from 'node:test'
import assert from 'node:assert/strict'
import { listInventory, readEvidence } from '../lib/evidence.js'
import { titleEvent } from './helpers.mjs'

function textEvent(seq, text, source = { kind: 'user' }) {
  return { type: 'user/message', seq, time: seq * 1000, data: { source, content: [{ type: 'text', text }] } }
}

function assistantEvent(seq, text) {
  return { type: 'assistant/message', seq, time: seq * 1000, data: { message: { content: [{ type: 'text', text }] }, stream: [] } }
}

test('范围过滤只保留工作区内可见会话', async () => {
  const records = [
    { header: { id: 'session-1', origin: 'user' }, live: true, persisted: true },
    { header: { id: 'session-2', origin: 'user' }, live: false, persisted: true },
    { header: { id: 'session-3', origin: 'subagent' }, live: true, persisted: true },
    { header: { id: 'session-4', origin: 'user' }, live: true, persisted: true },
  ]
  const ctx = {
    get: key => key === 'sessionQuery' ? { listSessions: async () => records } : undefined,
    workspaceRegistry: {
      archivedSessionIds: ['session-2'],
      list: () => [{ id: 'ws-1', title: 'W1', path: '/w1', sessionIds: ['session-1', 'session-2', 'session-3'] }],
    },
  }
  const visible = await listInventory(ctx, { workspaces: [], includeSubagents: false }, 'visible')
  assert.deepEqual(visible.map(row => row.sessionId), ['session-1'])
  const all = await listInventory(ctx, { workspaces: [], includeSubagents: true }, 'all-workspaces')
  assert.deepEqual(all.map(row => row.sessionId), ['session-1', 'session-2', 'session-3'])
})

test('证据只读取真人消息并包含助手与工具摘要', async () => {
  const events = [
    textEvent(0, '合成上下文', { kind: 'memory-context' }),
    textEvent(1, '第一个真实需求'),
    assistantEvent(2, '助手结论'),
    { type: 'tool/call', seq: 3, time: 3000, data: { name: 'read_file', arguments: '{}' } },
    textEvent(4, '最后一条真实需求'),
    titleEvent(5, '旧标题'),
  ]
  const ctx = {
    get: key => key === 'sessionQuery' ? { readSession: async () => ({ events }) } : undefined,
  }
  const result = await readEvidence(ctx, {
    sessionId: 'session-1', workspaceId: 'ws-1', workspaceTitle: 'W1', workspacePath: '/w1',
  }, { evidenceChars: 1200 })
  assert.match(result.text, /第一个真实需求/)
  assert.match(result.text, /最后一条真实需求/)
  assert.doesNotMatch(result.text, /合成上下文/)
  assert.match(result.text, /助手结论/)
  assert.match(result.text, /read_file/)
  assert.equal(result.title, '旧标题')
  assert.equal(result.titleEventSeq, 5)
  assert.equal(result.lastUserSeq, 4)
})

test('摘要字符上限生效', async () => {
  const events = [textEvent(0, '长'.repeat(5000)), titleEvent(1, '标题')]
  const ctx = { get: key => key === 'sessionQuery' ? { readSession: async () => ({ events }) } : undefined }
  const result = await readEvidence(ctx, { sessionId: 's', workspaceId: 'w', workspaceTitle: 'W', workspacePath: '/w' }, { evidenceChars: 400 })
  assert.ok(result.text.length <= 400)
})
