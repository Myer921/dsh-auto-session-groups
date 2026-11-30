import test from 'node:test'
import assert from 'node:assert/strict'
import { parseRoute, candidateRoutes, designTaxonomy, assignEvidence, contentFingerprint } from '../lib/classifier.js'
import { modelContext } from './helpers.mjs'

const cfg = {
  models: ['provider-a/model-a'],
  allowProviders: [],
  denyProviders: [],
  maxFolders: 6,
  minFolderSize: 2,
  confidenceThreshold: 0.75,
  maxTitleBytes: 80,
  maxTokens: 4096,
  timeoutMs: 60000,
  prompt: '',
}

const workspace = { workspaceId: 'ws-1', workspaceTitle: 'Arm64-INIT', workspacePath: '/work/arm64' }
const evidence = [
  { sessionId: 'session-1', title: '分类插件', text: '开发 DSH 自动分类插件', titleEventSeq: 2, contentHashBase: 'a' },
  { sessionId: 'session-2', title: '侧栏分组', text: '为 DSH 侧栏增加抽屉分组', titleEventSeq: 4, contentHashBase: 'b' },
]

test('parseRoute 保留模型 id 内的斜杠', () => {
  assert.deepEqual(parseRoute('commandcode/deepseek/deepseek-v4.1-flash-fast'), {
    provider: 'commandcode',
    model: 'deepseek/deepseek-v4.1-flash-fast',
  })
})

test('候选路由剔除失效 provider', () => {
  const ctx = modelContext('{}')
  const dropped = []
  const routes = candidateRoutes(ctx, { ...cfg, models: ['missing/model', 'provider-a/model-a'] }, dropped)
  assert.deepEqual(routes, [{ provider: 'provider-a', model: 'model-a' }])
  assert.deepEqual(dropped, ['missing'])
})

test('抽屉设计复用已有 id 并拒绝纯动作名', async () => {
  const existing = {
    workspaceId: 'ws-1', path: '/work/arm64', title: 'Arm64-INIT', version: 3, updatedAt: 1,
    folders: [{ id: 'dsh-plugins', name: 'DSH 与插件', description: '旧描述', aliases: ['插件'], createdAt: 1, updatedAt: 1 }],
  }
  const ctx = modelContext({
    folders: [
      { id: 'new-id', name: '插件', description: 'DSH 插件与前端', aliases: ['扩展'] },
      { id: 'dev', name: '开发', description: '不应该保留', aliases: [] },
    ],
    retired_folder_ids: [],
  })
  const result = await designTaxonomy(ctx, workspace, evidence, existing, cfg)
  assert.equal(result.taxonomy.folders.length, 1)
  assert.equal(result.taxonomy.folders[0].id, 'dsh-plugins')
  assert.equal(result.taxonomy.folders[0].name, 'DSH 与插件')
  assert.equal(result.taxonomy.version, 4)
})

test('归类输出覆盖每个会话并过滤低置信度', async () => {
  const taxonomy = {
    workspaceId: 'ws-1', path: '/work/arm64', title: 'Arm64-INIT', version: 1, updatedAt: 1,
    folders: [{ id: 'dsh-plugins', name: 'DSH 与插件', description: '', aliases: [], createdAt: 1, updatedAt: 1 }],
  }
  const ctx = modelContext({
    assignments: [
      { session_id: 'session-1', folder_id: 'dsh-plugins', title: '自动分类抽屉', confidence: 0.95, reason: '持续开发分类插件' },
      { session_id: 'session-2', folder_id: 'dsh-plugins', title: '侧栏分组', confidence: 0.4, reason: '证据不足' },
    ],
  })
  const result = await assignEvidence(ctx, workspace, evidence, taxonomy, cfg)
  assert.equal(result.items[0].status, 'pending')
  assert.equal(result.items[0].afterTitle, 'DSH 与插件/自动分类抽屉')
  assert.equal(result.items[1].status, 'skipped')
  assert.equal(result.items[1].afterTitle, null)
})

test('finish=error 即使带完整 JSON 也拒绝提交', async () => {
  const ctx = modelContext({ folders: [] }, { finish: { kind: 'error', failure: { code: 'provider-error' } } })
  await assert.rejects(() => designTaxonomy(ctx, workspace, evidence, undefined, cfg), /终态 error/)
})

test('模型限流时自动退避重试', async () => {
  const ctx = modelContext({ folders: [{ id: 'dsh', name: 'DSH 插件', description: '插件开发', aliases: [] }] })
  let calls = 0
  ctx.llm.stream = async function* () {
    calls += 1
    if (calls === 1) {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: '429 Too many requests' } } }
      return
    }
    yield { type: 'text-delta', text: JSON.stringify({ folders: [{ id: 'dsh', name: 'DSH 插件', description: '插件开发', aliases: [] }] }) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const result = await designTaxonomy(ctx, workspace, evidence, undefined, cfg)
  assert.equal(calls, 2)
  assert.equal(result.taxonomy.folders[0].name, 'DSH 插件')
})

test('maxTitleBytes 为前缀留出预算', async () => {
  const taxonomy = {
    workspaceId: 'ws-1', path: '/work/arm64', title: 'Arm64-INIT', version: 1, updatedAt: 1,
    folders: [{ id: 'long', name: '一二三四五六七八九十十一十二', description: '', aliases: [], createdAt: 1, updatedAt: 1 }],
  }
  const ctx = modelContext({
    assignments: [{ session_id: 'session-1', folder_id: 'long', title: '这是一个很长的叶子标题', confidence: 0.95, reason: '' }],
  })
  const result = await assignEvidence(ctx, workspace, [evidence[0]], taxonomy, { ...cfg, maxTitleBytes: 24 })
  assert.equal(result.items[0].status, 'skipped')
  assert.equal(result.items[0].afterTitle, null)
})

test('allowNewGroups=false 时复用 taxonomy 且不调用模型', async () => {
  const existing = {
    workspaceId: 'ws-1', path: '/work/arm64', title: 'Arm64-INIT', version: 3, updatedAt: 1,
    folders: [{ id: 'f1', name: '固定抽屉', description: '', aliases: [], createdAt: 1, updatedAt: 1 }],
  }
  const ctx = modelContext('should not be called')
  const result = await designTaxonomy(ctx, workspace, evidence, existing, { ...cfg, allowNewGroups: false })
  assert.equal(result.taxonomy.version, 3)
  assert.equal(ctx.calls.length, 0)
})

test('内容指纹随 taxonomy 版本变化', () => {
  const taxonomy = { version: 1, folders: [] }
  const next = { version: 2, folders: [] }
  assert.notEqual(contentFingerprint(evidence[0], taxonomy, cfg), contentFingerprint(evidence[0], next, cfg))
})
