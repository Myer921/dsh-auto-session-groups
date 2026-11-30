import test from 'node:test'
import assert from 'node:assert/strict'
import { autoSessionGroupsDomain } from '../lib/store.js'

test('分类领域使用独立 per-record 存储', () => {
  assert.equal(autoSessionGroupsDomain.name, 'auto_session_groups_v1')
  assert.equal(autoSessionGroupsDomain.version, 1)
  assert.equal(autoSessionGroupsDomain.layout, 'per-record')
  assert.deepEqual(Object.keys(autoSessionGroupsDomain.tables).sort(), ['plans', 'sessions', 'taxonomies'])
})

test('taxonomy schema 拒绝空抽屉名', () => {
  const schema = autoSessionGroupsDomain.tables.taxonomies.valueSchema
  const result = schema.safeParse({
    workspaceId: 'ws-1', path: '/w1', title: 'W1', version: 1, updatedAt: 1,
    folders: [{ id: 'f1', name: '', description: '', aliases: [], createdAt: 1, updatedAt: 1 }],
  })
  assert.equal(result.success, false)
})

test('plan schema 保留逐条撤销信息', () => {
  const schema = autoSessionGroupsDomain.tables.plans.valueSchema
  const result = schema.safeParse({
    planId: 'p1', status: 'running', scope: 'visible', dryRun: false,
    createdAt: 1, updatedAt: 1, taxonomyVersion: 1, taxonomies: [],
    items: [{
      sessionId: 's1', workspaceId: 'w1', beforeTitle: '旧标题', afterTitle: '抽屉/新标题',
      folderId: 'f1', confidence: 0.9, reason: '', contentHash: 'hash', status: 'pending', titleEventSeq: 2,
    }],
  })
  assert.equal(result.success, true)
  assert.equal(result.data.items[0].beforeTitle, '旧标题')
})
