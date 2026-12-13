/**
 * dsh-context-domains — config persistence.
 *
 * One JSON document holds every preset. Writes are serialized and atomic
 * (temp file + rename) so a crash cannot leave a half-written config, and a
 * corrupt file is preserved as `.bad-<ts>` before the plugin starts empty.
 *
 * Session toggles deliberately live in a SEPARATE file (`context-domains.json`,
 * inherited from 0.1.0): they change on every pill click, while this document
 * changes only when the user edits a preset. Mixing them would rewrite preset
 * JSON hundreds of times a day.
 *
 * @module dsh-context-domains/store
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

import { CONFIG_VERSION, normalizeConfig } from './model.js'

/**
 * The DSH home the Host itself uses.
 * @param env - process environment.
 * @returns the absolute directory.
 */
export function dshHome(env = process.env) {
  const raw = env.DSH_HOME
  if (typeof raw === 'string' && raw.trim() !== '') return raw.trim()
  return path.join(os.homedir(), '.dsh')
}

/**
 * @param env - process environment.
 * @returns the directory holding this plugin's own files.
 */
export function dataDir(env = process.env) {
  return path.join(dshHome(env), 'context-domains')
}

/**
 * @param env - process environment.
 * @returns the absolute path of the preset document.
 */
export function configFile(env = process.env) {
  return path.join(dataDir(env), 'config.json')
}

/**
 * The 0.1.0 session-toggle file, kept where it always was so existing
 * conversations keep their per-domain positions.
 * @param env - process environment.
 * @returns the absolute path.
 */
export function sessionFile(env = process.env) {
  return path.join(dshHome(env), 'context-domains.json')
}

/**
 * Build a preset from the pre-2.0 row config (`{ defaultEnabled, domains: [...] }`),
 * so an existing profile keeps working after the upgrade.
 *
 * The old shape used `prefixes` / `names` / `exclude` / `default`; the new model
 * keeps `rules.prefixes` / `rules.names` / `exclude` / `defaultOn`. `except` in
 * 0.1.0 meant "never govern this tool", which is exactly `exclude`.
 * @param rowConfig - the `config` object from the cordis row.
 * @param now - ISO timestamp for the preset.
 * @returns a preset definition, or undefined when the row carries no domains.
 */
export function presetFromRowConfig(rowConfig, now = new Date().toISOString()) {
  const rows = Array.isArray(rowConfig?.domains) ? rowConfig.domains : []
  if (rows.length === 0) return undefined
  return {
    id: 'default',
    name: { en: 'Default', zh: '默认' },
    createdAt: now,
    updatedAt: now,
    origin: 'manual',
    domains: rows.map((row, index) => ({
      id: String(row.id ?? `domain-${index}`),
      name: { en: String(row.en ?? row.id ?? ''), zh: String(row.zh ?? row.en ?? row.id ?? '') },
      description: { en: String(row.descEn ?? row.desc ?? ''), zh: String(row.desc ?? row.descEn ?? '') },
      icon: row.icon,
      rules: {
        prefixes: Array.isArray(row.prefixes) ? row.prefixes : [],
        names: Array.isArray(row.names) ? row.names : [],
      },
      include: [],
      // `except` and `exclude` mean the same thing: hand-carved exceptions.
      exclude: [...(Array.isArray(row.except) ? row.except : []), ...(Array.isArray(row.exclude) ? row.exclude : [])],
      sections: Array.isArray(row.sections) ? row.sections : [],
      defaultOn: row.default === true || row.default === 'on',
      order: index,
    })),
  }
}

/**
 * Create the config store.
 * @param options.file - absolute path of config.json.
 * @param options.logger - Cordis logger (may be undefined).
 * @param options.now - injectable clock, for tests.
 * @returns the store handle.
 */
export function createStore({ file, logger, now = () => Date.now() }) {
  const listeners = new Set()
  let doc = normalizeConfig(undefined)
  let chain = Promise.resolve()
  let loaded = false

  const log = (level, message) => {
    const fn = logger?.[level]
    if (typeof fn === 'function') fn.call(logger, `[context-domains] ${message}`)
  }

  const emit = reason => {
    for (const listener of listeners) {
      try {
        listener(doc, reason)
      } catch (error) {
        log('warn', `listener failed: ${error?.message ?? error}`)
      }
    }
  }

  async function persist(next) {
    await fs.mkdir(path.dirname(file), { recursive: true })
    const temp = `${file}.tmp-${process.pid}-${now()}`
    await fs.writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
    await fs.rename(temp, file)
  }

  return {
    /** Absolute path, for diagnostics in the settings page. */
    get file() {
      return file
    },

    /** Whether load() found an existing document (false means "needs seeding"). */
    get existed() {
      return loaded
    },

    /** Read-only view. Do not mutate. */
    document() {
      return doc
    },

    /**
     * Read the document from disk.
     * @returns true when a document existed, false when the caller must seed one.
     */
    async load() {
      try {
        const text = await fs.readFile(file, 'utf8')
        doc = normalizeConfig(JSON.parse(text))
        loaded = true
        return true
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          // Keep the evidence, then start clean: a broken config must not stop the Host.
          try {
            await fs.rename(file, `${file}.bad-${now()}`)
            log('warn', `config unreadable (${error?.code ?? error?.message}); kept a copy and started empty`)
          } catch {
            /* the backup itself failed; an empty start is still the best outcome */
          }
        }
        doc = normalizeConfig(undefined)
        loaded = false
        return false
      }
    },

    /** Subscribe to committed changes. */
    onChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },

    /**
     * Serialized read-modify-write. `mutate` may throw to abort; nothing on disk
     * or in memory changes when it does.
     * @param mutate - receives a mutable clone of the document.
     * @param reason - passed to listeners ("preset", "domains", "activate", …).
     * @returns the mutate function's result.
     */
    mutate(mutate, reason = 'update') {
      const run = async () => {
        const next = structuredClone(doc)
        const result = await mutate(next)
        next.version = CONFIG_VERSION
        await persist(next)
        doc = next
        loaded = true
        emit(reason)
        return result
      }
      const queued = chain.then(run, run)
      chain = queued.then(() => undefined, () => undefined)
      return queued
    },
  }
}
