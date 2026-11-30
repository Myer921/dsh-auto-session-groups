import { randomUUID } from 'node:crypto'
import { service } from './runtime.js'

const OSCILLATION_WINDOW_MS = 30 * 60 * 1000
const OSCILLATION_LIMIT = 3

function latestTitle(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'session/title') {
      return { title: String(event.data?.title ?? ''), eventSeq: Number(event.seq) }
    }
  }
  return { title: '', eventSeq: null }
}

function stale(expected, current) {
  return current.title !== expected.beforeTitle || current.eventSeq !== expected.titleEventSeq
}

function pathParts(title) {
  const parts = String(title ?? '').split('/').map(part => part.trim()).filter(Boolean)
  return { folderId: parts.length > 1 ? parts[0] : null, leafTitle: parts.at(-1) ?? '' }
}

function ownerState(ctx, sessionId) {
  const registry = service(ctx, 'workspaceRegistry')
  const workspaces = registry?.list?.() ?? []
  const owner = workspaces.find(workspace => workspace.sessionIds?.includes(sessionId))
  return {
    workspaceId: owner?.id,
    path: owner?.path,
    archived: registry?.archivedSessionIds?.includes(sessionId) === true,
  }
}

async function renameLive(ctx, sessionId, expected, nextTitle, markOwn, releaseOwn) {
  const session = ctx.sessions?.get?.(sessionId)
  const titles = service(ctx, 'sessionTitle')
  if (session === undefined || titles === undefined) return undefined
  const current = titles.get(session)
  const state = current === undefined ? { title: '', eventSeq: null } : { title: current.title, eventSeq: Number(current.eventSeq) }
  if (stale(expected, state)) return { stale: true }
  const release = markOwn?.(sessionId)
  try {
    const accepted = titles.rename(session, nextTitle)
    return { title: accepted.title, eventSeq: Number(accepted.eventSeq), cold: false }
  } finally {
    if (typeof release === 'function') release()
    else releaseOwn?.(sessionId)
  }
}

async function renameCold(ctx, sessionId, expected, nextTitle, signal) {
  const persistence = service(ctx, 'sessionPersistence')
  if (typeof persistence?.open !== 'function') throw new Error('sessionPersistence.open is unavailable')
  const handle = await persistence.open(sessionId, 'write', signal === undefined ? undefined : { signal })
  let committed = false
  let seq = null
  try {
    const read = await handle.read(0, undefined, signal === undefined ? undefined : { signal })
    const current = latestTitle(read.events)
    if (stale(expected, current)) return { stale: true }
    seq = read.events.length
    const event = {
      type: 'session/title',
      seq,
      time: Date.now(),
      data: { title: nextTitle, messageSeqs: [], source: { kind: 'user' } },
    }
    await handle.append([event], signal === undefined ? undefined : { signal })
    await handle.flush(signal === undefined ? undefined : { signal })
    committed = true
    return { title: nextTitle, eventSeq: seq, cold: true }
  } catch (error) {
    if (committed) throw error
    try {
      const check = await handle.read(0, undefined)
      const current = latestTitle(check.events)
      if (current.title === nextTitle && current.eventSeq === seq) {
        committed = true
        return { title: nextTitle, eventSeq: seq, cold: true }
      }
    } catch {
      // the original append/flush failure remains the authoritative error
    }
    throw error
  } finally {
    try {
      await handle.close()
    } catch (error) {
      if (!committed) throw error
      console.warn(`[auto-session-groups] 会话 ${sessionId} 标题已提交，但释放写租约失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

export async function renameSession(ctx, sessionId, expected, nextTitle, { signal, markOwn, releaseOwn } = {}) {
  const live = await renameLive(ctx, sessionId, expected, nextTitle, markOwn, releaseOwn)
  if (live !== undefined) return live
  try {
    return await renameCold(ctx, sessionId, expected, nextTitle, signal)
  } catch (error) {
    if (ctx.sessions?.get?.(sessionId) !== undefined) return renameLive(ctx, sessionId, expected, nextTitle, markOwn, releaseOwn)
    throw error
  }
}

function recentRenames(record) {
  const now = Date.now()
  return (record?.renameHistory ?? []).filter(at => now - at < OSCILLATION_WINDOW_MS)
}

function planStatus(plan) {
  const failed = plan.items.filter(item => item.status === 'failed' || item.status === 'stale').length
  const applied = plan.items.filter(item => item.status === 'applied').length
  const sidecarFailed = plan.items.some(item => item.status === 'applied' && typeof item.error === 'string' && item.error !== '')
  if (failed > 0 || sidecarFailed) return applied > 0 ? 'partial' : 'failed'
  return 'applied'
}

export async function applyPlan(ctx, store, plan, cfg, { force = false, signal, markOwn, releaseOwn, onProgress } = {}) {
  if (plan.status !== 'running') throw new Error(`计划 ${plan.planId} 当前状态是 ${plan.status}`)
  for (const item of plan.items) {
    signal?.throwIfAborted()
    if (item.status !== 'pending') continue
    const record = store.getSession(item.sessionId)
    const owner = ownerState(ctx, item.sessionId)
    if (owner.workspaceId !== item.workspaceId || (plan.scope === 'visible' && owner.archived)) {
      item.status = 'stale'
      item.error = '会话的工作区或归档状态已变化'
    } else if (record?.manualLocked === true && !force) {
      item.status = 'skipped'
      item.reason = '手动分类已锁定'
    } else if (!force && recentRenames(record).length >= OSCILLATION_LIMIT) {
      item.status = 'skipped'
      item.reason = '30 分钟内改名次数过多'
    } else {
      try {
        const result = await renameSession(ctx, item.sessionId, {
          beforeTitle: item.beforeTitle,
          titleEventSeq: item.titleEventSeq,
        }, item.afterTitle, { signal, markOwn, releaseOwn })
        if (result?.stale === true) {
          item.status = 'stale'
          item.error = '标题在模型返回后已变化'
        } else {
          item.status = 'applied'
          item.afterTitle = result.title
          item.titleEventSeq = result.eventSeq
          const parts = pathParts(result.title)
          const history = recentRenames(record)
          history.push(Date.now())
          try {
            await store.putSession(item.sessionId, {
              sessionId: item.sessionId,
              workspaceId: item.workspaceId,
              folderId: parts.folderId,
              leafTitle: parts.leafTitle,
              contentHash: item.contentHash,
              modelRoute: item.modelRoute,
              titleEventSeq: result.eventSeq,
              source: 'ai',
              manualLocked: false,
              lastFailureAt: null,
              failureCount: 0,
              renameHistory: history,
              updatedAt: Date.now(),
            })
          } catch (storageError) {
            item.error = `标题已改，分类档案写入失败：${storageError instanceof Error ? storageError.message : String(storageError)}`
          }
        }
      } catch (error) {
        item.status = 'failed'
        item.error = error instanceof Error ? error.message : String(error)
        try {
          await store.putSession(item.sessionId, {
            ...(record ?? {
              sessionId: item.sessionId,
              workspaceId: item.workspaceId,
              folderId: null,
              leafTitle: pathParts(item.beforeTitle).leafTitle,
              contentHash: '',
              modelRoute: item.modelRoute,
              titleEventSeq: item.titleEventSeq,
              source: 'unknown',
              manualLocked: false,
              renameHistory: [],
            }),
            lastFailureAt: Date.now(),
            failureCount: (record?.failureCount ?? 0) + 1,
            updatedAt: Date.now(),
          })
        } catch (storageError) {
          item.error += `；失败档案写入失败：${storageError instanceof Error ? storageError.message : String(storageError)}`
        }
      }
    }
    plan.updatedAt = Date.now()
    await store.putPlan(plan.planId, plan)
    await onProgress?.(plan)
  }
  plan.status = planStatus(plan)
  plan.updatedAt = Date.now()
  await store.putPlan(plan.planId, plan)
  return plan
}

export async function undoPlan(ctx, store, plan, { signal, markOwn, releaseOwn, onProgress } = {}) {
  if (!['running', 'applied', 'partial', 'failed'].includes(plan.status)) throw new Error(`计划 ${plan.planId} 当前状态是 ${plan.status}`)
  for (const item of plan.items) {
    signal?.throwIfAborted()
    if (item.status !== 'applied') continue
    try {
      const result = await renameSession(ctx, item.sessionId, {
        beforeTitle: item.afterTitle,
        titleEventSeq: item.titleEventSeq,
      }, item.beforeTitle, { signal, markOwn, releaseOwn })
      if (result?.stale === true) {
        item.status = 'stale'
        item.error = '撤销前标题已变化'
      } else {
        item.status = 'skipped'
        item.reason = '已撤销'
        item.error = undefined
        item.titleEventSeq = result.eventSeq
        const parts = pathParts(result.title)
        try {
          await store.putSession(item.sessionId, {
            sessionId: item.sessionId,
            workspaceId: item.workspaceId,
            folderId: parts.folderId,
            leafTitle: parts.leafTitle,
            contentHash: '',
            modelRoute: store.getSession(item.sessionId)?.modelRoute ?? '',
            titleEventSeq: result.eventSeq,
            source: 'manual',
            manualLocked: true,
            lastFailureAt: null,
            failureCount: 0,
            renameHistory: recentRenames(store.getSession(item.sessionId)),
            updatedAt: Date.now(),
          })
        } catch (storageError) {
          item.error = `标题已撤销，分类档案写入失败：${storageError instanceof Error ? storageError.message : String(storageError)}`
        }
      }
    } catch (error) {
      item.error = `撤销失败，可重试：${error instanceof Error ? error.message : String(error)}`
    }
    plan.updatedAt = Date.now()
    await store.putPlan(plan.planId, plan)
    await onProgress?.(plan)
  }
  plan.status = plan.items.some(item => item.status === 'failed' || item.status === 'stale' || (item.status === 'applied' && item.error)) ? 'partial' : 'undone'
  plan.updatedAt = Date.now()
  await store.putPlan(plan.planId, plan)
  return plan
}

export async function reapplyPlan(ctx, store, source, cfg, options = {}) {
  if (source?.status !== 'undone') throw new Error(`计划 ${source?.planId ?? ''} 当前状态是 ${source?.status ?? 'missing'}`)
  const plan = structuredClone(source)
  plan.planId = options.planId ?? randomUUID()
  plan.status = 'running'
  plan.dryRun = false
  plan.createdAt = Date.now()
  plan.updatedAt = Date.now()
  plan.items = source.items.map(item => {
    const current = options.evidence?.get?.(item.sessionId)
    const fresh = current !== undefined && current.error === undefined
    const beforeTitle = fresh ? current.title : item.beforeTitle
    const titleEventSeq = fresh ? current.titleEventSeq : item.titleEventSeq
    if (typeof item.afterTitle === 'string' && item.afterTitle !== '') {
      const unchanged = beforeTitle === item.afterTitle
      return {
        ...item,
        beforeTitle,
        titleEventSeq,
        status: unchanged ? 'skipped' : 'pending',
        error: undefined,
        reason: unchanged ? '标题已与历史计划一致' : '重新应用历史计划',
      }
    }
    return { ...item, beforeTitle, titleEventSeq, status: item.status === 'ungrouped' ? 'ungrouped' : 'skipped', error: undefined }
  })
  for (const taxonomy of plan.taxonomies) {
    if (taxonomy.folders.length > 0) await store.putTaxonomy(taxonomy.workspaceId, taxonomy)
  }
  await store.putPlan(plan.planId, plan)
  return applyPlan(ctx, store, plan, cfg, {
    force: true,
    signal: options.signal,
    markOwn: options.markOwn,
    releaseOwn: options.releaseOwn,
    onProgress: options.onProgress,
  })
}
