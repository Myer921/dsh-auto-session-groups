import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const pluginRoot = fileURLToPath(new URL('../../../', import.meta.url))

function roots() {
  return [
    process.env.DSH_PROFILE_DIR && join(process.env.DSH_PROFILE_DIR, 'package.json'),
    process.env.DSH_HOME && join(process.env.DSH_HOME, 'profiles', 'web', 'package.json'),
    join(pluginRoot, 'profiles', 'web', 'package.json'),
    process.env.DSH_INSTALL_DIR && join(process.env.DSH_INSTALL_DIR, 'package.json'),
    join(pluginRoot, 'runtime', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
  ].filter(Boolean)
}

export function runtimeRequire(name) {
  const failures = []
  for (const root of roots()) {
    try {
      return createRequire(root)(name)
    } catch (error) {
      failures.push(`${root}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  throw new Error(`resolve ${name} failed: ${failures.join(' | ')}`)
}

export function schemaLibrary() {
  const loaded = runtimeRequire('@deepseek-ai/schemastery')
  const schema = loaded?.default ?? loaded
  if (typeof schema !== 'function') throw new Error('@deepseek-ai/schemastery did not export a schema factory')
  return schema
}

export function zodLibrary() {
  const loaded = runtimeRequire('zod')
  return loaded?.z ?? loaded?.default ?? loaded
}

export function storageLibrary() {
  return runtimeRequire('@deepseek-ai/dsh-storage-domain')
}

export function service(ctx, key) {
  try {
    const value = typeof ctx?.get === 'function' ? ctx.get(key) : undefined
    if (value !== undefined) return value
  } catch {
    // fall through to the direct property for test doubles and older hosts
  }
  try {
    return ctx?.[key]
  } catch {
    return undefined
  }
}

export function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}
