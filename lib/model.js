/**
 * dsh-context-domains — domain model.
 *
 * Pure functions only: no Cordis, no filesystem, no clock. Everything the
 * plugin decides about "which tools belong to which domain" is decided here, so
 * the same code can be unit-tested without a Host and reused by any surface
 * (settings page, HTTP API, pill row).
 *
 * Vocabulary
 *  - Domain   a named group of tools a user can hide per conversation.
 *  - Rule     how a domain claims tools automatically: prefixes + exact names.
 *  - Override what the user decided by hand: `include` adds a tool that no rule
 *             matches, `exclude` removes one a rule would have claimed.
 *             An override ALWAYS beats a rule, in both directions.
 *  - Preset   one complete set of domains. Exactly one preset is active; a
 *             preset switch replaces the whole domain set.
 *
 * @module dsh-context-domains/model
 */

/** Current on-disk document version. */
export const CONFIG_VERSION = 2

/**
 * Normalize one localized label. A bare string is used for every locale.
 * @param value - the raw config value.
 * @param fallback - text to use when nothing usable is present.
 * @returns a `{ en, zh }` pair with no empty members.
 */
function label(value, fallback) {
  if (typeof value === 'string' && value.trim() !== '') {
    return { en: value.trim(), zh: value.trim() }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const en = typeof value.en === 'string' && value.en.trim() !== '' ? value.en.trim() : ''
    const zh = typeof value.zh === 'string' && value.zh.trim() !== '' ? value.zh.trim() : ''
    if (en !== '' || zh !== '') return { en: en === '' ? zh : en, zh: zh === '' ? en : zh }
  }
  return { en: fallback, zh: fallback }
}

/** Unique, non-empty strings only. */
function strings(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const out = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const text = item.trim()
    if (text === '' || seen.has(text)) continue
    seen.add(text)
    out.push(text)
  }
  return out
}

/** Reject ids that cannot round-trip through a URL or a YAML key. */
const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/i

/**
 * @param value - candidate id.
 * @returns whether the id is usable.
 */
export function isValidId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value)
}

/**
 * Normalize one domain. A domain with no rule and no include cannot claim
 * anything, so it is dropped rather than saved as a pill that governs nothing.
 * @param raw - the raw domain object.
 * @param index - fallback order.
 * @returns a domain, or undefined when it is unusable.
 */
export function normalizeDomain(raw, index) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (!isValidId(id)) return undefined

  const rules = raw.rules !== null && typeof raw.rules === 'object' ? raw.rules : {}
  const prefixes = strings(rules.prefixes ?? raw.prefixes)
  const names = strings(rules.names ?? raw.names)
  const include = strings(raw.include)
  const exclude = strings(raw.exclude)
  // Prompt sections to shadow while this domain is hidden. Carried over from
  // 0.1.0 unchanged: an MCP server can contribute a prompt section as well as
  // tools, and hiding only the tools would leave the section's tokens in place.
  const sections = strings(raw.sections)

  // `exclude` wins, so a tool cannot be both explicitly in and explicitly out.
  const included = new Set(include.filter(name => !exclude.includes(name)))
  if (prefixes.length === 0 && names.length === 0 && included.size === 0) return undefined

  return {
    id,
    name: label(raw.name ?? raw.en, id),
    description: label(raw.description ?? raw.desc, ''),
    icon: typeof raw.icon === 'string' && raw.icon !== '' ? raw.icon : undefined,
    rules: { prefixes, names },
    include: [...included],
    exclude,
    sections,
    defaultOn: raw.defaultOn === true || raw.default === 'on' || raw.default === true,
    order: Number.isFinite(raw.order) ? raw.order : index,
  }
}

/**
 * Normalize one preset.
 * @param raw - the raw preset object.
 * @param index - fallback order.
 * @returns a preset, or undefined when it has no usable domain.
 */
export function normalizePreset(raw, index) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const id = typeof raw.id === 'string' && raw.id.trim() !== '' ? raw.id.trim() : `p${index + 1}`
  const seen = new Set()
  const domains = []
  for (const [position, item] of (Array.isArray(raw.domains) ? raw.domains : []).entries()) {
    const domain = normalizeDomain(item, position)
    if (domain === undefined || seen.has(domain.id)) continue
    seen.add(domain.id)
    domains.push(domain)
  }
  domains.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  return {
    id,
    name: label(raw.name, id),
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    domains: domains.map((domain, position) => ({ ...domain, order: position })),
    // Kept so the settings page can say "generated by AI, revised N times".
    origin: raw.origin === 'ai' ? 'ai' : 'manual',
  }
}

/**
 * Normalize the whole document. Never throws: a broken file starts empty rather
 * than taking the Host down.
 * @param raw - parsed JSON, or anything else.
 * @returns the config document.
 */
export function normalizeConfig(raw) {
  const doc = { version: CONFIG_VERSION, activePresetId: '', presets: [] }
  if (raw === null || typeof raw !== 'object') return doc
  const presets = []
  const ids = new Set()
  for (const [index, item] of (Array.isArray(raw.presets) ? raw.presets : []).entries()) {
    const preset = normalizePreset(item, index)
    if (preset === undefined || ids.has(preset.id)) continue
    ids.add(preset.id)
    presets.push(preset)
  }
  doc.presets = presets
  const active = typeof raw.activePresetId === 'string' ? raw.activePresetId : ''
  doc.activePresetId = ids.has(active) ? active : (presets[0]?.id ?? '')
  return doc
}

/**
 * The preset currently in force.
 * @param doc - normalized config document.
 * @returns the active preset, or undefined when none exists.
 */
export function activePreset(doc) {
  return doc.presets.find(preset => preset.id === doc.activePresetId)
}

/**
 * Whether one tool belongs to a domain by rule alone.
 * @param domain - normalized domain.
 * @param toolName - registered tool name.
 * @returns whether a prefix or exact name claims it.
 */
export function ruleMatches(domain, toolName) {
  if (domain.rules.names.includes(toolName)) return true
  return domain.rules.prefixes.some(prefix => toolName.startsWith(prefix))
}

/**
 * Whether a domain claims one tool, with overrides applied.
 *
 * `exclude` is checked first: it removes a tool even when a rule matched, which
 * is the only way to carve an exception out of a broad prefix such as
 * `mcp__wps-office__`. `include` then adds a tool no rule reaches.
 * @param domain - normalized domain.
 * @param toolName - registered tool name.
 * @returns whether the domain governs it.
 */
export function claims(domain, toolName) {
  if (domain.exclude.includes(toolName)) return false
  if (domain.include.includes(toolName)) return true
  return ruleMatches(domain, toolName)
}

/**
 * Every tool a domain governs, from the registry's own list.
 * @param domain - normalized domain.
 * @param allNames - every restrictable tool name.
 * @returns the claimed names, sorted.
 */
export function membersOf(domain, allNames) {
  return allNames.filter(toolName => claims(domain, toolName)).sort()
}

/**
 * Check a preset before it is saved.
 *
 * Two domains claiming one tool is refused rather than resolved by order: a tool
 * that belongs to two pills disappears only when BOTH are off, which reads as a
 * bug to whoever is clicking. A rule that matches nothing is only a warning when
 * the registry has not caught up yet, so it is reported separately.
 * @param preset - normalized preset.
 * @param allNames - every restrictable tool name.
 * @returns { errors, warnings } — errors block the save.
 */
export function validatePreset(preset, allNames) {
  const errors = []
  const warnings = []
  const known = new Set(allNames)
  const owner = new Map()

  for (const domain of preset.domains) {
    const claimed = membersOf(domain, allNames)
    for (const toolName of claimed) {
      const previous = owner.get(toolName)
      if (previous !== undefined) {
        errors.push({
          code: 'conflict',
          message: `"${toolName}" 同时属于 "${previous}" 和 "${domain.id}"`,
          tool: toolName,
          domains: [previous, domain.id],
        })
      } else {
        owner.set(toolName, domain.id)
      }
    }
    // A rule that reaches no live tool is usually a typo in a prefix.
    for (const prefix of domain.rules.prefixes) {
      if (!allNames.some(toolName => toolName.startsWith(prefix))) {
        warnings.push({
          code: 'dead-prefix',
          message: `域 "${domain.id}" 的前缀 "${prefix}" 当前没有匹配到任何工具`,
          domain: domain.id,
          prefix,
        })
      }
    }
    for (const name of domain.include) {
      if (!known.has(name) && !domain.rules.prefixes.some(prefix => name.startsWith(prefix))) {
        warnings.push({
          code: 'unknown-tool',
          message: `域 "${domain.id}" 手工加入的 "${name}" 当前不存在`,
          domain: domain.id,
          tool: name,
        })
      }
    }
  }

  return { errors, warnings }
}

/**
 * Tools the active preset does not govern.
 * @param preset - normalized preset.
 * @param allNames - every restrictable tool name.
 * @returns ungoverned names, sorted.
 */
export function unassignedTools(preset, allNames) {
  const governed = new Set()
  for (const domain of preset.domains) {
    for (const toolName of membersOf(domain, allNames)) governed.add(toolName)
  }
  return allNames.filter(toolName => !governed.has(toolName)).sort()
}

/**
 * Group tool names into `prefix*` buckets for display and AI input.
 *
 * `mcp__wps-office__x` buckets under `mcp__wps-office__*`, `cua_driver_native__x`
 * under `cua_driver_native__*`, and a name without a separator under its own
 * bucket key `''`.
 * @param names - tool names.
 * @returns buckets sorted widest-first.
 */
export function bucketize(names) {
  const buckets = new Map()
  for (const toolName of names) {
    let key = ''
    const server = /^(mcp__[^_]+__)/.exec(toolName)
    if (server !== null) {
      key = `${server[1]}*`
    } else {
      const stem = /^([a-z0-9]+(?:_[a-z0-9]+)*__)/.exec(toolName)
      if (stem !== null) {
        key = `${stem[1]}*`
      } else {
        const segment = /^([a-z0-9]+_)/.exec(toolName)
        key = segment === null ? '' : `${segment[1]}*`
      }
    }
    const bucket = buckets.get(key)
    if (bucket === undefined) buckets.set(key, [toolName])
    else bucket.push(toolName)
  }
  return [...buckets.entries()]
    .map(([key, list]) => ({ key, list: list.slice().sort() }))
    .sort((a, b) => b.list.length - a.list.length || a.key.localeCompare(b.key))
}
