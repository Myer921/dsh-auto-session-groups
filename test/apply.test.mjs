import test from 'node:test'
import assert from 'node:assert/strict'
import { renameSession, applyPlan, undoPlan, reapplyPlan } from '../lib/apply.js'
import { memoryStore, titleEvent } from './helpers.mjs'

function liveContext(initialTitle = '旧标题', initialSeq = 1) {
  const session = { id: 'session-1' }
  let current = { title: initialTitle, eventSeq: initialSeq }
  return {
    session,
    current: () => current,
    sessions: { get: id => id === session.id ? session : undefined },
    get: key => {
      if (key === 'sessionTitle') return {
        get: () => current,
        rename: (_session, title) => {
          current = { title, eventSeq: current.eventSeq + 1 }
          return current
        },
      }
      if (key === 'workspaceRegistry') return {
        archivedSessionIds: [],
        list: () => [{ id: 'ws-1', path: '/w1', title: 'W1', sessionIds: ['session-1'] }],
      }
      return undefined
    },
  }
}

test('live 改名校验旧标题并返回新事件 seq', async () => {
  const ctx = liveContext()
  const result = await renameSession(ctx, 'session-1', { beforeTitle: '旧标题', titleEventSeq: 1 }, '抽屉/新标题')
  assert.deepEqual(result, { title: '抽屉/新标题', eventSeq: 2, cold: false })
  assert.equal(ctx.current().title, '抽屉/新标题')
})

test('标题过期时拒绝覆盖', async () => {
  const ctx = liveContext('用户已经改名', 3)
  const result = await renameSession(ctx, 'session-1', { beforeTitle: '旧标题', titleEventSeq: 1 }, '抽屉/新标题')
  assert.deepEqual(result, { stale: true })
  assert.equal(ctx.current().title, '用户已经改名')
})

test('冷会话直接追加标准 title 事件', async () => {
  const events = [titleEvent(0, '冷会话旧标题')]
  let flushed = false
  const handle = {
    header: { id: 'session-cold' },
    read: async () => ({ events: [...events] }),
    append: async batch => events.push(...batch),
    flush: async () => { flushed = true },
    close: async () => {},
  }
  const ctx = {
    sessions: { get: () => undefined },
    get: key => key === 'sessionPersistence' ? { open: async () => handle } : undefined,
  }
  const result = await renameSession(ctx, 'session-cold', { beforeTitle: '冷会话旧标题', titleEventSeq: 0 }, '抽屉/冷会话新标题')
  assert.deepEqual(result, { title: '抽屉/冷会话新标题', eventSeq: 1, cold: true })
  assert.equal(events[1].data.source.kind, 'user')
  assert.equal(flushed, true)
})

test('应用计划尊重手动锁定并支持撤销', async () => {
  const ctx = liveContext('旧标题', 1)
  const store = memoryStore()
  await store.putSession('session-1', {
    sessionId: 'session-1', workspaceId: 'ws-1', folderId: null, leafTitle: '旧标题',
    contentHash: '', titleEventSeq: 1, source: 'unknown', manualLocked: false,
    lastFailureAt: null, failureCount: 0, renameHistory: [], updatedAt: 1,
  })
  const plan = {
    planId: 'plan-1', status: 'running', scope: 'visible', dryRun: false,
    createdAt: 1, updatedAt: 1, taxonomyVersion: 1, taxonomies: [],
    items: [{
      sessionId: 'session-1', workspaceId: 'ws-1', beforeTitle: '旧标题', afterTitle: '抽屉/新标题',
      folderId: 'drawer', confidence: 0.95, reason: '', contentHash: 'hash', status: 'pending', titleEventSeq: 1,
    }],
  }
  await applyPlan(ctx, store, plan, {})
  assert.equal(plan.status, 'applied')
  assert.equal(ctx.current().title, '抽屉/新标题')
  assert.equal(store.getSession('session-1').source, 'ai')
  await undoPlan(ctx, store, plan, {})
  assert.equal(plan.status, 'undone')
  assert.equal(ctx.current().title, '旧标题')
  assert.equal(store.getSession('session-1').manualLocked, true)
})

test('重新应用历史计划不调用模型', async () => {
  const ctx = liveContext('旧标题', 1)
  const store = memoryStore()
  const plan = {
    planId: 'plan-history', status: 'running', scope: 'visible', dryRun: false,
    createdAt: 1, updatedAt: 1, taxonomyVersion: 1, taxonomies: [],
    items: [{
      sessionId: 'session-1', workspaceId: 'ws-1', beforeTitle: '旧标题', afterTitle: '抽屉/新标题',
      folderId: 'drawer', confidence: 0.95, reason: '', contentHash: 'hash', status: 'pending', titleEventSeq: 1,
    }],
  }
  await applyPlan(ctx, store, plan, {})
  await undoPlan(ctx, store, plan, {})
  ctx.get('sessionTitle').rename(ctx.session, '用户又改了')
  const evidence = new Map([['session-1', { title: '用户又改了', titleEventSeq: 4 }]])
  const result = await reapplyPlan(ctx, store, plan, {}, { planId: 'plan-reapply', evidence })
  assert.equal(result.planId, 'plan-reapply')
  assert.equal(result.status, 'applied')
  assert.equal(result.items[0].beforeTitle, '用户又改了')
  assert.equal(result.items[0].titleEventSeq, 5)
  assert.equal(ctx.current().title, '抽屉/新标题')
  assert.equal(plan.status, 'undone')
  assert.equal(store.getPlan('plan-reapply').status, 'applied')
})

test('冷写 flush 成功后 close 失败仍视为已提交', async () => {
  const events = [titleEvent(0, '旧标题')]
  const handle = {
    read: async () => ({ events: [...events] }),
    append: async batch => events.push(...batch),
    flush: async () => {},
    close: async () => { throw new Error('lease release failed') },
  }
  const ctx = {
    sessions: { get: () => undefined },
    get: key => key === 'sessionPersistence' ? { open: async () => handle } : undefined,
  }
  const result = await renameSession(ctx, 'session-cold', { beforeTitle: '旧标题', titleEventSeq: 0 }, '抽屉/新标题')
  assert.equal(result.title, '抽屉/新标题')
  assert.equal(events.at(-1).data.title, '抽屉/新标题')
})

test('撤销任务可处理 running 草稿计划', async () => {
  const ctx = liveContext('抽屉/新标题', 2)
  const store = memoryStore()
  const plan = {
    planId: 'undo-job', status: 'running', scope: 'visible', dryRun: false,
    createdAt: 1, updatedAt: 1, taxonomyVersion: 1, taxonomies: [],
    items: [{ sessionId: 'session-1', workspaceId: 'ws-1', beforeTitle: '旧标题', afterTitle: '抽屉/新标题', folderId: 'drawer', confidence: 0.95, reason: '', contentHash: 'hash', status: 'applied', titleEventSeq: 2 }],
  }
  await undoPlan(ctx, store, plan, {})
  assert.equal(plan.status, 'undone')
  assert.equal(ctx.current().title, '旧标题')
})

test('撤销瞬时失败后保留 applied 可重试', async () => {
  const ctx = liveContext('抽屉/新标题', 2)
  const store = memoryStore()
  const plan = {
    planId: 'plan-retry', status: 'applied', scope: 'visible', dryRun: false,
    createdAt: 1, updatedAt: 1, taxonomyVersion: 1, taxonomies: [],
    items: [{ sessionId: 'session-1', workspaceId: 'ws-1', beforeTitle: '旧标题', afterTitle: '抽屉/新标题', folderId: 'drawer', confidence: 0.95, reason: '', contentHash: 'hash', status: 'applied', titleEventSeq: 2 }],
  }
  const originalGet = ctx.sessions.get
  let fail = true
  ctx.sessions.get = id => {
    if (fail) throw new Error('temporary')
    return originalGet(id)
  }
  await undoPlan(ctx, store, plan, {})
  assert.equal(plan.status, 'partial')
  assert.equal(plan.items[0].status, 'applied')
  fail = false
  await undoPlan(ctx, store, plan, {})
  assert.equal(plan.status, 'undone')
  assert.equal(ctx.current().title, '旧标题')
})

test('手动锁定会话在普通整理中跳过', async () => {
  const ctx = liveContext()
  const store = memoryStore()
  await store.putSession('session-1', {
    sessionId: 'session-1', workspaceId: 'ws-1', folderId: null, leafTitle: '旧标题',
    contentHash: '', titleEventSeq: 1, source: 'manual', manualLocked: true,
    lastFailureAt: null, failureCount: 0, renameHistory: [], updatedAt: 1,
  })
  const plan = {
    planId: 'plan-2', status: 'running', scope: 'visible', dryRun: false,
    createdAt: 1, updatedAt: 1, taxonomyVersion: 1, taxonomies: [],
    items: [{ sessionId: 'session-1', workspaceId: 'ws-1', beforeTitle: '旧标题', afterTitle: '抽屉/新标题', folderId: 'drawer', confidence: 0.95, reason: '', contentHash: 'hash', status: 'pending', titleEventSeq: 1 }],
  }
  await applyPlan(ctx, store, plan, {})
  assert.equal(plan.items[0].status, 'skipped')
  assert.equal(ctx.current().title, '旧标题')
})
