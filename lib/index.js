import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { schemaLibrary, service, errorMessage } from './runtime.js'
import { openStore } from './store.js'
import { listInventory, readEvidenceMany } from './evidence.js'
import {
  rules,
  effectivePolicy,
  designTaxonomy,
  assignEvidence,
  candidateRoutes,
  contentFingerprint,
} from './classifier.js'
import { applyPlan, undoPlan, reapplyPlan } from './apply.js'

export const name = 'auto-session-groups'
export const inject = [
  'sessions',
  'sessionTitle',
  'llm',
  'webServer',
  'sessionQuery',
  'sessionPersistence',
  'workspaceRegistry',
  'storageDomain',
]

const Schema = schemaLibrary()

export const Config = Schema.object({
  enabled: Schema.boolean().default(true).volatile().description('总开关：关闭后停止自动整理'),
  models: Schema.array(Schema.string()).default([]).volatile().description('分类模型候选，按顺序尝试，格式 provider/model；留空使用部署默认模型'),
  allowProviders: Schema.array(Schema.string()).default([]).volatile().description('provider 白名单，留空不限制'),
  denyProviders: Schema.array(Schema.string()).default([]).volatile().description('provider 黑名单，优先于白名单'),
  workspaces: Schema.array(Schema.string()).default([]).volatile().description('参与整理的工作区绝对路径，留空表示全部'),
  prompt: Schema.string().default('').volatile().description('附加分类策略；留空使用 lib/rules.json 的默认策略'),
  allowNewGroups: Schema.boolean().default(true).volatile().description('允许模型设计新抽屉'),
  maxFolders: Schema.natural().default(6).volatile().description('每个工作区最多抽屉数'),
  minFolderSize: Schema.natural().default(2).volatile().description('新抽屉默认最小成员数'),
  confidenceThreshold: Schema.number().step(0.05).default(0.75).volatile().description('低于该置信度不移动会话'),
  evidenceChars: Schema.natural().default(1200).volatile().description('每条会话送给模型的摘要字符上限'),
  includeSubagents: Schema.boolean().default(false).volatile().description('是否把工作区内的子代理会话也纳入整理'),
  maxTitleBytes: Schema.natural().default(80).volatile().description('完整标题字节上限，最大 80'),
  maxTokens: Schema.natural().default(4096).volatile().description('单次模型输出上限'),
  timeoutMs: Schema.natural().default(60000).volatile().description('单次模型请求超时毫秒数'),
  concurrency: Schema.natural().default(2).volatile().description('模型请求并发上限 1–8'),
  sweepMs: Schema.natural().default(300000).volatile().description('自动兜底整理间隔，0 表示关闭'),
  dryRun: Schema.boolean().default(false).volatile().description('设置页默认预演开关'),
  dailyProject: Schema.string().default('日常通用').volatile().description('旧配置兼容字段'),
  correctMisplaced: Schema.boolean().default(true).volatile().description('旧配置兼容字段'),
  collapseOwnWorkspace: Schema.boolean().default(true).volatile().description('旧配置兼容字段'),
})

function field(config, key, fallback) {
  const raw = config?.[key]
  if (raw === undefined || raw === null) return fallback
  const value = typeof raw.get === 'function' ? raw.get() : raw
  return value === undefined || value === null ? fallback : value
}

function stringList(value) {
  return Array.isArray(value) ? value.map(entry => String(entry ?? '').trim()).filter(Boolean) : []
}

function natural(value, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(min, Math.min(Math.floor(number), max))
}

export function readConfig(config) {
  return {
    enabled: field(config, 'enabled', true) !== false,
    models: stringList(field(config, 'models', [])),
    allowProviders: stringList(field(config, 'allowProviders', [])),
    denyProviders: stringList(field(config, 'denyProviders', [])),
    workspaces: stringList(field(config, 'workspaces', [])),
    prompt: typeof field(config, 'prompt', '') === 'string' ? field(config, 'prompt', '') : '',
    allowNewGroups: field(config, 'allowNewGroups', true) !== false,
    maxFolders: natural(field(config, 'maxFolders', 6), 6, 1, 8),
    minFolderSize: natural(field(config, 'minFolderSize', 2), 2, 1, 10),
    confidenceThreshold: Math.max(0, Math.min(Number(field(config, 'confidenceThreshold', 0.75)) || 0, 1)),
    evidenceChars: natural(field(config, 'evidenceChars', 1200), 1200, 400, 6000),
    includeSubagents: field(config, 'includeSubagents', false) === true,
    maxTitleBytes: natural(field(config, 'maxTitleBytes', 80), 80, 24, 80),
    maxTokens: natural(field(config, 'maxTokens', 4096), 4096, 512, 32768),
    timeoutMs: natural(field(config, 'timeoutMs', 60000), 60000, 1000, 600000),
    concurrency: natural(field(config, 'concurrency', 2), 2, 1, 8),
    sweepMs: natural(field(config, 'sweepMs', 300000), 300000, 0, 86400000),
    dryRun: field(config, 'dryRun', false) === true,
    dailyProject: String(field(config, 'dailyProject', '日常通用') ?? ''),
    correctMisplaced: field(config, 'correctMisplaced', true) !== false,
    collapseOwnWorkspace: field(config, 'collapseOwnWorkspace', true) !== false,
  }
}

export const effectivePrompt = effectivePolicy

const BOOLEAN_KEYS = ['enabled', 'allowNewGroups', 'includeSubagents', 'dryRun', 'correctMisplaced', 'collapseOwnWorkspace']
const NUMERIC_KEYS = ['maxFolders', 'minFolderSize', 'evidenceChars', 'maxTitleBytes', 'maxTokens', 'timeoutMs', 'concurrency', 'sweepMs']
const STRING_KEYS = ['prompt', 'dailyProject']

export function validatePatch(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('设置必须是对象')
  const clean = {}
  for (const key of BOOLEAN_KEYS) {
    if (!(key in input)) continue
    if (typeof input[key] !== 'boolean') throw new Error(`${key} 必须是布尔值`)
    clean[key] = input[key]
  }
  const numericBounds = {
    maxFolders: [1, 8],
    minFolderSize: [1, 10],
    evidenceChars: [400, 6000],
    maxTitleBytes: [24, 80],
    maxTokens: [512, 32768],
    timeoutMs: [1000, 600000],
    concurrency: [1, 8],
    sweepMs: [0, 86400000],
  }
  for (const key of NUMERIC_KEYS) {
    if (!(key in input)) continue
    if (input[key] === '' || input[key] === null || input[key] === undefined) throw new Error(`${key} 不能为空`)
    const value = Number(input[key])
    const [min, max] = numericBounds[key]
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${key} 必须是 ${min}–${max} 的整数`)
    clean[key] = value
  }
  if ('confidenceThreshold' in input) {
    if (input.confidenceThreshold === '' || input.confidenceThreshold === null || input.confidenceThreshold === undefined) throw new Error('confidenceThreshold 不能为空')
    const value = Number(input.confidenceThreshold)
    if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error('confidenceThreshold 必须在 0–1 之间')
    clean.confidenceThreshold = value
  }
  for (const key of STRING_KEYS) {
    if (!(key in input)) continue
    if (typeof input[key] !== 'string') throw new Error(`${key} 必须是字符串`)
    clean[key] = input[key]
  }
  for (const key of ['models', 'allowProviders', 'denyProviders']) {
    if (!(key in input)) continue
    if (!Array.isArray(input[key])) throw new Error(`${key} 必须是数组`)
    clean[key] = input[key].map(String).map(entry => entry.trim()).filter(Boolean)
  }
  if ('models' in input) {
    for (const entry of clean.models) {
      const slash = entry.indexOf('/')
      if (slash <= 0 || slash === entry.length - 1) throw new Error(`模型候选 "${entry}" 不合法，应为 provider/model`)
    }
  }
  if ('workspaces' in input) {
    if (!Array.isArray(input.workspaces)) throw new Error('workspaces 必须是数组')
    clean.workspaces = input.workspaces.map(String).map(entry => {
      if (!entry.startsWith('/')) throw new Error(`工作区必须是绝对路径：${entry}`)
      return entry
    })
  }
  return clean
}

let catalogCache = { at: 0, value: [] }
export async function modelCatalog(ctx, force = false) {
  if (!force && Date.now() - catalogCache.at < 60000) return catalogCache.value
  const catalog = []
  try {
    for (const provider of ctx.llm?.listProviders?.() ?? []) {
      const id = String(provider?.id ?? provider?.provider ?? provider?.name ?? '')
      if (id === '') continue
      let models = []
      try { models = await ctx.llm.listModels(id) } catch { models = [] }
      catalog.push({ id, models: models.map(model => ({ id: model.id, name: model.name })) })
    }
  } catch {
    // keep the previous catalog
  }
  catalogCache = { at: Date.now(), value: catalog }
  return catalog
}

export function workspaceChoices(ctx) {
  try {
    return (service(ctx, 'workspaceRegistry')?.list?.() ?? [])
      .filter(row => typeof row?.path === 'string')
      .map(row => ({ path: row.path, title: row.title || row.path, sessions: row.sessionIds?.length ?? 0 }))
  } catch {
    return []
  }
}

function groupBy(items, key) {
  const output = new Map()
  for (const item of items) {
    const value = item[key]
    if (!output.has(value)) output.set(value, [])
    output.get(value).push(item)
  }
  return output
}

function hashWorkspace(value) {
  let hash = 2166136261
  for (const char of String(value)) {
    hash ^= char.codePointAt(0)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

function compactLeaf(value) {
  const text = String(value ?? '').split('/').at(-1)?.replace(/\s+/g, ' ').trim() ?? ''
  return text === '' ? '未命名会话' : text.slice(0, 20)
}

function fitFallbackTitle(folder, leaf, maxBytes) {
  const prefix = `${folder}/`
  let output = leaf
  const budget = maxBytes - Buffer.byteLength(prefix, 'utf8')
  while (Buffer.byteLength(output, 'utf8') > budget && output.length > 1) output = output.slice(0, -1)
  return budget < 4 ? undefined : prefix + output
}

function uniqueFallbackTitle(folder, item, maxBytes, used) {
  const base = compactLeaf(item.beforeTitle)
  const suffix = String(item.sessionId ?? '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 4) || 'session'
  const candidates = [base, `${base}-${suffix}`, `${base}-${suffix}-2`, `${base}-${suffix}-3`]
  for (const leaf of candidates) {
    const title = fitFallbackTitle(folder, leaf, maxBytes)
    if (title !== undefined && !used.has(title)) {
      used.add(title)
      return title
    }
  }
  return undefined
}

function summaryOf(plan, includeItems = true) {
  const count = status => plan.items.filter(item => item.status === status).length
  return {
    planId: plan.planId,
    status: plan.status,
    scope: plan.scope,
    dryRun: plan.dryRun,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
    total: plan.items.length,
    applied: count('applied'),
    pending: count('pending'),
    skipped: count('skipped'),
    failed: count('failed'),
    stale: count('stale'),
    ungrouped: count('ungrouped'),
    ...(includeItems ? { items: plan.items } : {}),
    taxonomies: plan.taxonomies,
  }
}

export function applyFolderSizeGuard(plan, existingByWorkspace, cfg) {
  const counts = new Map()
  for (const item of plan.items) {
    if (item.status !== 'pending' || item.folderId === null) continue
    const key = `${item.workspaceId}|${item.folderId}`
    const entry = counts.get(key) ?? { count: 0, highConfidence: true }
    entry.count += 1
    entry.highConfidence &&= item.confidence >= 0.9
    counts.set(key, entry)
  }
  for (const item of plan.items) {
    if (item.status !== 'pending' || item.folderId === null) continue
    const existing = existingByWorkspace.get(item.workspaceId)
    if (existing?.folders.some(folder => folder.id === item.folderId)) continue
    const entry = counts.get(`${item.workspaceId}|${item.folderId}`)
    if (entry.count < cfg.minFolderSize && !entry.highConfidence) {
      item.status = 'ungrouped'
      item.afterTitle = null
      item.reason = `新抽屉成员不足 ${cfg.minFolderSize} 条`
    }
  }
}

function androidFallbackKind(item) {
  const text = [item?.beforeTitle, item?.reason, item?.text].filter(Boolean).join('\n')
  const rom = /(?:\bROM\b|Android\s*(?:ROM|源码|移植|开发)|AOSP|LineageOS|device\s*tree|设备树|sm\d{4})/i.test(text)
  const container = /(?:Redroid|Xenoid|Android\s*(?:容器|container)|Binder|virtio-nvgpu)/i.test(text)
  if (rom) return 'rom'
  if (container) return 'container'
  return undefined
}

export function usedFolderIds(plan, workspaceId) {
  return new Set(plan.items
    .filter(item => item.workspaceId === workspaceId
      && (item.status === 'pending' || item.status === 'skipped')
      && item.folderId !== null
      && typeof item.afterTitle === 'string'
      && item.afterTitle !== '')
    .map(item => item.folderId))
}

export async function organize(ctx, store, cfg, options = {}) {
  const scope = options.scope === 'all-workspaces' ? 'all-workspaces' : 'visible'
  const dryRun = options.dryRun === true
  const force = options.force === true
  const inventory = await listInventory(ctx, cfg, scope, options.signal)
  const selected = Array.isArray(options.sessionIds) && options.sessionIds.length > 0
    ? inventory.filter(item => options.sessionIds.includes(item.sessionId))
    : inventory
  const evidence = await readEvidenceMany(ctx, selected, cfg, {
    concurrency: Math.min(4, Math.max(1, cfg.concurrency + 1)),
    signal: options.signal,
  })
  const droppedRoutes = []
  const expectedRoutes = candidateRoutes(ctx, cfg, droppedRoutes).map(route => `${route.provider}/${route.model}`)
  const fingerprintConfig = { ...cfg, models: expectedRoutes }
  const plan = {
    planId: options.planId ?? randomUUID(),
    status: 'running',
    scope,
    dryRun,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    taxonomyVersion: 1,
    taxonomies: [],
    items: [],
  }
  await store.putPlan(plan.planId, plan)
  const byWorkspace = groupBy(evidence, 'workspaceId')
  const existingByWorkspace = new Map()
  for (const [workspaceId, rows] of byWorkspace) {
    const valid = rows.filter(row => row.error === undefined && row.title !== '')
    const invalid = rows.filter(row => row.error !== undefined)
    const untitled = rows.filter(row => row.error === undefined && row.title === '')
    for (const row of invalid) {
      plan.items.push({
        sessionId: row.sessionId,
        workspaceId,
        beforeTitle: '',
        afterTitle: null,
        folderId: null,
        confidence: 0,
        reason: '会话证据读取失败',
        contentHash: '',
        status: 'failed',
        error: row.error,
        titleEventSeq: null,
      })
    }
    for (const row of untitled) {
      plan.items.push({
        sessionId: row.sessionId,
        workspaceId,
        beforeTitle: '',
        afterTitle: null,
        folderId: null,
        confidence: 0,
        reason: '无标题会话不参与可撤销整理',
        contentHash: '',
        modelRoute: '',
        status: 'skipped',
        titleEventSeq: null,
      })
    }
    if (valid.length === 0) continue
    const first = valid[0]
    const workspace = { workspaceId, workspaceTitle: first.workspaceTitle, workspacePath: first.workspacePath }
    const existing = store.getTaxonomy(workspaceId)
    existingByWorkspace.set(workspaceId, existing)
    let needed = valid
    if (!force && existing !== undefined) {
      needed = valid.filter(item => {
        const record = store.getSession(item.sessionId)
        if (record?.manualLocked === true) return false
        if (record === undefined) return true
        const cooldown = record.failureCount >= 3 ? 30 * 60 * 1000 : 10 * 60 * 1000
        if (record.lastFailureAt !== null && Date.now() - record.lastFailureAt < cooldown) return false
        return record.folderId === null || record.contentHash !== contentFingerprint(item, existing, fingerprintConfig)
      })
    }
    if (needed.length === 0) continue
    try {
      const designed = !force && Array.isArray(options.sessionIds) && existing !== undefined
        ? { taxonomy: existing, route: { provider: '', model: '' } }
        : await designTaxonomy(ctx, workspace, valid, existing, cfg, options.signal)
      const taxonomy = designed.taxonomy
      plan.taxonomies.push(taxonomy)
      plan.taxonomyVersion = Math.max(plan.taxonomyVersion, taxonomy.version)
      const evidenceById = new Map(valid.map(item => [item.sessionId, item]))
      for (let offset = 0; offset < needed.length; offset += 8) {
        const batch = needed.slice(offset, offset + 8)
        try {
          const assigned = await assignEvidence(ctx, workspace, batch, taxonomy, cfg, options.signal)
          for (const item of assigned.items) {
            const source = evidenceById.get(item.sessionId)
            plan.items.push({
              ...item,
              contentHash: source === undefined ? '' : contentFingerprint(source, taxonomy, fingerprintConfig),
              modelRoute: `${assigned.route.provider}/${assigned.route.model}`,
            })
          }
        } catch (error) {
          for (const item of batch) {
            plan.items.push({
              sessionId: item.sessionId,
              workspaceId,
              beforeTitle: item.title,
              afterTitle: null,
              folderId: null,
              confidence: 0,
              reason: '模型归类失败',
              contentHash: contentFingerprint(item, taxonomy, fingerprintConfig),
              modelRoute: `${designed.route.provider}/${designed.route.model}`,
              status: 'failed',
              error: errorMessage(error),
              titleEventSeq: item.titleEventSeq,
            })
          }
        }
      }
      if (!dryRun && plan.items.some(item => item.workspaceId === workspaceId && item.status === 'pending')) {
        await store.putTaxonomy(workspaceId, taxonomy)
      }
    } catch (error) {
      for (const item of needed) {
        plan.items.push({
          sessionId: item.sessionId,
          workspaceId,
          beforeTitle: item.title,
          afterTitle: null,
          folderId: null,
          confidence: 0,
          reason: '抽屉设计失败',
          contentHash: '',
          modelRoute: '',
          status: 'failed',
          error: errorMessage(error),
          titleEventSeq: item.titleEventSeq,
        })
      }
    }
  }
  applyFolderSizeGuard(plan, existingByWorkspace, cfg)
  if (force && cfg.allowNewGroups) {
    const unresolvedByWorkspace = groupBy(plan.items.filter(item => item.status === 'ungrouped'), 'workspaceId')
    for (const [workspaceId, unresolved] of unresolvedByWorkspace) {
      const taxonomy = plan.taxonomies.find(item => item.workspaceId === workspaceId)
      if (taxonomy === undefined || taxonomy.folders.length >= cfg.maxFolders) continue
      const evidenceById = new Map(evidence.map(item => [item.sessionId, item]))
      const androidRows = unresolved
        .map(item => ({ item, kind: androidFallbackKind({ ...item, text: evidenceById.get(item.sessionId)?.text }) }))
        .filter(entry => entry.kind !== undefined)
      if (androidRows.length < Math.max(2, cfg.minFolderSize)) continue
      const romCount = androidRows.filter(entry => entry.kind === 'rom').length
      const useRom = romCount >= Math.ceil(androidRows.length / 2)
      const name = useRom ? 'Android 与 ROM' : 'Android 容器'
      const description = useRom ? 'Android ROM、设备树与 LineageOS 移植' : 'Redroid、Xenoid 与 Android 容器运行时'
      const aliases = useRom ? ['ROM', '设备树', 'LineageOS'] : ['Redroid', 'Xenoid']
      const id = `additional-${hashWorkspace(workspaceId)}`
      if (taxonomy.folders.some(folder => folder.id === id || folder.name === name)) continue
      const assignable = androidRows
        .map(entry => entry.item)
        .filter(item => fitFallbackTitle(name, compactLeaf(item.beforeTitle), cfg.maxTitleBytes) !== undefined)
      if (assignable.length < Math.max(2, cfg.minFolderSize)) continue
      const now = Date.now()
      taxonomy.folders.push({ id, name, description, aliases, createdAt: now, updatedAt: now })
      taxonomy.version += 1
      taxonomy.updatedAt = now
      const usedTitles = new Set(plan.items
        .filter(item => item.workspaceId === workspaceId && item.status === 'pending' && item.afterTitle)
        .map(item => item.afterTitle))
      for (const item of assignable) {
        const source = evidenceById.get(item.sessionId)
        const afterTitle = uniqueFallbackTitle(name, item, cfg.maxTitleBytes, usedTitles)
        if (afterTitle === undefined) continue
        item.folderId = id
        item.afterTitle = afterTitle
        item.contentHash = source === undefined ? item.contentHash : contentFingerprint(source, taxonomy, fingerprintConfig)
        item.status = 'pending'
        item.reason = '多条会话共享未被 taxonomy 覆盖的 Android 领域，补建抽屉'
      }
    }
  }
  if (!dryRun) {
    for (const taxonomy of plan.taxonomies) {
      const used = usedFolderIds(plan, taxonomy.workspaceId)
      taxonomy.folders = taxonomy.folders.filter(folder => used.has(folder.id))
      if (taxonomy.folders.length > 0) await store.putTaxonomy(taxonomy.workspaceId, taxonomy)
    }
  }
  plan.taxonomyVersion = Math.max(plan.taxonomyVersion, ...plan.taxonomies.map(item => item.version))
  plan.status = dryRun ? 'dry-run' : 'running'
  plan.updatedAt = Date.now()
  await store.putPlan(plan.planId, plan)
  if (dryRun) return plan
  return applyPlan(ctx, store, plan, cfg, {
    force,
    signal: options.signal,
    markOwn: options.markOwn,
    releaseOwn: options.releaseOwn,
    onProgress: options.onProgress,
  })
}

const LEGACY_SETTINGS_URL = new URL('./settings.json', import.meta.url)
const MIGRATABLE = [
  'enabled', 'models', 'allowProviders', 'denyProviders', 'workspaces', 'allowNewGroups',
  'maxFolders', 'minFolderSize', 'confidenceThreshold', 'evidenceChars', 'includeSubagents',
  'maxTitleBytes', 'maxTokens', 'timeoutMs', 'concurrency', 'sweepMs', 'prompt', 'dryRun',
]

export async function migrateLegacySettings(ctx, log = () => {}) {
  if (!existsSync(LEGACY_SETTINGS_URL)) return false
  try {
    const legacy = JSON.parse(readFileSync(LEGACY_SETTINGS_URL, 'utf8'))
    const patch = {}
    for (const key of MIGRATABLE) if (legacy[key] !== undefined) patch[key] = legacy[key]
    const editor = service(ctx, 'configEditor')
    const entry = ctx?.fiber?.entry
    if (editor === undefined || entry === undefined) return false
    await editor.edit(entry, current => ({ ...current, ...patch }))
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    renameSync(fileURLToPath(LEGACY_SETTINGS_URL), fileURLToPath(new URL(`./settings.json.migrated-${stamp}`, import.meta.url)))
    log(`[auto-session-groups] 旧 settings.json 已迁移`)
    return true
  } catch (error) {
    log(`[auto-session-groups] 旧 settings.json 迁移失败：${errorMessage(error)}`)
    return false
  }
}

export async function apply(ctx, config) {
  const read = () => readConfig(config)
  const log = text => {
    try { ctx.logger?.info?.(text) } catch { /* logger is optional */ }
    console.log(text)
  }
  const store = await openStore(ctx)
  const jobs = new Map()
  const pendingOwn = new Map()
  let activeJob = null
  let activePromise = null
  let controller = null

  for (const [planId, stored] of store.plans.entries()) {
    if (stored.status !== 'running') continue
    const plan = structuredClone(stored)
    plan.status = 'failed'
    plan.updatedAt = Date.now()
    for (const item of plan.items) {
      if (item.status === 'pending') {
        item.status = 'failed'
        item.error = '任务在插件重启前中断'
      }
    }
    await store.putPlan(planId, plan)
  }

  const markOwn = sessionId => {
    pendingOwn.set(sessionId, true)
    return () => pendingOwn.delete(sessionId)
  }
  const releaseOwn = sessionId => pendingOwn.delete(sessionId)

  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'session/title' || event.data?.source?.kind !== 'user') return
    const sessionId = session?.id
    if (sessionId === undefined) return
    if (pendingOwn.delete(sessionId)) return
    const previous = store.getSession(sessionId)
    const workspaceId = previous?.workspaceId ?? (service(ctx, 'workspaceRegistry')?.list?.() ?? [])
      .find(workspace => workspace.sessionIds?.includes(sessionId))?.id
    if (workspaceId === undefined) return
    const parts = String(event.data.title ?? '').split('/').map(part => part.trim()).filter(Boolean)
    void store.putSession(sessionId, {
      sessionId,
      workspaceId,
      folderId: parts.length > 1 ? parts[0] : null,
      leafTitle: parts.at(-1) ?? '',
      contentHash: previous?.contentHash ?? '',
      modelRoute: previous?.modelRoute ?? '',
      titleEventSeq: Number(event.seq),
      source: 'manual',
      manualLocked: true,
      lastFailureAt: previous?.lastFailureAt ?? null,
      failureCount: previous?.failureCount ?? 0,
      renameHistory: previous?.renameHistory ?? [],
      updatedAt: Date.now(),
    }).catch(error => log(`[auto-session-groups] 手动分类记录失败：${errorMessage(error)}`))
  }, { global: true })

  const jobView = async (jobId, includeItems = true) => {
    const memory = jobs.get(jobId)
    const plan = store.getPlan(jobId)
    if (plan !== undefined) {
      const view = summaryOf(plan, includeItems)
      if (memory?.error !== undefined) {
        view.status = 'failed'
        view.error = memory.error
      }
      return { ok: true, ...view }
    }
    if (memory?.error !== undefined) {
      const result = memory.result === undefined ? { status: 'failed' } : summaryOf(memory.result, includeItems)
      result.status = 'failed'
      result.error = memory.error
      return { ok: true, ...result, jobId }
    }
    const sourceId = memory?.kind === 'undo' ? memory.sourcePlanId : jobId
    const source = sourceId === jobId ? undefined : store.getPlan(sourceId)
    if (source === undefined) return { ok: true, jobId, status: memory?.status ?? 'unknown' }
    const view = { ...source, planId: jobId, status: memory?.status ?? source.status }
    if (memory?.kind === 'undo' && memory.result !== undefined) {
      view.status = memory.result.status
      view.items = memory.result.items
      view.updatedAt = memory.result.updatedAt
    }
    const result = summaryOf(view, includeItems)
    if (memory?.error !== undefined) {
      result.status = 'failed'
      result.error = memory.error
    }
    return { ok: true, ...result }
  }

  const startJob = (kind, options) => {
    if (activeJob !== null) throw new Error(`已有整理任务进行中：${activeJob}`)
    const sourcePlanId = kind === 'undo' || kind === 'reapply' ? options.planId : undefined
    const jobId = sourcePlanId === undefined ? (options.planId ?? randomUUID()) : randomUUID()
    const abort = new AbortController()
    controller = abort
    activeJob = jobId
    jobs.set(jobId, { status: 'running', kind, sourcePlanId, startedAt: Date.now() })
    const onProgress = async () => jobs.set(jobId, { status: 'running', kind, sourcePlanId, startedAt: jobs.get(jobId)?.startedAt ?? Date.now() })
    const promise = (kind === 'undo'
      ? (async () => {
        const plan = store.getPlan(options.planId)
        if (plan === undefined) throw new Error('整理计划不存在')
        const draft = { ...plan, planId: jobId }
        draft.status = 'running'
        await store.putPlan(jobId, draft)
        const result = await undoPlan(ctx, store, draft, { signal: abort.signal, markOwn, releaseOwn, onProgress })
        plan.status = result.status
        plan.updatedAt = result.updatedAt
        plan.items = result.items
        await store.putPlan(options.planId, plan)
        await store.plans.delete(jobId)
        return result
      })()
      : kind === 'reapply'
        ? (async () => {
          const source = store.getPlan(options.planId)
          if (source === undefined) throw new Error('整理计划不存在')
          const cfg = read()
          const ids = new Set(source.items.map(item => item.sessionId))
          const inventory = await listInventory(ctx, cfg, 'all-workspaces', abort.signal)
          const selected = inventory.filter(item => ids.has(item.sessionId))
          const rows = await readEvidenceMany(ctx, selected, cfg, {
            concurrency: Math.min(4, Math.max(1, cfg.concurrency + 1)),
            signal: abort.signal,
          })
          return reapplyPlan(ctx, store, source, cfg, {
            planId: jobId,
            evidence: new Map(rows.map(item => [item.sessionId, item])),
            signal: abort.signal,
            markOwn,
            releaseOwn,
            onProgress,
          })
        })()
        : organize(ctx, store, read(), { ...options, planId: jobId, signal: abort.signal, markOwn, releaseOwn, onProgress }))
      .then(plan => {
        jobs.set(jobId, { status: plan.status, kind, sourcePlanId, result: plan, startedAt: jobs.get(jobId)?.startedAt ?? Date.now() })
        return plan
      })
      .catch(async error => {
        const plan = store.getPlan(kind === 'undo' ? options.planId : jobId)
        if (plan?.status === 'running') {
          plan.status = 'failed'
          plan.updatedAt = Date.now()
          await store.putPlan(kind === 'undo' ? options.planId : jobId, plan)
        }
        if (kind === 'undo') {
          const draft = store.getPlan(jobId) ?? { ...(plan ?? { planId: jobId }), planId: jobId }
          draft.status = 'failed'
          draft.updatedAt = Date.now()
          await store.putPlan(jobId, draft)
        }
        jobs.set(jobId, { status: 'failed', kind, sourcePlanId, result: kind === 'undo' ? store.getPlan(jobId) : undefined, error: errorMessage(error), startedAt: jobs.get(jobId)?.startedAt ?? Date.now() })
        throw error
      })
      .finally(() => {
        if (activeJob === jobId) activeJob = null
        if (controller === abort) controller = null
      })
    activePromise = promise
    promise.finally(() => {
      if (activePromise === promise) activePromise = null
    }).catch(() => {})
    return { jobId, promise }
  }

  const pendingAuto = new Set()
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/end' || !read().enabled || activeJob !== null) return
    const sessionId = session?.id
    if (sessionId === undefined || pendingAuto.has(sessionId)) return
    pendingAuto.add(sessionId)
    setTimeout(() => {
      pendingAuto.delete(sessionId)
      if (activeJob !== null || !read().enabled) return
      try {
        startJob('auto', { scope: 'visible', force: false, sessionIds: [sessionId] }).promise.catch(() => {})
      } catch (error) {
        log(`[auto-session-groups] 自动整理跳过：${errorMessage(error)}`)
      }
    }, 15000)
  }, { global: true })

  let lastSweep = Date.now()
  const timer = setInterval(() => {
    const current = read()
    if (!current.enabled || current.sweepMs <= 0 || activeJob !== null) return
    if (Date.now() - lastSweep < current.sweepMs) return
    lastSweep = Date.now()
    try {
      startJob('sweep', { scope: 'visible', force: false }).promise.catch(() => {})
    } catch (error) {
      log(`[auto-session-groups] 兜底整理跳过：${errorMessage(error)}`)
    }
  }, 15000)
  ctx.effect(() => async () => {
    clearInterval(timer)
    controller?.abort(new Error('插件已卸载'))
    if (activePromise !== null) await activePromise.catch(() => {})
    await store.domain.close()
  })

  const webServer = service(ctx, 'webServer')
  if (typeof webServer?.register === 'function') {
    const loopbackOnly = (req, res) => {
      const address = req.socket?.remoteAddress ?? ''
      const ok = address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
      if (!ok) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('loopback only')
      }
      return ok
    }
    const sameOrigin = req => {
      const host = String(req.headers?.host ?? '').toLowerCase()
      const localHost = host === '127.0.0.1:3085' || host === 'localhost:3085' || host === '[::1]:3085'
      const origin = req.headers?.origin
      if (!origin) return localHost
      try {
        const url = new URL(origin)
        return localHost && url.host.toLowerCase() === host
      } catch {
        return false
      }
    }
    const sendJson = (res, code, body) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    const readBody = async req => {
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 1024 * 1024) throw new Error('请求体超过 1 MiB')
        chunks.push(chunk)
      }
      const text = Buffer.concat(chunks).toString('utf8').trim()
      return text === '' ? {} : JSON.parse(text)
    }
    const guard = (req, res) => {
      if (!loopbackOnly(req, res)) return false
      if (!sameOrigin(req)) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('cross-origin request denied')
        return false
      }
      return true
    }
    const register = (path, handler, label) => ctx.effect(() => webServer.register({ kind: 'exact', path, handler, auth: 'anonymous' }), `auto-session-groups:${label}`)

    register('/dsh-auto-session-groups/api/state', async (req, res) => {
      if (!guard(req, res)) return
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'GET only' })
      try {
        const current = read()
        return sendJson(res, 200, {
          ok: true,
          config: current,
          prompt: effectivePolicy(current),
          defaultPrompt: String(rules().policy ?? ''),
          placeholders: rules().placeholders ?? {},
          providers: await modelCatalog(ctx),
          workspaces: workspaceChoices(ctx),
          taxonomies: [...store.taxonomies.entries()].map(([workspaceId, value]) => ({ workspaceId, ...value })),
          plans: store.listPlans(10).map(plan => summaryOf(plan, false)),
          activeJob,
          entryId: ctx?.fiber?.entry?.options?.id ?? null,
          writable: service(ctx, 'configEditor') !== undefined,
        })
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: errorMessage(error) })
      }
    }, 'state')

    register('/dsh-auto-session-groups/api/config', async (req, res) => {
      if (!guard(req, res)) return
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' })
      try {
        const editor = service(ctx, 'configEditor')
        const entry = ctx?.fiber?.entry
        if (editor === undefined || entry === undefined) return sendJson(res, 503, { ok: false, error: '此 profile 不接受配置写入' })
        const patch = validatePatch(await readBody(req))
        await editor.edit(entry, current => ({ ...current, ...patch }))
        return sendJson(res, 200, { ok: true, config: read(), saved: Object.keys(patch) })
      } catch (error) {
        return sendJson(res, 400, { ok: false, error: errorMessage(error) })
      }
    }, 'config')

    register('/dsh-auto-session-groups/api/organize', async (req, res) => {
      if (!guard(req, res)) return
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' })
      try {
        const body = await readBody(req)
        if (!read().enabled) return sendJson(res, 409, { ok: false, error: '插件已关闭（enabled=false）' })
        const { jobId } = startJob('manual', {
          scope: body.scope === 'all-workspaces' ? 'all-workspaces' : 'visible',
          dryRun: body.dryRun === true,
          force: true,
        })
        return sendJson(res, 202, { ok: true, jobId })
      } catch (error) {
        return sendJson(res, 409, { ok: false, error: errorMessage(error) })
      }
    }, 'organize')

    register('/dsh-auto-session-groups/api/job', async (req, res) => {
      if (!guard(req, res)) return
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'GET only' })
      try {
        const url = new URL(req.url, 'http://localhost')
        const jobId = url.searchParams.get('id') ?? activeJob
        if (jobId === null) return sendJson(res, 200, { ok: true, status: 'idle' })
        const includeItems = url.searchParams.get('items') !== '0'
        return sendJson(res, 200, await jobView(jobId, includeItems))
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: errorMessage(error) })
      }
    }, 'job')

    register('/dsh-auto-session-groups/api/undo', async (req, res) => {
      if (!guard(req, res)) return
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' })
      try {
        const body = await readBody(req)
        if (typeof body.planId !== 'string' || body.planId === '') return sendJson(res, 400, { ok: false, error: '缺少 planId' })
        const { jobId } = startJob('undo', { planId: body.planId })
        return sendJson(res, 202, { ok: true, jobId })
      } catch (error) {
        return sendJson(res, 409, { ok: false, error: errorMessage(error) })
      }
    }, 'undo')

    register('/dsh-auto-session-groups/api/reapply', async (req, res) => {
      if (!guard(req, res)) return
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' })
      try {
        const body = await readBody(req)
        if (typeof body.planId !== 'string' || body.planId === '') return sendJson(res, 400, { ok: false, error: '缺少 planId' })
        const { jobId } = startJob('reapply', { planId: body.planId })
        return sendJson(res, 202, { ok: true, jobId })
      } catch (error) {
        return sendJson(res, 409, { ok: false, error: errorMessage(error) })
      }
    }, 'reapply')

    register('/dsh-auto-session-groups/api/run', async (req, res) => {
      if (!guard(req, res)) return
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' })
      try {
        const body = await readBody(req)
        if (!read().enabled) return sendJson(res, 409, { ok: false, error: '插件已关闭（enabled=false）' })
        const { jobId } = startJob('manual', { scope: body.scope ?? 'visible', dryRun: body.dryRun === true, force: false })
        return sendJson(res, 202, { ok: true, jobId })
      } catch (error) {
        return sendJson(res, 409, { ok: false, error: errorMessage(error) })
      }
    }, 'run')

    register('/dsh-auto-session-groups/api/force', async (req, res) => {
      if (!guard(req, res)) return
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' })
      try {
        const body = await readBody(req)
        const { jobId } = startJob('manual', { scope: body.scope ?? 'visible', dryRun: false, force: true })
        return sendJson(res, 202, { ok: true, jobId })
      } catch (error) {
        return sendJson(res, 409, { ok: false, error: errorMessage(error) })
      }
    }, 'force')
  }

  const initial = read()
  log(`[auto-session-groups] 已挂载 rules v${rules().version} · AI 抽屉分类 · 模型 ${initial.models.join(' , ') || '(部署默认)'} · 并发 ${initial.concurrency} · 范围 ${initial.workspaces.join(' , ') || '(全部工作区)'}`)
  void migrateLegacySettings(ctx, log)
}
