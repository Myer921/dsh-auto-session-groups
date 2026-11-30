import { storageLibrary, zodLibrary } from './runtime.js'

const z = zodLibrary()
const { defineDomain, domainTable } = storageLibrary()

const nullableNumber = z.number().int().nonnegative().nullable()
const nullableString = z.string().nullable()

const folderSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(''),
  aliases: z.array(z.string()).default([]),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
})

const taxonomySchema = z.object({
  workspaceId: z.string().min(1),
  path: z.string().min(1),
  title: z.string().min(1),
  folders: z.array(folderSchema).default([]),
  version: z.number().int().nonnegative().default(1),
  updatedAt: z.number().int().nonnegative(),
})

const sessionSchema = z.object({
  sessionId: z.string().min(1),
  workspaceId: z.string().min(1),
  folderId: nullableString,
  leafTitle: z.string().default(''),
  contentHash: z.string().default(''),
  modelRoute: z.string().default(''),
  titleEventSeq: nullableNumber,
  source: z.enum(['ai', 'manual', 'unknown']).default('unknown'),
  manualLocked: z.boolean().default(false),
  lastFailureAt: nullableNumber,
  failureCount: z.number().int().nonnegative().default(0),
  renameHistory: z.array(z.number().int().nonnegative()).default([]),
  updatedAt: z.number().int().nonnegative(),
})

const planItemSchema = z.object({
  sessionId: z.string().min(1),
  workspaceId: z.string().min(1),
  beforeTitle: z.string(),
  afterTitle: nullableString,
  folderId: nullableString,
  confidence: z.number().min(0).max(1),
  reason: z.string().default(''),
  contentHash: z.string().default(''),
  modelRoute: z.string().default(''),
  status: z.enum(['pending', 'applied', 'skipped', 'failed', 'stale', 'ungrouped']).default('pending'),
  error: z.string().optional(),
  titleEventSeq: nullableNumber,
})

const planSchema = z.object({
  planId: z.string().min(1),
  status: z.enum(['running', 'dry-run', 'applied', 'partial', 'failed', 'undone']),
  scope: z.enum(['visible', 'all-workspaces']),
  dryRun: z.boolean(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  taxonomyVersion: z.number().int().nonnegative().default(1),
  taxonomies: z.array(taxonomySchema).default([]),
  items: z.array(planItemSchema).default([]),
})

export const autoSessionGroupsDomain = defineDomain({
  name: 'auto_session_groups_v1',
  version: 1,
  layout: 'per-record',
  tables: {
    taxonomies: domainTable(taxonomySchema),
    sessions: domainTable(sessionSchema),
    plans: domainTable(planSchema),
  },
})

export async function openStore(ctx) {
  const storageDomain = ctx?.storageDomain ?? ctx?.get?.('storageDomain')
  if (storageDomain === undefined) throw new Error('storageDomain service is unavailable')
  const domain = await storageDomain.open(autoSessionGroupsDomain)
  const taxonomies = domain.table('taxonomies')
  const sessions = domain.table('sessions')
  const plans = domain.table('plans')
  return {
    domain,
    taxonomies,
    sessions,
    plans,
    getTaxonomy: workspaceId => {
      const value = taxonomies.get(workspaceId)
      return value === undefined ? undefined : structuredClone(value)
    },
    putTaxonomy: async (workspaceId, value) => taxonomies.put(workspaceId, structuredClone(value)),
    getSession: sessionId => {
      const value = sessions.get(sessionId)
      return value === undefined ? undefined : structuredClone(value)
    },
    putSession: async (sessionId, value) => sessions.put(sessionId, structuredClone(value)),
    getPlan: planId => {
      const value = plans.get(planId)
      return value === undefined ? undefined : structuredClone(value)
    },
    putPlan: async (planId, value) => plans.put(planId, structuredClone(value)),
    listPlans(limit = 20) {
      return [...plans.entries()]
        .map(([planId, value]) => ({ planId, ...structuredClone(value) }))
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, Math.max(1, Math.min(Number(limit) || 20, 100)))
    },
  }
}
