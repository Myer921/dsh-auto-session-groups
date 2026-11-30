import test from 'node:test'
import assert from 'node:assert/strict'
import { readConfig, validatePatch, applyFolderSizeGuard, usedFolderIds, organize } from '../lib/index.js'
import { memoryStore, titleEvent } from './helpers.mjs'

function userEvent(seq, text) {
  return { type: 'user/message', seq, time: seq * 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }
}

function fallbackContext(entries) {
  const records = entries.map(entry => ({ header: { id: entry.sessionId, origin: 'user' }, live: true, persisted: true }))
  const logs = Object.fromEntries(entries.map(entry => [entry.sessionId, [userEvent(0, entry.text), titleEvent(1, entry.title)]]))
  const outputs = [
    { folders: [{ id: 'general', name: '通用任务', description: '不属于专用抽屉的任务', aliases: [] }], retired_folder_ids: [] },
    { assignments: entries.map(entry => ({ session_id: entry.sessionId, folder_id: null, title: entry.title, confidence: 0, reason: entry.reason })) },
  ]
  let call = 0
  const ctx = {
    sessions: { get: () => undefined },
    llm: {
      listProviders: () => [{ id: 'provider-a' }],
      stream: async function* () {
        const output = outputs[Math.min(call, outputs.length - 1)]
        call += 1
        yield { type: 'text-delta', text: JSON.stringify(output) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    get: key => {
      if (key === 'sessionQuery') return {
        listSessions: async () => records,
        readSession: async id => ({ events: logs[id] }),
      }
      if (key === 'workspaceRegistry') return {
        archivedSessionIds: [],
        list: () => [{ id: 'ws-fallback', title: 'Fallback', path: '/fallback', sessionIds: entries.map(entry => entry.sessionId) }],
      }
      return undefined
    },
  }
  return ctx
}

test('配置读取把标题上限限制在 DSH 的 80 字节', () => {
  const cfg = readConfig({ maxTitleBytes: 200, concurrency: 99, confidenceThreshold: 2 })
  assert.equal(cfg.maxTitleBytes, 80)
  assert.equal(cfg.concurrency, 8)
  assert.equal(cfg.confidenceThreshold, 1)
})

test('设置补丁允许模型 id 内带斜杠', () => {
  const patch = validatePatch({ models: ['commandcode/deepseek/deepseek-v4.1-flash-fast'] })
  assert.equal(patch.models[0], 'commandcode/deepseek/deepseek-v4.1-flash-fast')
})

test('设置补丁拒绝空数字与越界值', () => {
  assert.throws(() => validatePatch({ confidenceThreshold: '' }), /不能为空/)
  assert.throws(() => validatePatch({ maxTitleBytes: 200 }), /24–80/)
})

test('内容指纹随当前模型配置变化', () => {
  const a = validatePatch({ models: ['provider-a/model-a'] })
  const b = validatePatch({ models: ['provider-a/model-b'] })
  assert.notDeepEqual(a, b)
})

test('新抽屉成员不足时保留原分类', () => {
  const plan = {
    items: [{ sessionId: 's1', workspaceId: 'w1', folderId: 'new', status: 'pending', confidence: 0.8, afterTitle: '新抽屉/标题' }],
  }
  applyFolderSizeGuard(plan, new Map(), { minFolderSize: 2 })
  assert.equal(plan.items[0].status, 'ungrouped')
  assert.equal(plan.items[0].afterTitle, null)
})

test('taxonomy 保留已归类但本轮跳过的抽屉', () => {
  const plan = {
    items: [
      { workspaceId: 'w1', folderId: 'pending', status: 'pending', afterTitle: '抽屉甲/标题' },
      { workspaceId: 'w1', folderId: 'skipped', status: 'skipped', afterTitle: '抽屉乙/标题' },
      { workspaceId: 'w1', folderId: 'low-confidence', status: 'skipped', afterTitle: null },
      { workspaceId: 'w1', folderId: 'failed', status: 'failed', afterTitle: '抽屉丙/标题' },
      { workspaceId: 'w2', folderId: 'other', status: 'pending', afterTitle: '其他/标题' },
    ],
  }
  assert.deepEqual([...usedFolderIds(plan, 'w1')], ['pending', 'skipped'])
})

test('dryRun 生成计划但不写 taxonomy 和标题', async () => {
  const records = [
    { header: { id: 'session-1', origin: 'user' }, live: true, persisted: true },
    { header: { id: 'session-2', origin: 'user' }, live: false, persisted: true },
  ]
  const logs = {
    'session-1': [userEvent(0, '开发 DSH 分类插件'), titleEvent(1, '分类插件')],
    'session-2': [userEvent(0, '给 DSH 侧栏做抽屉'), titleEvent(1, '侧栏抽屉')],
  }
  let call = 0
  const outputs = [
    { folders: [{ id: 'dsh-plugins', name: 'DSH 与插件', description: '插件与前端', aliases: [] }], retired_folder_ids: [] },
    { assignments: [
      { session_id: 'session-1', folder_id: 'dsh-plugins', title: '自动分类抽屉', confidence: 0.95, reason: '分类插件' },
      { session_id: 'session-2', folder_id: 'dsh-plugins', title: '侧栏抽屉分组', confidence: 0.92, reason: '侧栏分组' },
    ] },
  ]
  const ctx = {
    sessions: { get: () => undefined },
    llm: {
      listProviders: () => [{ id: 'provider-a' }],
      stream: async function* () {
        const output = outputs[Math.min(call, outputs.length - 1)]
        call += 1
        yield { type: 'text-delta', text: JSON.stringify(output) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    get: key => {
      if (key === 'sessionQuery') return {
        listSessions: async () => records,
        readSession: async id => ({ events: logs[id] }),
      }
      if (key === 'workspaceRegistry') return {
        archivedSessionIds: [],
        list: () => [{ id: 'ws-1', title: 'W1', path: '/w1', sessionIds: ['session-1', 'session-2'] }],
      }
      return undefined
    },
  }
  const store = memoryStore()
  const cfg = readConfig({ models: ['provider-a/model-a'], includeSubagents: false })
  const plan = await organize(ctx, store, cfg, { scope: 'visible', dryRun: true, force: true })
  assert.equal(plan.status, 'dry-run')
  assert.equal(plan.items.length, 2)
  assert.ok(plan.items.every(item => item.status === 'pending'))
  assert.equal(store.getTaxonomy('ws-1'), undefined)
  assert.equal(call, 2)
})

for (const scenario of [
  {
    name: 'ROM',
    folder: 'Android 与 ROM',
    rows: [
      { sessionId: 'rom-1', title: '你在本机（arm64，工作目录 /hom', text: 'LineageOS sm8450 设备树移植', reason: 'Android ROM 设备树分析' },
      { sessionId: 'rom-2', title: '你在本机（arm64，工作目录 /hom', text: '查找 AOSP ROM 压缩包', reason: 'Android ROM 文件定位' },
    ],
  },
  {
    name: '容器',
    folder: 'Android 容器',
    rows: [
      { sessionId: 'container-1', title: 'Xenoid 构建', text: 'Xenoid Android 容器构建', reason: 'Android 容器运行时' },
      { sessionId: 'container-2', title: 'Redroid 验证', text: 'Redroid Binder 与内核配置', reason: 'Android 容器部署' },
    ],
  },
]) {
  test(`补建抽屉只覆盖 Android ${scenario.name} 领域`, async () => {
    const entries = [
      ...scenario.rows,
      { sessionId: 'other-1', title: '晚饭菜单', text: '设计一周晚饭菜单', reason: '与 Android 领域无关' },
    ]
    const ctx = fallbackContext(entries)
    const store = memoryStore()
    const cfg = readConfig({ models: ['provider-a/model-a'], includeSubagents: false, maxFolders: 6, minFolderSize: 2 })
    const plan = await organize(ctx, store, cfg, { scope: 'visible', dryRun: true, force: true })
    const assigned = plan.items.filter(item => item.status === 'pending')
    const fallbackFolder = plan.taxonomies[0].folders.at(-1)
    assert.equal(assigned.length, 2)
    assert.ok(assigned.every(item => item.folderId === fallbackFolder?.id))
    assert.equal(new Set(assigned.map(item => item.afterTitle)).size, 2)
    assert.equal(plan.items.find(item => item.sessionId === 'other-1')?.status, 'ungrouped')
    assert.equal(fallbackFolder?.name, scenario.folder)
  })
}
