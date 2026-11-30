import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { service } from './runtime.js'

const RULES_URL = new URL('./rules.json', import.meta.url)
let cachedRules
export function rules() {
  cachedRules ??= JSON.parse(readFileSync(RULES_URL, 'utf8'))
  return cachedRules
}

export function effectivePolicy(cfg) {
  const custom = typeof cfg?.prompt === 'string' ? cfg.prompt.trim() : ''
  return custom === '' ? String(rules().policy ?? '') : custom
}

export function parseRoute(value) {
  const text = String(value ?? '').trim()
  const slash = text.indexOf('/')
  if (slash <= 0 || slash === text.length - 1) return undefined
  return { provider: text.slice(0, slash), model: text.slice(slash + 1) }
}

export function knownProviders(ctx) {
  try {
    const list = ctx.llm?.listProviders?.() ?? []
    const ids = list
      .map(entry => (typeof entry === 'string' ? entry : entry?.id ?? entry?.provider?.id ?? entry?.name))
      .filter(Boolean)
    return ids.length === 0 ? undefined : new Set(ids)
  } catch {
    return undefined
  }
}

export function defaultRoute(ctx) {
  try {
    const getter = service(ctx, 'agentDefaultModel')
    const selection = getter?.currentSelection?.()
    const chosen = selection?.next ?? selection?.lastUsed ?? selection
    if (chosen?.provider !== undefined && chosen?.model !== undefined) {
      return { provider: chosen.provider, model: chosen.model }
    }
  } catch {
    // no deployment default
  }
  return undefined
}

export function candidateRoutes(ctx, cfg, dropped = []) {
  const allowed = new Set(cfg?.allowProviders ?? [])
  const denied = new Set(cfg?.denyProviders ?? [])
  const configured = (cfg?.models ?? []).map(parseRoute).filter(Boolean)
  const routes = configured.length > 0 ? configured : [defaultRoute(ctx)].filter(Boolean)
  const permitted = routes.filter(route =>
    !denied.has(route.provider) && (allowed.size === 0 || allowed.has(route.provider)),
  )
  const known = knownProviders(ctx)
  if (known === undefined) return permitted
  const alive = []
  for (const route of permitted) {
    if (known.has(route.provider)) alive.push(route)
    else dropped.push(route.provider)
  }
  return alive
}

function extractJson(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') throw new Error('模型没吐正文')
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced?.[1] ?? text
  const start = candidate.indexOf('{')
  if (start === -1) throw new Error('模型输出不是合法 JSON：缺少对象')
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < candidate.length; index += 1) {
    const char = candidate[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) {
        try {
          return JSON.parse(candidate.slice(start, index + 1))
        } catch (error) {
          throw new Error(`模型输出不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
  }
  throw new Error('模型输出不是合法 JSON：对象未闭合')
}

async function callModel(ctx, route, system, user, cfg, signal) {
  const controller = new AbortController()
  const timeoutMs = Math.max(1000, Number(cfg?.timeoutMs) || 60000)
  const timer = setTimeout(() => controller.abort(new Error('分类超时')), timeoutMs)
  const fused = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal])
  let text = ''
  let finish
  try {
    for await (const chunk of ctx.llm.stream({
      provider: route.provider,
      model: route.model,
      system,
      messages: [{
        id: crypto.randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: user }],
        source: { kind: 'dsh-auto-session-groups' },
      }],
      maxTokens: Math.max(512, Number(cfg?.maxTokens) || 4096),
      temperature: 0.1,
      signal: fused,
      purpose: 'auto-session-groups',
    })) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      if (chunk?.type === 'finish') {
        finish = chunk.reason
        break
      }
    }
    if (finish === undefined) throw new Error('模型流没有 finish 终态')
    if (finish.kind !== 'stop') {
      const detail = finish.failure === undefined ? '' : `：${JSON.stringify(finish.failure)}`
      throw new Error(`模型终态 ${finish.kind}${detail}`)
    }
    if (text.trim() === '') throw new Error('模型没吐正文')
    return { raw: text.trim(), route }
  } finally {
    clearTimeout(timer)
  }
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function generate(ctx, cfg, system, user, signal, dropped = []) {
  const routes = candidateRoutes(ctx, cfg, dropped)
  if (routes.length === 0) {
    throw new Error(`没有可用模型路由（失效 ${[...new Set(dropped)].join(', ') || '无'}）`)
  }
  let lastError
  for (const route of routes) {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        return await callModel(ctx, route, system, user, cfg, signal)
      } catch (error) {
        lastError = error
        const message = error instanceof Error ? error.message : String(error)
        const throttled = /(?:429|rate[\s_-]?limit|throttl|resourceexhausted)/i.test(message)
        if (!throttled || attempt === 3) break
        await wait(1200 * attempt, signal)
      }
    }
  }
  throw lastError ?? new Error('所有候选模型都失败了')
}

function hash(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 24)
}

function compact(value, limit = 160) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length <= limit ? text : text.slice(0, limit - 1) + '…'
}

function folderId(value, name) {
  const raw = String(value ?? '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
  return raw === '' ? hash(name).slice(0, 12) : raw
}

const ACTION_ONLY = new Set(['开发', '修复', '部署', '整理', '调研', '咨询', '写作', '规划', '分析', '闲聊', '其他', '未分类'])

function folderName(value) {
  const text = compact(value, 24).replace(/[\/\\]/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (text.length < 2 || text.length > 12 || ACTION_ONLY.has(text)) return undefined
  return text
}

function leafTitle(value, fallback = '') {
  const raw = compact(value, 80).replace(/[\/\\]/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').trim()
  const text = raw === '' ? compact(fallback, 40).replace(/[\/\\]/g, ' ').trim() : raw
  return text === '' ? '未命名会话' : text
}

function fitTitle(folder, leaf, maxBytes = 80) {
  const cap = Math.max(24, Math.min(Number(maxBytes) || 80, 80))
  const prefix = `${folder}/`
  const budget = cap - Buffer.byteLength(prefix, 'utf8')
  if (budget < 4) return undefined
  let output = leaf
  while (Buffer.byteLength(output, 'utf8') > budget && output.length > 1) output = output.slice(0, -1)
  const title = prefix + output
  return Buffer.byteLength(title, 'utf8') <= cap ? title : undefined
}

function taxonomyFingerprint(taxonomy) {
  return JSON.stringify({
    version: taxonomy.version,
    folders: [...taxonomy.folders]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(folder => ({ id: folder.id, name: folder.name, description: folder.description, aliases: [...folder.aliases].sort() })),
  })
}

export function promptFingerprint(cfg) {
  return hash([rules().version, effectivePolicy(cfg), rules().designInstructions, rules().assignInstructions].join('\n'))
}

export function contentFingerprint(evidence, taxonomy, cfg) {
  return hash([
    evidence.contentHashBase,
    taxonomy.version,
    promptFingerprint(cfg),
    (cfg.models ?? []).join(','),
    cfg.maxFolders,
    cfg.minFolderSize,
    cfg.confidenceThreshold,
    cfg.allowNewGroups,
    cfg.evidenceChars,
    cfg.maxTitleBytes,
    [...(cfg.allowProviders ?? [])].sort(),
    [...(cfg.denyProviders ?? [])].sort(),
  ].join('|'))
}

export async function designTaxonomy(ctx, workspace, evidence, existing, cfg, signal) {
  if (cfg.allowNewGroups === false && existing !== undefined) {
    return { taxonomy: structuredClone(existing), retired: [], raw: '', route: { provider: '', model: '' } }
  }
  const system = [effectivePolicy(cfg), rules().designInstructions].join('\n\n')
  const user = JSON.stringify({
    workspace: { id: workspace.workspaceId, title: workspace.workspaceTitle, path: workspace.workspacePath },
    existing_taxonomy: existing ?? null,
    max_folders: cfg.maxFolders,
    min_folder_size: cfg.minFolderSize,
    sessions: evidence.map(item => ({ session_id: item.sessionId, title: item.title, evidence: item.text })),
  }, null, 2)
  const existingFolders = existing?.folders ?? []
  const byId = new Map(existingFolders.map(folder => [folder.id, folder]))
  const byName = new Map(existingFolders.map(folder => [folder.name, folder]))
  const byAlias = new Map(existingFolders.flatMap(folder => folder.aliases.map(alias => [alias, folder])))
  const normalize = output => {
    if (!Array.isArray(output.folders)) throw new Error('抽屉设计输出缺少 folders 数组')
    const nextFolders = []
    const nextUsed = new Set()
    for (const entry of output.folders) {
      const name = folderName(entry?.name)
      if (name === undefined) continue
      const reused = byId.get(entry?.id) ?? byName.get(name) ?? byAlias.get(name)
      const id = reused?.id ?? folderId(entry?.id, name)
      if (nextUsed.has(id)) continue
      nextUsed.add(id)
      const now = Date.now()
      nextFolders.push({
        id,
        name: reused?.name ?? name,
        description: compact(entry?.description ?? reused?.description, 160),
        aliases: [...new Set([...(reused?.aliases ?? []), ...(Array.isArray(entry?.aliases) ? entry.aliases.map(compact) : [])])].filter(Boolean).slice(0, 8),
        createdAt: reused?.createdAt ?? now,
        updatedAt: now,
      })
    }
    return { folders: nextFolders, used: nextUsed }
  }
  let generated = await generate(ctx, cfg, system, user, signal)
  let raw = generated.raw
  let route = generated.route
  let output = extractJson(raw)
  let { folders, used } = normalize(output)
  if (folders.length === 0 && evidence.length === 1) {
    generated = await generate(ctx, cfg, `${system}\n\n本工作区只有一条会话。必须输出一个非空 folders 数组，并为这条会话设计一个具体主题抽屉；min_folder_size 不适用于单会话工作区。`, user, signal)
    raw = generated.raw
    route = generated.route
    output = extractJson(raw)
    ;({ folders, used } = normalize(output))
  }
  if (cfg.allowNewGroups === false && existing !== undefined) {
    folders = existing.folders.map(folder => ({ ...folder, aliases: [...folder.aliases] }))
    used.clear()
    for (const folder of folders) used.add(folder.id)
  }
  if (folders.length === 0) throw new Error('模型没有给出可用抽屉')
  if (folders.length > cfg.maxFolders) folders.splice(cfg.maxFolders)
  const retired = [...new Set((Array.isArray(output.retired_folder_ids) ? output.retired_folder_ids : [])
    .filter(id => existingFolders.some(folder => folder.id === id) && !used.has(id)))]
  const now = Date.now()
  const previousFingerprint = existing === undefined ? '' : taxonomyFingerprint(existing)
  const next = {
    workspaceId: workspace.workspaceId,
    path: workspace.workspacePath,
    title: workspace.workspaceTitle,
    folders,
    version: existing === undefined ? 1 : (previousFingerprint === taxonomyFingerprint({ ...existing, folders }) ? existing.version : existing.version + 1),
    updatedAt: now,
  }
  return { taxonomy: next, retired, raw, route }
}

export async function assignEvidence(ctx, workspace, evidence, taxonomy, cfg, signal) {
  const system = [effectivePolicy(cfg), rules().assignInstructions].join('\n\n')
  const user = JSON.stringify({
    workspace: { id: workspace.workspaceId, title: workspace.workspaceTitle, path: workspace.workspacePath },
    taxonomy: taxonomy.folders,
    sessions: evidence.map(item => ({ session_id: item.sessionId, title: item.title, evidence: item.text })),
  }, null, 2)
  const { raw, route } = await generate(ctx, cfg, system, user, signal)
  const output = extractJson(raw)
  if (!Array.isArray(output.assignments)) throw new Error('归类输出缺少 assignments 数组')
  const bySession = new Map(output.assignments.map(entry => [entry?.session_id, entry]))
  const folders = new Map(taxonomy.folders.map(folder => [folder.id, folder]))
  const items = evidence.map(item => {
    const entry = bySession.get(item.sessionId)
    const beforeTitle = item.title ?? ''
    if (entry === undefined) {
      return { sessionId: item.sessionId, workspaceId: workspace.workspaceId, beforeTitle, afterTitle: null, folderId: null, confidence: 0, reason: '模型遗漏该会话', status: 'ungrouped', titleEventSeq: item.titleEventSeq }
    }
    const folderId = entry.folder_id == null ? null : String(entry.folder_id)
    const folder = folderId === null ? undefined : folders.get(folderId)
    const confidence = Math.max(0, Math.min(Number(entry.confidence) || 0, 1))
    const reason = compact(entry.reason)
    if (folderId !== null && folder === undefined) {
      return { sessionId: item.sessionId, workspaceId: workspace.workspaceId, beforeTitle, afterTitle: null, folderId: null, confidence, reason: `未知抽屉 ${folderId}`, status: 'skipped', titleEventSeq: item.titleEventSeq }
    }
    if (folder === undefined) {
      return { sessionId: item.sessionId, workspaceId: workspace.workspaceId, beforeTitle, afterTitle: null, folderId: null, confidence, reason, status: 'ungrouped', titleEventSeq: item.titleEventSeq }
    }
    if (confidence < cfg.confidenceThreshold) {
      return { sessionId: item.sessionId, workspaceId: workspace.workspaceId, beforeTitle, afterTitle: null, folderId: folder.id, confidence, reason: `置信度不足：${reason}`, status: 'skipped', titleEventSeq: item.titleEventSeq }
    }
    const leaf = leafTitle(entry.title, beforeTitle.split('/').at(-1))
    const afterTitle = fitTitle(folder.name, leaf, cfg.maxTitleBytes)
    if (afterTitle === undefined) {
      return { sessionId: item.sessionId, workspaceId: workspace.workspaceId, beforeTitle, afterTitle: null, folderId: folder.id, confidence, reason: '抽屉名过长，标题字节上限不足', status: 'skipped', titleEventSeq: item.titleEventSeq }
    }
    if (afterTitle === beforeTitle) {
      return { sessionId: item.sessionId, workspaceId: workspace.workspaceId, beforeTitle, afterTitle, folderId: folder.id, confidence, reason, status: 'skipped', titleEventSeq: item.titleEventSeq }
    }
    return { sessionId: item.sessionId, workspaceId: workspace.workspaceId, beforeTitle, afterTitle, folderId: folder.id, confidence, reason, status: 'pending', titleEventSeq: item.titleEventSeq }
  })
  return { items, raw, route }
}
