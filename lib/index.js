/**
 * dsh-context-domains — host half, v2.
 *
 * Pills under the composer that hide whole tool domains per conversation, plus
 * a settings surface that owns the domain definitions themselves.
 *
 * Two independent mechanisms, because they travel different paths:
 *
 * 1. Tools — `agent.ctx.tools.restrict({ deny })` removes inherited tools from
 *    that scope's view. The reserved `run_code` transport sits outside the
 *    filterable layers and survives.
 * 2. Prompt — a domain may name prompt sections (`mcp:<server>`) whose text is
 *    shadowed by a same-named scoped section returning ''. Empty sections are
 *    dropped at render.
 *
 * Both registrations must go through the AGENT's context: a restriction made on
 * the plugin's own context is rejected by the tools service, and a section made
 * there would be global.
 *
 * Everything the plugin decides about membership lives in `model.js`; this file
 * only moves data between Cordis, the config file, and HTTP.
 *
 * @module dsh-context-domains
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'

import {
  activePreset,
  bucketize,
  isValidId,
  membersOf,
  normalizePreset,
  unassignedTools,
  validatePreset,
} from './model.js'
import {
  createStore,
  configFile,
  presetFromRowConfig,
  sessionFile,
} from './store.js'

export const name = 'context-domains'

/** `commands` and `webServer` are picked up optionally, so they are not listed. */
export const inject = ['tools', 'agents', 'systemPrompt']

/** HTTP prefix the Client half talks to. */
const API = '/context-domains/api'

/** Session-toggle file shape version (shared with 0.1.0). */
const SESSION_VERSION = 1

/** How many conversations to remember (least-recently-changed evicted first). */
const MAX_SESSIONS = 500

/** Order used for a shadowing section when the Host cannot report one. */
const SECTION_FALLBACK_ORDER = 9000

// ---------------------------------------------------------------------------
// session toggle file
// ---------------------------------------------------------------------------

/**
 * Read remembered per-conversation positions.
 * @param file - absolute path of the legacy session file.
 * @returns session id -> Map<domainId, boolean>.
 */
function loadSessions(file) {
  const sessions = new Map()
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return sessions
  }
  if (parsed?.version !== SESSION_VERSION || typeof parsed.sessions !== 'object' || parsed.sessions === null) {
    return sessions
  }
  for (const [session, entry] of Object.entries(parsed.sessions)) {
    const domains = new Map()
    if (typeof entry?.domains === 'object' && entry.domains !== null) {
      for (const [id, value] of Object.entries(entry.domains)) {
        if (typeof value === 'boolean') domains.set(id, value)
      }
    }
    sessions.set(session, { domains, updatedAt: typeof entry?.updatedAt === 'string' ? entry.updatedAt : '' })
  }
  return sessions
}

/**
 * Persist the positions. Never throws: a pill click must not surface a disk error.
 * @param file - absolute path.
 * @param sessions - the map to write.
 * @param logger - Cordis logger, may be undefined.
 */
function saveSessions(file, sessions, logger) {
  if (sessions.size > MAX_SESSIONS) {
    const oldest = [...sessions.entries()].sort((a, b) => String(a[1].updatedAt).localeCompare(String(b[1].updatedAt)))
    for (const [id] of oldest.slice(0, sessions.size - MAX_SESSIONS)) sessions.delete(id)
  }
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    const shaped = Object.fromEntries(
      [...sessions.entries()].map(([session, entry]) => [
        session,
        { domains: Object.fromEntries(entry.domains), updatedAt: entry.updatedAt },
      ]),
    )
    writeFileSync(file, `${JSON.stringify({ version: SESSION_VERSION, sessions: shaped }, null, 2)}\n`, 'utf8')
  } catch (error) {
    logger?.warn?.(`[context-domains] could not save ${file}: ${String(error)}`)
  }
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

/** @returns `{ ok: true, value }` envelope. */
const ok = value => ({ ok: true, value })

/** @returns `{ ok: false, error }` envelope. */
const failure = (code, message) => ({ ok: false, error: { code, message } })

/**
 * Read a JSON request body with a size ceiling.
 * @param request - node:http request.
 * @returns the parsed object (empty object for an empty body).
 */
async function readJson(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 1_000_000) throw Object.assign(new Error('body too large'), { status: 413 })
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    throw Object.assign(new Error('body is not valid JSON'), { status: 400 })
  }
}

/**
 * Write one envelope.
 * @param response - node:http response.
 * @param status - HTTP status.
 * @param payload - already-enveloped body.
 */
function send(response, status, payload) {
  if (response.headersSent) return
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  response.end(JSON.stringify(payload))
}

// ---------------------------------------------------------------------------
// plugin
// ---------------------------------------------------------------------------

/**
 * @param ctx - the Cordis context owning this plugin.
 * @param config - the row config (legacy `domains` list is used to seed v2).
 */
export async function apply(ctx, config) {

  // --- configuration -------------------------------------------------------

  const store = createStore({ file: configFile(), logger: ctx.logger })
  const existed = await store.load()
  if (!existed) {
    const seed = presetFromRowConfig(config)
    if (seed !== undefined) {
      await store.mutate(doc => {
        doc.presets = [seed]
        doc.activePresetId = seed.id
      }, 'seed')
      ctx.logger?.info?.(`[context-domains] seeded preset "${seed.id}" from the row config (${seed.domains.length} domains)`)
    } else {
      // An empty registry is a valid starting point: the settings page creates the first domain.
      await store.mutate(doc => {
        doc.presets = [{ id: 'default', name: { en: 'Default', zh: '默认' }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), origin: 'manual', domains: [] }]
        doc.activePresetId = 'default'
      }, 'seed')
    }
  }

  const sessionsPath = sessionFile()
  const sessions = loadSessions(sessionsPath)

  // --- runtime state -------------------------------------------------------

  /** agent id -> session id. */
  const sessionOf = new Map()
  /** agent id -> owning agent id, or undefined for a root. */
  const parentOf = new Map()
  /** agent id -> domain id -> desired visibility. */
  const desired = new Map()
  /** agent id -> domain id -> { disposers, signature }. */
  const covered = new Map()
  /**
   * agent id -> the domain set a SUBAGENT was created with.
   *
   * A child does not inherit the parent's pill positions: those describe the
   * parent's own conversation, and a subagent handed a narrower tool set than
   * its task needs fails in a way nothing on screen explains. `undefined` means
   * "the preset defaults". Kept apart from `desired` so a preset switch can
   * re-derive a child without forgetting what the parent asked for.
   */
  const childRule = new Map()
  /**
   * parent agent id -> a rule waiting for that parent's next subagent.
   *
   * Declared through the `subagent_domains` tool and consumed by `adopt`.
   * One-shot by default: a rule left behind by an earlier spawn silently
   * narrowing a later one would be invisible from the call that caused it.
   */
  const pendingRule = new Map()
  /** Re-entrancy latch: our own registrations emit `tools/change`. */
  let reconciling = false
  let changeTimer = null
  let changeFresh = false
  let enumerationWarned = false

  // --- registry reads ------------------------------------------------------

  /**
   * Every tool name the registry offers before any restriction.
   *
   * DSH 0.2.3-alpha.4 removed `tools.view(scope).restrictableNames`; the current
   * enumeration is `tools.names(scope).restrictable`. `scope` is an opaque scope
   * key rather than the Agent, so the unscoped read is used: it answers from the
   * global layer, which is where plugins and MCP servers register.
   * @returns the offered names, or undefined when the Host offers no enumeration.
   */
  function offeredNames() {
    const tools = ctx.tools
    try {
      if (typeof tools.names === 'function') {
        const current = tools.names(undefined)?.restrictable
        if (current !== undefined) return current
      }
    } catch {
      /* fall through to the legacy read */
    }
    try {
      const legacy = tools.view?.(undefined)?.restrictableNames
      if (legacy !== undefined) return legacy
    } catch {
      /* no enumeration on this Host */
    }
    return undefined
  }

  /**
   * @returns every offered tool name as an array (empty when unavailable).
   */
  function allToolNames() {
    const names = offeredNames()
    if (names === undefined) {
      if (!enumerationWarned) {
        enumerationWarned = true
        ctx.logger?.warn?.(
          '[context-domains] this Host exposes no tool-name enumeration '
            + '(`tools.names` / `tools.view`); domains cannot build deny lists, so the '
            + 'pills will render but hide nothing',
        )
      }
      return []
    }
    return [...names]
  }

  /**
   * Tool names plus their descriptions, for the settings page and the AI prompt.
   * @returns `[{ name, description }]`, sorted by name.
   */
  function toolCatalogue() {
    let definitions = []
    try {
      definitions = ctx.tools.getAll(undefined) ?? []
    } catch {
      definitions = []
    }
    const described = new Map()
    for (const definition of definitions) {
      if (typeof definition?.name !== 'string') continue
      described.set(definition.name, typeof definition.description === 'string' ? definition.description : '')
    }
    // Fall back to the name list so a Host without getAll still offers something.
    for (const toolName of allToolNames()) if (!described.has(toolName)) described.set(toolName, '')
    return [...described.entries()]
      .map(([toolName, description]) => ({ name: toolName, description }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  /** @returns the active preset, or undefined. */
  function currentPreset() {
    return activePreset(store.document())
  }

  /**
   * @param agentId - the agent to resolve.
   * @returns the conversation that owns it.
   */
  function sessionIdOf(agentId) {
    return sessionOf.get(agentId) ?? agentId
  }

  /**
   * Visibility of every domain for a conversation, defaults applied.
   * @param sessionId - the conversation id.
   * @returns domain id -> visible.
   */
  function positionFor(sessionId) {
    const preset = currentPreset()
    const recorded = sessions.get(sessionId)
    const map = new Map()
    for (const domain of preset?.domains ?? []) {
      const stored = recorded?.domains.get(domain.id)
      map.set(domain.id, typeof stored === 'boolean' ? stored : domain.defaultOn)
    }
    return map
  }

  // --- coverage ------------------------------------------------------------

  /**
   * A shadowing section's order. Sections match by NAME; the order only keeps
   * sorting stable. `getSectionOrder()` returns undefined for names it does not
   * own, and `section()` throws on a non-finite order.
   * @param agent - the agent context to ask.
   * @param section - section name.
   * @returns a finite order number.
   */
  function sectionOrder(agent, section) {
    const candidates = []
    if (section.startsWith('mcp:')) candidates.push('MCP_SERVERS')
    if (section.startsWith('computer-use:')) candidates.push('TOOL_COMPUTER_USE')
    candidates.push(section, 'MCP_SERVERS')
    for (const candidate of candidates) {
      try {
        const value = agent.ctx.systemPrompt.getSectionOrder(candidate)
        if (Number.isFinite(value)) return value
      } catch {
        /* unknown name: try the next candidate */
      }
    }
    return SECTION_FALLBACK_ORDER
  }

  /**
   * What a domain's coverage depends on: the tools it denies AND the prompt
   * sections it shadows.
   *
   * Comparing tool names alone made a sections-only edit invisible — the gate
   * below saw "already covered" and never replaced the shadowing registrations,
   * so an added section was never shadowed and a removed one kept winning.
   * @param domain - normalized domain.
   * @param names - every offered tool name.
   * @returns a comparable signature.
   */
  function signatureOf(domain, names) {
    const tools = membersOf(domain, names).slice().sort().join('\n')
    const sections = (domain.sections ?? []).slice().sort().join('\n')
    return `${tools}\u0000${sections}`
  }

  /**
   * Install the "hidden" state for one domain on one agent.
   * @param agent - the live agent.
   * @param domain - normalized domain.
   * @param names - every offered tool name.
   * @returns whether the domain is covered after the call.
   */
  function coverDomain(agent, domain, names) {
    const members = membersOf(domain, names)
    const signature = signatureOf(domain, names)
    const held = covered.get(agent.id)?.get(domain.id)
    // Already installed with the same effect.
    if (held !== undefined && held.signature === signature) return true
    // Installed, but a member or a section changed: lift the old registrations
    // first, or the stale section keeps shadowing under the same name.
    if (held !== undefined) uncoverDomain(agent.id, domain.id)

    let perAgent = covered.get(agent.id)
    if (perAgent === undefined) {
      perAgent = new Map()
      covered.set(agent.id, perAgent)
    }
    const disposers = []
    try {
      if (members.length > 0) disposers.push(agent.ctx.tools.restrict({ deny: members }))
      for (const section of domain.sections ?? []) {
        disposers.push(
          agent.ctx.systemPrompt.section({
            name: section,
            order: sectionOrder(agent, section),
            interpolate: false,
            text: () => '',
          }),
        )
      }
    } catch (error) {
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch {
          /* its fiber is already gone */
        }
      }
      perAgent.delete(domain.id)
      if (perAgent.size === 0) covered.delete(agent.id)
      ctx.logger?.warn?.(`[context-domains] could not hide "${domain.id}" for ${agent.id}: ${String(error)}`)
      return false
    }

    perAgent.set(domain.id, { disposers, signature })
    return true
  }

  /**
   * Lift the "hidden" state for one domain on one agent.
   * @param agentId - agent id.
   * @param domainId - domain id.
   */
  function uncoverDomain(agentId, domainId) {
    const perAgent = covered.get(agentId)
    const held = perAgent?.get(domainId)
    if (held === undefined) return
    perAgent.delete(domainId)
    if (perAgent.size === 0) covered.delete(agentId)
    for (const dispose of held.disposers.reverse()) {
      try {
        dispose()
      } catch (error) {
        ctx.logger?.warn?.(`[context-domains] teardown for ${agentId}/${domainId} failed: ${String(error)}`)
      }
    }
  }

  /** @param agentId - agent id. */
  function uncoverAll(agentId) {
    const perAgent = covered.get(agentId)
    if (perAgent === undefined) return
    for (const domainId of [...perAgent.keys()]) uncoverDomain(agentId, domainId)
  }

  /**
   * Put one live agent in line with its desired map.
   * @param agent - the live agent.
   * @param names - every offered tool name.
   */
  function applyTo(agent, names) {
    const want = desired.get(agent.id) ?? positionFor(sessionIdOf(agent.id))
    const preset = currentPreset()
    for (const domain of preset?.domains ?? []) {
      if (want.get(domain.id) === false) coverDomain(agent, domain, names)
      else uncoverDomain(agent.id, domain.id)
    }
  }

  /**
   * Whether any installed deny list no longer describes the registry.
   * @param agents - live agents.
   * @param names - every offered tool name.
   * @returns true when coverage has to be reinstalled.
   */
  function coverageStale(agents, names) {
    const live = new Set(agents.map(agent => agent.id))
    const preset = currentPreset()
    const byId = new Map((preset?.domains ?? []).map(domain => [domain.id, domain]))
    for (const [agentId, per] of covered) {
      if (!live.has(agentId)) return true
      for (const [domainId, held] of per) {
        const domain = byId.get(domainId)
        if (domain === undefined) return true
        const signature = signatureOf(domain, names)
        if (signature !== held.signature) return true
      }
    }
    return false
  }

  /**
   * Re-derive every live agent's coverage.
   *
   * The latch wraps every registration and disposal below: our own registrations
   * emit `tools/change`, and a listener that acted before entering here would
   * re-enter with the latch open, turning one event into a register/dispose storm.
   * @param fresh - reinstall even when already covered (the tool set moved).
   */
  function reconcile(fresh = false) {
    if (reconciling) return
    reconciling = true
    try {
      let agents
      try {
        agents = ctx.agents.list()
      } catch (error) {
        ctx.logger?.warn?.(`[context-domains] could not list agents: ${String(error)}`)
        return
      }
      const names = allToolNames()

      const live = new Set(agents.map(agent => agent.id))
      for (const id of [...covered.keys()]) if (!live.has(id)) covered.delete(id)
      for (const id of [...desired.keys()]) if (!live.has(id)) desired.delete(id)

      if (fresh && coverageStale(agents, names)) for (const agent of agents) uncoverAll(agent.id)

      for (const agent of agents) {
        if (!sessionOf.has(agent.id)) adopt(agent, ownerOf(agent))
        // `desired` is a cache of the ACTIVE preset's domain ids. Switching the
        // preset leaves stale ids behind, so a fresh pass rebuilds it from the
        // conversation's own positions; otherwise a new preset's defaultOn never
        // takes effect and a deleted domain keeps its last state forever.
        if (fresh) desired.set(agent.id, rebase(agent.id))
        applyTo(agent, names)
      }
    } finally {
      reconciling = false
    }
  }

  // --- conversation bookkeeping -------------------------------------------

  /**
   * Find the agent that owns a newly created one.
   * @param agent - the agent just created.
   * @returns the owning agent, or undefined for a root conversation.
   */
  function ownerOf(agent) {
    let candidates = []
    try {
      candidates = ctx.agents.list()
    } catch {
      candidates = []
    }
    try {
      const initiator = ctx.agents.currentInitiator?.()
      if (initiator !== undefined && initiator.id !== agent.id && sessionOf.has(initiator.id)) {
        return candidates.find(candidate => candidate.id === initiator.id) ?? initiator
      }
    } catch {
      /* no initiator boundary here */
    }
    return undefined
  }

  /**
   * Turn a declared domain set into a visibility map for the active preset.
   * @param visible - domain ids the child may use.
   * @returns domain id -> visible.
   */
  function mapRule(visible) {
    const map = new Map()
    for (const domain of currentPreset()?.domains ?? []) map.set(domain.id, visible.has(domain.id))
    return map
  }

  /**
   * Take (and consume) the rule declared for a parent's next subagent.
   * @param parentId - the agent creating the child.
   * @returns the rule, still needed by a `once` miss, or undefined.
   */
  function takePendingRule(parentId) {
    const held = pendingRule.get(parentId)
    if (held === undefined) return undefined
    if (held.once) pendingRule.delete(parentId)
    return held
  }

  /**
   * Recompute one agent's positions from scratch.
   *
   * A root follows its conversation's record; a child follows the set its parent
   * declared, which survives a preset switch because the ids are re-matched
   * against the new preset rather than carried over verbatim.
   * @param agentId - the agent to rebase.
   * @returns domain id -> visible.
   */
  function rebase(agentId) {
    const rule = childRule.get(agentId)
    return rule === undefined ? positionFor(agentId) : mapRule(rule)
  }

  /**
   * Remember a subagent's declared set as that conversation's own record.
   *
   * Without this the set lived only in `desired`, which `agent/disposed` drops,
   * so opening a finished subagent's tab fell back to the preset defaults and
   * its pills contradicted the tools it had actually been given. A record also
   * survives a restart, exactly like an ordinary conversation's positions.
   * @param sessionId - the child's session id (its agent id).
   * @param visible - domain ids the child may use.
   */
  function rememberChildRule(sessionId, visible) {
    const record = sessions.get(sessionId) ?? { domains: new Map(), updatedAt: '' }
    for (const domain of currentPreset()?.domains ?? []) record.domains.set(domain.id, visible.has(domain.id))
    record.updatedAt = new Date().toISOString()
    sessions.set(sessionId, record)
    saveSessions(sessionsPath, sessions, ctx.logger)
  }

  /**
   * Record a live agent's place in the conversation graph and its positions.
   * @param agent - the live agent.
   * @param owner - its owning agent, or undefined for a root.
   */
  function adopt(agent, owner) {
    parentOf.set(agent.id, owner === undefined ? undefined : owner.id)
    // A child is its own scope: its positions never come from the parent, only
    // from the set the parent declared for it.
    sessionOf.set(agent.id, agent.id)
    if (owner === undefined) {
      childRule.delete(agent.id)
      desired.set(agent.id, positionFor(agent.id))
      return
    }
    const rule = takePendingRule(owner.id)
    if (rule === undefined) {
      childRule.delete(agent.id)
      desired.set(agent.id, positionFor(agent.id))
      return
    }
    // Copy, never the pending rule's own Set: with scope:"all" that Set stays
    // alive in `pendingRule`, so a pill click in one child's tab would mutate
    // the parent's standing rule and leak into every later child.
    childRule.set(agent.id, new Set(rule.visible))
    desired.set(agent.id, mapRule(rule.visible))
    rememberChildRule(agent.id, rule.visible)
  }

  /** @param agentId - agent id. */
  function forget(agentId) {
    covered.delete(agentId)
    desired.delete(agentId)
    sessionOf.delete(agentId)
    parentOf.delete(agentId)
    childRule.delete(agentId)
    pendingRule.delete(agentId)
  }

  // --- mutations -----------------------------------------------------------

  /**
   * Move one domain for one conversation and apply it to that conversation's agents.
   * @param sessionId - the conversation id.
   * @param domainId - the domain id.
   * @param enabled - desired visibility; undefined flips it.
   * @returns the status after the call.
   */
  function setDomain(sessionId, domainId, enabled) {
    const preset = currentPreset()
    const domain = preset?.domains.find(entry => entry.id === domainId)
    if (domain === undefined) throw Object.assign(new Error(`unknown domain "${domainId}"`), { status: 400, code: 'unknown-domain' })

    const current = positionFor(sessionId).get(domainId) === true
    const next = typeof enabled === 'boolean' ? enabled : !current
    const record = sessions.get(sessionId) ?? { domains: new Map(), updatedAt: '' }
    record.domains.set(domainId, next)
    record.updatedAt = new Date().toISOString()
    sessions.set(sessionId, record)
    saveSessions(sessionsPath, sessions, ctx.logger)

    for (const agent of ctx.agents.list()) {
      if (sessionIdOf(agent.id) !== sessionId) continue
      desired.get(agent.id)?.set(domainId, next)
      // A child's set is normally owned by the rule its parent declared, but the
      // pills in that child's own tab are clickable. Without this the next
      // `reconcile(true)` rebuilds from `childRule` and silently discards the
      // click — the value would revert minutes later with no explanation.
      const rule = childRule.get(agent.id)
      if (rule !== undefined) {
        if (next) rule.add(domainId)
        else rule.delete(domainId)
        rememberChildRule(agent.id, rule)
      }
    }
    reconcile()
    return statusFor(sessionId)
  }

  /**
   * The positions a conversation actually has right now.
   *
   * A subagent keeps no stored record: its set comes from the rule its parent
   * declared. Reading only `positionFor` therefore reported the preset defaults
   * and made that conversation's pills contradict the tools its agent really
   * holds — a domain could read "off" while its tools were present and not
   * denied. The live map wins whenever an agent is attached.
   * @param sessionId - the conversation id.
   * @returns domain id -> visible.
   */
  function livePosition(sessionId) {
    let agents = []
    try {
      agents = ctx.agents.list()
    } catch {
      agents = []
    }
    for (const agent of agents) {
      if (sessionIdOf(agent.id) !== sessionId) continue
      const current = desired.get(agent.id)
      if (current !== undefined) return current
    }
    return positionFor(sessionId)
  }

  /**
   * Describe one conversation's pills.
   * @param sessionId - the conversation id.
   * @returns the JSON-safe status object.
   */
  function statusFor(sessionId) {
    let agents = []
    try {
      agents = ctx.agents.list()
    } catch {
      agents = []
    }
    const preset = currentPreset()
    const names = allToolNames()
    const position = livePosition(sessionId)
    const mine = agents.filter(agent => sessionIdOf(agent.id) === sessionId)
    return {
      session: sessionId,
      activePresetId: store.document().activePresetId,
      path: store.file,
      agents: mine.length,
      domains: (preset?.domains ?? []).map(domain => ({
        id: domain.id,
        name: domain.name,
        description: domain.description,
        icon: domain.icon ?? null,
        defaultOn: domain.defaultOn,
        on: position.get(domain.id) === true,
        count: membersOf(domain, names).length,
        hidden: mine.some(agent => covered.get(agent.id)?.has(domain.id) ?? false),
      })),
    }
  }

  /** @returns every preset as a summary. */
  function presetSummaries() {
    const doc = store.document()
    const names = allToolNames()
    return {
      activePresetId: doc.activePresetId,
      presets: doc.presets.map(preset => ({
        id: preset.id,
        name: preset.name,
        origin: preset.origin,
        createdAt: preset.createdAt,
        updatedAt: preset.updatedAt,
        domainCount: preset.domains.length,
        toolCount: preset.domains.reduce((sum, domain) => sum + membersOf(domain, names).length, 0),
        domains: preset.domains.map(domain => ({ id: domain.id, name: domain.name, count: membersOf(domain, names).length })),
      })),
    }
  }

  /**
   * Everything the settings page needs about one preset's tools.
   * @param presetId - which preset (defaults to the active one).
   * @returns tools, buckets, unassigned names, per-domain counts.
   */
  function catalogFor(presetId) {
    const doc = store.document()
    const preset = doc.presets.find(entry => entry.id === presetId) ?? currentPreset()
    const names = allToolNames()
    const tools = toolCatalogue()
    return {
      tools,
      buckets: bucketize(names),
      unassigned: preset === undefined ? names.slice().sort() : unassignedTools(preset, names),
      domains: (preset?.domains ?? []).map(domain => ({ id: domain.id, count: membersOf(domain, names).length })),
    }
  }

  /**
   * Validate a candidate preset against the live registry.
   * @param raw - a preset definition.
   * @returns `{ errors, warnings }`.
   */
  function checkPreset(raw) {
    const preset = normalizePreset(raw, 0)
    if (preset === undefined) {
      return { errors: [{ code: 'empty', message: '预设里没有任何可用域(每个域至少要有一条规则或一个手工工具)' }], warnings: [] }
    }
    return validatePreset(preset, allToolNames())
  }

  /**
   * Save a preset definition, refusing conflicts.
   * @param raw - the preset to write.
   * @param mode - `create` appends, `replace` overwrites by id.
   * @returns the saved preset.
   */
  async function savePreset(raw, mode) {
    const checked = checkPreset(raw)
    if (checked.errors.length > 0) {
      throw Object.assign(new Error(checked.errors[0].message), { status: 400, code: 'conflict', details: checked.errors })
    }
    const preset = normalizePreset(raw, 0)
    const stamp = new Date().toISOString()
    await store.mutate(doc => {
      const at = doc.presets.findIndex(entry => entry.id === preset.id)
      preset.updatedAt = stamp
      if (mode === 'create' || at < 0) {
        if (at >= 0) throw Object.assign(new Error(`preset "${preset.id}" already exists`), { status: 400 })
        preset.createdAt = preset.createdAt === '' ? stamp : preset.createdAt
        doc.presets.push(preset)
      } else {
        preset.createdAt = doc.presets[at].createdAt
        doc.presets[at] = preset
      }
    }, 'preset')
    return preset
  }

  // --- wiring --------------------------------------------------------------

  // Teardown: these disposers live on the agents' fibers, so disposing this
  // plugin does NOT take them with it; without this effect a row restart would
  // leave every live agent permanently stripped.
  ctx.effect(() => () => {
    for (const agentId of [...covered.keys()]) uncoverAll(agentId)
  }, 'context-domains: lift coverage on unload')

  ctx.effect(
    () =>
      ctx.on('agent/created', ({ agent }) => {
        // `restrict` below emits `tools/change` synchronously. Without the latch
        // this self-trigger looks like an outside change and schedules a fresh
        // reconcile for every agent — which rebuilds children from their rules
        // and silently discards a pill the user just clicked in a child's tab.
        // Never let a coverage failure escape into the registry either: this runs
        // inside the agent's creation path, so a throw would fail the conversation.
        const outer = reconciling
        reconciling = true
        try {
          adopt(agent, ownerOf(agent))
          applyTo(agent, allToolNames())
        } catch (error) {
          ctx.logger?.warn?.(`[context-domains] could not position ${agent?.id ?? 'a new agent'}: ${String(error)}`)
        } finally {
          reconciling = outer
        }
      }),
    'context-domains: position new agents',
  )

  ctx.effect(() => ctx.on('agent/disposed', ({ agent }) => forget(agent.id)), 'context-domains: forget disposed agents')

  // A reconnect re-registers the tool set, so a deny list derived earlier can
  // miss names added later. Only conversations with a hidden domain need
  // re-deriving; the whole pass runs inside the latch (see reconcile()).
  ctx.effect(() => {
    const off = ctx.on('tools/change', () => {
      if (reconciling) return
      const wanted = [...desired.values()]
      if (!wanted.some(map => [...map.values()].some(value => value === false))) return
      changeFresh = true
      if (changeTimer !== null) return
      changeTimer = setTimeout(() => {
        changeTimer = null
        const fresh = changeFresh
        changeFresh = false
        reconcile(fresh)
      }, 120)
      if (typeof changeTimer?.unref === 'function') changeTimer.unref()
    })
    return () => {
      off()
      if (changeTimer !== null) {
        clearTimeout(changeTimer)
        changeTimer = null
      }
    }
  }, 'context-domains: follow tool registry changes')

  // A preset or domain edit changes which tools a domain owns, and switching the
  // preset changes every domain at once, so re-derive everything.
  store.onChange((_doc, reason) => {
    if (reason === 'seed') return
    reconcile(true)
  })

  // The main agent's way to say what a subagent gets. Without a call the child
  // takes the preset defaults; nothing is inherited from the parent.
  //
  // Spelled out as a plain object instead of `defineTool`: the
  // `@deepseek-ai/dsh-tools` a profile resolves for this package is an older
  // build than the running Host, so importing it would hand the Host a
  // definition compiled by the wrong version. `assertToolDefinition` only needs
  // a name, a description, a JSON-schema `parameters`, `output.schema` and
  // `output.render`, so the definition is written against that contract.
  ctx.effect(
    () =>
      ctx.tools.register({
        name: 'subagent_domains',
        description:
          'Choose which tool domains a subagent starts with. Subagents do not inherit the current '
          + 'conversation pill positions: without this call a subagent takes the preset defaults. '
          + 'Call with no arguments to list the domain ids and any rule already pending. '
          + 'A rule is consumed by the next subagent this agent creates unless scope is "all".',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            visible: {
              type: 'array',
              items: { type: 'string' },
              description: 'Domain ids the subagent may use. Every other domain is hidden from it.',
            },
            scope: {
              type: 'string',
              enum: ['once', 'all'],
              description: 'once (default): only the next subagent. all: every subagent until cleared.',
            },
            clear: {
              type: 'boolean',
              description: 'Drop the pending rule so later subagents take the preset defaults again.',
            },
          },
        },
        output: {
          schema: { type: 'string' },
          // `render` supplies the model-facing content blocks, not the value:
          // the Host pipes its result straight into the tool message and calls
          // `.some` on it, so it has to be an array. Returning the raw string
          // (or undefined) fails the whole call after `execute` already ran.
          render: (_args, value) => [{ type: 'text', text: String(value) }],
        },
        async execute(args, exec) {
          const caller = exec.agent
          if (caller === undefined) throw new Error('subagent_domains requires an owning agent')
          const domains = currentPreset()?.domains ?? []
          const list = () => domains.map(domain => `${domain.id}${domain.defaultOn ? '*' : ''}`).join(', ')
          const pendingText = () => {
            const held = pendingRule.get(caller.id)
            if (held === undefined) return 'none'
            return `${held.once ? 'once' : 'all'} -> ${[...held.visible].join(', ') || '(nothing visible)'}`
          }
          if (args?.clear === true) {
            pendingRule.delete(caller.id)
            return `cleared. domains (* = on by default): ${list()}`
          }
          const requested = Array.isArray(args?.visible)
            ? args.visible.filter(item => typeof item === 'string' && item !== '')
            : undefined
          if (requested === undefined) {
            return `domains (* = on by default): ${list()}\npending rule for this agent: ${pendingText()}`
          }
          const known = new Set(domains.map(domain => domain.id))
          const unknown = requested.filter(id => !known.has(id))
          if (unknown.length > 0) {
            throw new Error(`unknown domain(s): ${unknown.join(', ')}; available: ${[...known].join(', ')}`)
          }
          const once = args?.scope !== 'all'
          pendingRule.set(caller.id, { visible: new Set(requested), once })
          return `the next ${once ? 'subagent' : 'subagents'} will see ${requested.join(', ') || '(no domain)'}; `
            + `everything else is hidden. pending rule: ${pendingText()}`
        },
      }),
    'context-domains: subagent_domains tool',
  )

  // The keyboard path to the same switches.
  ctx.inject(['commands'], commandCtx => {
    commandCtx.effect(
      () =>
        commandCtx.commands.register({
          name: 'domains',
          description: 'Hide or show a tool domain for THIS conversation: /domains, /domains off office, /domains toggle cua',
          handler: async invocation => {
            const sessionId = sessionIdOf(invocation.agent.id)
            const words = String(invocation.rawInput ?? '').trim().split(/\s+/).filter(Boolean)
            const state = statusFor(sessionId)
            const render = () => state.domains.map(domain => `${domain.on ? 'ON ' : 'OFF'} ${domain.id} (${domain.count})`).join(' · ')
            if (words.length === 0 || words[0].toLowerCase() === 'status') {
              return { kind: 'success', text: render() }
            }
            const action = words[0].toLowerCase()
            const target = words[1]?.toLowerCase()
            if (action !== 'on' && action !== 'off' && action !== 'toggle') {
              return { kind: 'error', text: `unknown action "${action}" — use on, off, toggle, or status` }
            }
            if (target === undefined) return { kind: 'error', text: 'name a domain: /domains off office' }
            const next = action === 'on' ? true : action === 'off' ? false : !state.domains.find(domain => domain.id === target)?.on
            try {
              const after = setDomain(sessionId, target, next)
              const domain = after.domains.find(entry => entry.id === target)
              return { kind: 'success', text: `${target}: ${domain?.on ? 'ON' : 'OFF'} (${domain?.count ?? 0} tools)` }
            } catch (error) {
              return { kind: 'error', text: error?.message ?? String(error) }
            }
          },
        }),
      'context-domains: /domains command',
    )
  })

  // --- HTTP ----------------------------------------------------------------

  /**
   * The route table's manifest. Declared separately so a handler that goes
   * missing is a startup error rather than a 404 nobody notices.
   */
  const ROUTE_MANIFEST = [
    '/health',
    '/state',
    '/session',
    '/presets',
    '/catalog',
    '/domains',
    '/validate',
    '/export',
    '/import',
    '/ai/preset',
    '/ai/classify',
  ]

  /**
   * One route table. `handler` receives `{ url, body }` and returns an envelope.
   * @returns handlers keyed by `"METHOD /path"`.
   */
  function routes() {
    return {
      'GET /health': () => ok({
        plugin: 'context-domains',
        version: 2,
        configPath: store.file,
        sessionPath: sessionsPath,
        presets: store.document().presets.length,
        activePresetId: store.document().activePresetId,
        agents: covered.size,
        tools: allToolNames().length,
      }),

      'GET /state': ({ url }) => {
        const sessionId = url.searchParams.get('session') ?? ''
        if (sessionId === '') return failure('missing-session', '"session" is required')
        return ok(statusFor(sessionId))
      },

      'POST /session': ({ body }) => {
        if (typeof body.session !== 'string' || body.session === '') return failure('bad-request', '"session" is required')
        if (typeof body.domain !== 'string' || body.domain === '') return failure('bad-request', '"domain" is required')
        if (body.enabled !== undefined && typeof body.enabled !== 'boolean') return failure('bad-request', '"enabled" must be a boolean')
        return ok(setDomain(body.session, body.domain, body.enabled))
      },

      'GET /presets': () => ok(presetSummaries()),

      'POST /presets': ({ body }) => applyPresetOp(body),

      'GET /catalog': ({ url }) => ok(catalogFor(url.searchParams.get('preset') ?? undefined)),

      'POST /domains': ({ body }) => applyDomainOp(body),

      'POST /validate': ({ body }) => {
        if (body === null || typeof body !== 'object' || body.preset === undefined) {
          return failure('bad-request', '"preset" is required')
        }
        return ok(checkPreset(body.preset))
      },

      'GET /export': () => ok(store.document()),

      'POST /import': ({ body }) => importDocument(body),

      'POST /ai/preset': ({ body, signal }) => aiPreset(body, signal),
      'POST /ai/classify': ({ body, signal }) => aiClassify(body, signal),
    }
  }

  // Fail loud at startup: a manifest entry without a handler is a contract break.
  {
    const table = routes()
    const declared = new Set(ROUTE_MANIFEST.map(route => route))
    for (const key of Object.keys(table)) {
      const route = key.slice(key.indexOf(' ') + 1)
      if (!declared.has(route)) {
        ctx.logger?.warn?.(`[context-domains] route ${key} is not in ROUTE_MANIFEST`)
      }
    }
    for (const route of declared) {
      const hasGet = `GET ${route}` in table
      const hasPost = `POST ${route}` in table
      if (!hasGet && !hasPost) {
        throw new Error(`[context-domains] ROUTE_MANIFEST lists ${route} but no handler provides it`)
      }
    }
  }

  /**
   * Synchronous preset operations. Async ones are handled by `applyPresetOp`.
   * @param body - request body.
   * @returns an envelope.
   */
  function applyPresetOp(body) {
    const op = body?.op
    if (typeof op !== 'string') return failure('bad-request', '"op" is required')

    if (op === 'activate') {
      const target = store.document().presets.find(preset => preset.id === body.id)
      if (target === undefined) return failure('not-found', `preset "${body.id}" not found`)
      // Fire and forget: the mutation is serialized by the store, and the status
      // the caller wants is the one after it lands.
      return pending(store.mutate(doc => { doc.activePresetId = target.id }, 'activate').then(() => ok(presetSummaries())))
    }

    if (op === 'create' || op === 'update' || op === 'import-preset') {
      // `create` must refuse an id that already exists; `update` must replace it.
      // Both used to run as `create`, so an update of a known preset threw
      // "already exists" and no whole-preset write could ever land.
      const mode = op === 'create' ? 'create' : 'replace'
      return pending(savePreset(body.preset ?? body, mode).then(() => ok(presetSummaries())))
    }

    if (op === 'delete') {
      const id = body.id
      return pending(store.mutate(doc => {
        doc.presets = doc.presets.filter(preset => preset.id !== id)
        if (doc.activePresetId === id) doc.activePresetId = doc.presets[0]?.id ?? ''
      }, 'preset').then(() => ok(presetSummaries())))
    }

    if (op === 'duplicate') {
      const source = store.document().presets.find(preset => preset.id === body.id)
      if (source === undefined) return failure('not-found', `preset "${body.id}" not found`)
      const copy = structuredClone(source)
      copy.id = typeof body.newId === 'string' && isValidId(body.newId) ? body.newId : `${source.id}-copy`
      copy.name = body.name ?? { en: `${source.name.en} copy`, zh: `${source.name.zh} 副本` }
      copy.origin = 'manual'
      return pending(savePreset(copy, 'create').then(() => ok(presetSummaries())))
    }

    if (op === 'rename') {
      return pending(store.mutate(doc => {
        const preset = doc.presets.find(entry => entry.id === body.id)
        if (preset === undefined) throw Object.assign(new Error(`preset "${body.id}" not found`), { status: 404 })
        if (typeof body.name === 'string') preset.name = { en: body.name, zh: body.name }
        else if (body.name !== null && typeof body.name === 'object') preset.name = { en: String(body.name.en ?? preset.name.en), zh: String(body.name.zh ?? preset.name.zh) }
        preset.updatedAt = new Date().toISOString()
      }, 'preset').then(() => ok(presetSummaries())))
    }

    if (op === 'reorderDomains') {
      const target = store.document().presets.find(entry => entry.id === (body.id ?? store.document().activePresetId))
      if (target === undefined) return failure('not-found', `preset "${body.id}" not found`)
      const ids = Array.isArray(body.ids) ? body.ids : []
      const rank = new Map(ids.map((id, index) => [id, index]))
      const next = structuredClone(target)
      next.domains.sort((a, b) => (rank.get(a.id) ?? 999) - (rank.get(b.id) ?? 999))
      next.domains.forEach((domain, index) => { domain.order = index })
      return pending(savePreset(next, 'replace').then(() => ok(presetSummaries())))
    }

    return failure('bad-request', `unknown op "${op}"`)
  }

  /**
   * Domain operations inside one preset.
   * @param body - request body.
   * @returns an envelope.
   */
  function applyDomainOp(body) {
    const op = body?.op
    const presetId = typeof body.presetId === 'string' ? body.presetId : store.document().activePresetId
    if (typeof op !== 'string') return failure('bad-request', '"op" is required')
    const preset = store.document().presets.find(entry => entry.id === presetId)
    if (preset === undefined) return failure('not-found', `preset "${presetId}" not found`)

    if (op === 'create') {
      const draft = { ...(body.domain ?? {}) }
      if (!isValidId(draft.id)) {
        const base = String(draft.id ?? 'domain').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'domain'
        let candidate = base
        let n = 2
        while (preset.domains.some(domain => domain.id === candidate)) candidate = `${base}-${n++}`
        draft.id = candidate
      }
      const next = structuredClone(preset)
      next.domains.push({ ...draft, order: next.domains.length })
      return pending(savePreset(next, 'replace').then(saved => ok({ preset: saved })))
    }

    if (op === 'update') {
      const next = structuredClone(preset)
      const at = next.domains.findIndex(domain => domain.id === body.domainId)
      if (at < 0) return failure('not-found', `domain "${body.domainId}" not found`)
      next.domains[at] = { ...body.domain, id: next.domains[at].id, order: next.domains[at].order }
      return pending(savePreset(next, 'replace').then(saved => ok({ preset: saved })))
    }

    if (op === 'delete') {
      const next = structuredClone(preset)
      next.domains = next.domains.filter(domain => domain.id !== body.domainId)
      next.domains.forEach((domain, index) => { domain.order = index })
      return pending(savePreset(next, 'replace').then(saved => ok({ preset: saved })))
    }

    if (op === 'reorder') {
      const ids = Array.isArray(body.ids) ? body.ids : []
      const rank = new Map(ids.map((id, index) => [id, index]))
      const next = structuredClone(preset)
      next.domains.sort((a, b) => (rank.get(a.id) ?? 999) - (rank.get(b.id) ?? 999))
      next.domains.forEach((domain, index) => { domain.order = index })
      return pending(savePreset(next, 'replace').then(saved => ok({ preset: saved })))
    }

    return failure('bad-request', `unknown op "${op}"`)
  }

  /**
   * Replace the whole document from an export.
   * @param body - `{ document }`.
   * @returns an envelope.
   */
  function importDocument(body) {
    const incoming = body?.document ?? body
    if (incoming === null || typeof incoming !== 'object' || !Array.isArray(incoming.presets)) {
      return failure('bad-request', 'import needs a document with a "presets" array')
    }
    const doc = { version: 2, activePresetId: '', presets: [] }
    const names = allToolNames()
    for (const raw of incoming.presets) {
      const preset = normalizePreset(raw, doc.presets.length)
      if (preset === undefined) continue
      // `normalizeConfig` de-duplicates by id on the next load, so a duplicate
      // accepted here would render twice now and disappear after a restart.
      if (doc.presets.some(item => item.id === preset.id)) {
        ctx.logger?.warn?.(`[context-domains] import skipped duplicate preset "${preset.id}"`)
        continue
      }
      const checked = validatePreset(preset, names)
      if (checked.errors.length > 0) {
        return failure('conflict', `预设 "${preset.id}" 有冲突:${checked.errors[0].message}`)
      }
      doc.presets.push(preset)
    }
    if (doc.presets.length === 0) return failure('bad-request', '导入的文档里没有可用预设')
    doc.activePresetId = doc.presets.some(preset => preset.id === incoming.activePresetId)
      ? incoming.activePresetId
      : doc.presets[0].id
    return pending(store.mutate(next => {
      next.presets = doc.presets
      next.activePresetId = doc.activePresetId
    }, 'import').then(() => ok(presetSummaries())))
  }

  /**
   * Generate a whole preset from a natural-language instruction.
   *
   * The reply is a CANDIDATE: it is not saved here, because the settings page
   * shows it for review first and the user may ask for revisions.
   * @param body - `{ instruction, currentPreset? }`.
   * @returns an envelope carrying `{ preset, note }`.
   */
  async function aiPreset(body, signal) {
    const instruction = typeof body?.instruction === 'string' ? body.instruction.trim() : ''
    if (instruction === '') return failure('bad-request', '"instruction" is required')
    let ai
    try {
      ai = await import('./ai.js')
    } catch (error) {
      return failure('ai-unavailable', `AI 模块不可用:${error?.message ?? error}`)
    }
    try {
      const result = await ai.suggestPreset(ctx, {
        instruction,
        currentPreset: body.currentPreset ?? currentPreset(),
        tools: toolCatalogue(),
        signal,
      })
      const checked = checkPreset(result.preset)
      return ok({ preset: result.preset, note: result.note ?? '', errors: checked.errors, warnings: checked.warnings })
    } catch (error) {
      return failure(error?.code ?? 'ai-failed', error?.message ?? String(error))
    }
  }

  /**
   * Suggest a domain for the given tools.
   * @param body - `{ tools: string[] }`.
   * @returns an envelope carrying `{ suggestions }`.
   */
  async function aiClassify(body, signal) {
    const tools = Array.isArray(body?.tools) ? body.tools.filter(tool => typeof tool === 'string') : []
    if (tools.length === 0) return failure('bad-request', '"tools" must be a non-empty array of names')
    const preset = currentPreset()
    if (preset === undefined || preset.domains.length === 0) return failure('no-domain', '当前预设里还没有任何域')
    let ai
    try {
      ai = await import('./ai.js')
    } catch (error) {
      return failure('ai-unavailable', `AI 模块不可用:${error?.message ?? error}`)
    }
    try {
      const result = await ai.classifyTools(ctx, { tools, domains: preset.domains.map(domain => domain.id), signal })
      return ok(result)
    } catch (error) {
      return failure(error?.code ?? 'ai-failed', error?.message ?? String(error))
    }
  }

  /** Marker used to unwrap a promise into the route result. */
  const PENDING = Symbol('pending')
  /**
   * @param promise - a promise resolving to an envelope.
   * @returns a marker the dispatcher awaits.
   */
  function pending(promise) {
    return { [PENDING]: promise }
  }

  ctx.inject(['webServer'], hostCtx => {
    hostCtx.effect(
      () =>
        hostCtx.webServer.register({
          kind: 'prefix',
          // Spelled out, not API, because the contract checker greps for the
          // literal; keep it equal to API above.
          path: '/context-domains/api',
          handler: async (request, response) => {
            const url = new URL(String(request.url ?? '/'), 'http://dsh.invalid')
            const route = url.pathname.slice(API.length) || '/'
            const key = `${String(request.method ?? 'GET').toUpperCase()} ${route}`
            const handler = routes()[key]
            if (handler === undefined) return send(response, 404, failure('not-found', `no route for ${key}`))
            // Abort the work when the caller hangs up. The AI panel's stop button
            // only closes the fetch; without this the host keeps streaming and
            // keeps spending tokens for a reply nobody will read.
            const controller = new AbortController()
            const onClose = () => {
              if (response.writableEnded !== true) controller.abort()
            }
            response.on?.('close', onClose)
            try {
              const body = key.startsWith('POST ') ? await readJson(request) : {}
              const result = handler({ url, body, signal: controller.signal })
              const settled = result !== null && typeof result === 'object' && PENDING in result
                ? await result[PENDING]
                : await result
              send(response, settled.ok === true ? 200 : (settled.error?.code === 'not-found' ? 404 : 400), settled)
            } catch (error) {
              const status = Number.isInteger(error?.status) ? error.status : 500
              const code = error?.code ?? (status === 500 ? 'internal' : 'bad-request')
              ctx.logger?.warn?.(`[context-domains] ${key} failed: ${error?.message ?? error}`)
              send(response, status, failure(code, error?.message ?? String(error)))
            } finally {
              response.off?.('close', onClose)
            }
          },
        }),
      'context-domains: api routes',
    )
  })

  ctx.logger?.info?.(`[context-domains] ready · config=${store.file} · preset=${store.document().activePresetId}`)

  // Cover whatever already exists. MCP servers may not have connected yet; the
  // `tools/change` listener covers that case when they do.
  reconcile()
}
