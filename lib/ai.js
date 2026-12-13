/**
 * dsh-context-domains — AI assistance.
 *
 * Nothing else in the plugin talks to a model; both calls live here so that the
 * instructions the model is given ("reply with JSON only, ids look like this")
 * sit next to the parser that has to survive when it disobeys them. Those two
 * halves must change together — a mismatch between them is the likeliest
 * failure mode of an LLM feature like this one.
 *
 * Rules that follow from the reply being advisory, never binding:
 *  - whatever the model returns is untrusted input: parse, then validate with
 *    model.js before it can become a preset;
 *  - one unusable domain must not cost the whole answer, so it is dropped
 *    rather than thrown away with the reply;
 *  - a registry can hold ~700 tools, so the prompt carries a bucket summary
 *    (prefix, count, a few representative names) instead of 700 descriptions.
 *    model.js#claims does the real matching afterwards; the model only has to
 *    see which prefixes exist and what they mean.
 *
 * @module dsh-context-domains/ai
 */
import {
  bucketize,
  isValidId,
  membersOf,
  normalizeDomain,
  normalizePreset,
  unassignedTools,
} from './model.js'

/**
 * Output budget for a whole preset (a dozen domains with bilingual labels).
 *
 * A domain with `zh`/`en` name and description is roughly 120 tokens of JSON,
 * so a dozen is ~1.5k — but the same reply budget also pays for the model's
 * reasoning tokens, which is what actually exhausted the previous 4000. The
 * budget is an upper bound, not a reservation: it is clamped to what the model
 * itself advertises before the call, so an oversized request cannot be sent.
 */
const MAX_TOKENS_PRESET = 16000
/** Output budget for a classification batch; each item is one short line. */
const MAX_TOKENS_CLASSIFY = 4000
/** How much of the raw reply an error message quotes. */
const SNIPPET_LIMIT = 200
/** Representative tool names shown per bucket. */
const REPRESENTATIVES = 3
/** Descriptions are only quoted for single-tool buckets, and only this much. */
const DESCRIPTION_LIMIT = 80
/** More buckets than this and the prompt stops paying for itself. */
const BUCKET_LIMIT = 120
/** A bucket must be this wide before sub-prefixes are worth listing. */
const SPLIT_THRESHOLD = 12
/** Sub-prefix grouping is only shown when it is stable and useful. */
const SUBGROUP_MIN_SIZE = 3
const SUBGROUP_MAX_COUNT = 10
/** Prefixes echoed for one existing domain. */
const PREFIX_LIMIT = 8
/** Names listed for the "not covered yet" section. */
const UNASSIGNED_LIMIT = 40
/** A single classify request handles this many names; more is a UI bug. */
const CLASSIFY_LIMIT = 300

/* ------------------------------------------------------------------ *
 * Errors
 * ------------------------------------------------------------------ */

/**
 * Build a caller-facing error. The HTTP layer forwards `message` verbatim, so
 * every message here is written for the end user (Chinese, no stack noise),
 * while `code` lets the layer pick a status without string matching.
 * @param message - user-readable text.
 * @param code - stable machine code.
 * @param cause - original failure, when there is one.
 * @returns the error.
 */
function failure(message, code, cause) {
  const error = new Error(message)
  error.code = code
  if (cause !== undefined) error.cause = cause
  return error
}

/**
 * @param cause - why iteration stopped.
 * @returns an error that `name === 'AbortError'`, the shape callers check.
 */
function abortError(cause) {
  const error = failure('已取消', 'aborted', cause)
  error.name = 'AbortError'
  return error
}

/**
 * Abort before spending a token, and between chunks. The per-chunk check also
 * covers adapters that ignore `signal` — otherwise a cancelled panel would keep
 * accumulating text until the provider finished on its own.
 * @param signal - caller's signal, possibly undefined.
 */
function throwIfAborted(signal) {
  if (signal !== undefined && signal !== null && signal.aborted === true) throw abortError(signal.reason)
}

/* ------------------------------------------------------------------ *
 * Small utilities
 * ------------------------------------------------------------------ */

/** Plain object test (arrays and nulls excluded). */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Unique non-empty trimmed strings, order preserved. */
function uniqueStrings(values) {
  const seen = new Set()
  const out = []
  for (const value of values) {
    if (typeof value !== 'string') continue
    const text = value.trim()
    if (text === '' || seen.has(text)) continue
    seen.add(text)
    out.push(text)
  }
  return out
}

/** One-line, length-capped copy of a description or snippet. */
function clip(value, limit) {
  const text = String(value).replace(/\s+/g, ' ').trim()
  return text.length <= limit ? text : `${text.slice(0, limit)}…`
}

/** ASCII slug usable as a domain id. */
function slug(value) {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
}

/**
 * Pick `limit` entries spread over the whole list rather than the first ones.
 * A bucket sorted alphabetically shows only `wps_cache_*` for Office; spreading
 * exposes the word/excel/ppt families that the model needs to see.
 * @param list - items.
 * @param limit - how many to pick.
 * @returns the picked items, unique.
 */
function spread(list, limit) {
  if (list.length <= limit) return list.slice()
  if (limit <= 1) return [list[0]]
  const picked = []
  for (let index = 0; index < limit; index += 1) {
    picked.push(list[Math.floor((index * (list.length - 1)) / (limit - 1))])
  }
  return [...new Set(picked)]
}

/**
 * Read a Cordis service without assuming it is injected yet.
 * `ctx.get(name)` throws while a required service is unavailable, and the
 * service may also be reachable as a plain property in older hosts.
 * @param ctx - Cordis context.
 * @param name - service name.
 * @returns the service, or undefined.
 */
function service(ctx, name) {
  if (!isObject(ctx)) return undefined
  try {
    const viaGet = typeof ctx.get === 'function' ? ctx.get(name) : undefined
    if (viaGet !== undefined && viaGet !== null) return viaGet
  } catch {
    /* not injected yet; fall through to the property form */
  }
  const direct = ctx[name]
  return direct === undefined ? undefined : direct
}

/**
 * The provider/model pair the user selected for this profile.
 * @param ctx - Cordis context.
 * @returns `{ provider, model }`.
 */
function resolveSelection(ctx) {
  const selector = service(ctx, 'agentDefaultModel')
  if (selector === undefined) throw failure('没有可用的模型,请先在设置里选一个', 'no-model')
  let selection
  try {
    selection = typeof selector.currentSelection === 'function' ? selector.currentSelection() : undefined
  } catch (error) {
    throw failure(`读取当前模型失败:${error?.message ?? error}`, 'no-model', error)
  }
  const provider = isObject(selection) && typeof selection.provider === 'string' ? selection.provider.trim() : ''
  const model = isObject(selection) && typeof selection.model === 'string' ? selection.model.trim() : ''
  if (provider === '' || model === '') throw failure('没有可用的模型,请先在设置里选一个', 'no-model')
  return { provider, model }
}

/**
 * Best-effort text for an `LlmFailure`-shaped value, so an error message says
 * something instead of `[object Object]`.
 * @param value - failure payload.
 * @returns a short description.
 */
function failureText(value) {
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  if (isObject(value)) {
    const parts = [value.message, value.code, value.reason, value.kind]
      .filter(part => typeof part === 'string' && part !== '')
    if (parts.length > 0) return [...new Set(parts)].join(' / ')
  }
  return '未知错误'
}

/* ------------------------------------------------------------------ *
 * The one model call both features share
 * ------------------------------------------------------------------ */

/**
 * Run one non-streaming-in-name call and return the accumulated text.
 *
 * The stream is consumed rather than requested with `generate` because that is
 * the shipped one-shot surface (title providers use it), and because a cancel
 * during generation then stops the accumulation promptly.
 * @param ctx - Cordis context.
 * @param options.system - system prompt.
 * @param options.prompt - user text.
 * @param options.maxTokens - output budget.
 * @param options.signal - caller's AbortSignal.
 * @returns the reply text.
 */
async function askModel(ctx, { system, prompt, maxTokens, signal }) {
  const llm = service(ctx, 'llm')
  if (!isObject(llm) || typeof llm.stream !== 'function') {
    throw failure('没有可用的模型,请先在设置里选一个', 'no-model')
  }
  const { provider, model } = resolveSelection(ctx)
  throwIfAborted(signal)

  // Ask the adapter what it can actually honour and take the smaller number.
  // Sending a budget above the model's own ceiling is rejected outright by some
  // providers and silently clamped by others; neither is worth discovering at
  // the first generation. A host without the query keeps the requested budget.
  let budget = maxTokens
  try {
    if (typeof llm.resolveModelInfo === 'function') {
      const info = await llm.resolveModelInfo(provider, model, signal)
      const ceiling = info?.defaultMaxTokens
      if (typeof ceiling === 'number' && Number.isFinite(ceiling) && ceiling > 0) {
        budget = Math.min(budget, ceiling)
      }
    }
  } catch {
    /* capability lookup is advisory; the requested budget still applies */
  }
  throwIfAborted(signal)

  let text = ''
  let finish
  try {
    for await (const chunk of llm.stream({
      provider,
      model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens: budget,
      temperature: 0,
      signal,
    })) {
      throwIfAborted(signal)
      if (!isObject(chunk)) continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      else if (chunk.type === 'finish') finish = chunk.reason
    }
  } catch (error) {
    if (signal?.aborted === true || error?.name === 'AbortError') throw abortError(error)
    throw failure(`模型调用失败:${error?.message ?? error}`, 'llm-error', error)
  }
  throwIfAborted(signal)

  const kind = isObject(finish) ? finish.kind : undefined
  if (kind === 'max-tokens') {
    throw failure(
      `模型输出被截断(本次上限 ${budget} tokens)。可以把要求写短一些、缩小域的数量,或分几次生成`,
      'max-tokens',
    )
  }
  if (kind === 'aborted') throw abortError(finish.failure)
  if (kind === 'error') throw failure(`模型返回错误:${failureText(finish.failure)}`, 'llm-error')
  if (kind === 'tool-calls') throw failure('模型意外请求了工具调用,没有给出结果', 'llm-error')
  return text
}

/* ------------------------------------------------------------------ *
 * Reply parsing
 * ------------------------------------------------------------------ */

/**
 * Decode the JSON object inside a model reply.
 *
 * Models wrap JSON in ```json fences, prepend "当然,这是结果:", or append an
 * explanation — all of which break `JSON.parse` on the raw text while saying
 * nothing about the payload. Extracting the outermost braces is therefore the
 * normal path, not a fallback. A single trailing-comma repair covers the other
 * common slip without inventing a JSON5 parser.
 * @param text - raw reply.
 * @returns the parsed value.
 */
function parseModelJson(text) {
  const raw = typeof text === 'string' ? text.replace(/^\uFEFF/, '') : ''
  if (raw.trim() === '') throw failure('模型没有返回任何内容', 'empty')
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  const quoted = clip(raw, SNIPPET_LIMIT)
  if (start === -1 || end === -1 || end < start) {
    throw failure(`模型返回的内容里没有 JSON(原文开头:${quoted})`, 'bad-json')
  }
  const body = raw.slice(start, end + 1)
  try {
    return JSON.parse(body)
  } catch (error) {
    try {
      return JSON.parse(body.replace(/,\s*([}\]])/g, '$1'))
    } catch {
      throw failure(`模型返回的 JSON 无法解析:${error?.message ?? error};原文开头:${quoted}`, 'bad-json', error)
    }
  }
}

/**
 * Sanitize one string field a model may have filled with a `*` wildcard, a
 * quote, or padding.
 * @param value - raw value.
 * @returns a prefix, or '' when unusable.
 */
function toPrefix(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim().replace(/^[`'"]+|[`'"]+$/g, '').replace(/\*+$/, '').trim()
  // A real tool-name prefix never contains whitespace or a wildcard.
  if (text === '' || /\s/.test(text) || text.includes('*')) return ''
  return text
}

/**
 * @param value - raw value.
 * @returns an exact tool name, or '' when unusable.
 */
function toExactName(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim().replace(/^[`'"]+|[`'"]+$/g, '').trim()
  if (text === '' || /\s/.test(text) || text.includes('*')) return ''
  return text
}

/**
 * Turn one raw domain into a normalized domain, or undefined when unusable.
 *
 * The model is shown buckets as `mcp__wps-office__*` and copies the asterisk
 * back with some regularity, and it sometimes invents exact tool names because
 * only representatives are shown; both are repaired instead of failing the
 * call. A domain whose id is present but illegal is left to normalization to
 * reject — that is the model ignoring an explicit instruction and usually means
 * the rest of the reply is unreliable too. A MISSING id is filled from the
 * English label, since there is nothing to distrust.
 * @param raw - one entry of `domains`.
 * @param index - display order.
 * @param known - restrictable tool names; empty means "cannot check".
 * @returns a domain, or undefined.
 */
function sanitizeDomain(raw, index, known) {
  if (!isObject(raw)) return undefined
  const rules = isObject(raw.rules) ? raw.rules : {}
  const prefixes = uniqueStrings([
    ...(Array.isArray(rules.prefixes) ? rules.prefixes : []),
    ...(Array.isArray(raw.prefixes) ? raw.prefixes : []),
  ].map(toPrefix))
  const names = uniqueStrings([
    ...(Array.isArray(rules.names) ? rules.names : []),
    ...(Array.isArray(raw.names) ? raw.names : []),
  ].map(toExactName)).filter(name => known.size === 0 || known.has(name))
  const include = uniqueStrings((Array.isArray(raw.include) ? raw.include : []).map(toExactName))
    .filter(name => known.size === 0 || known.has(name))
  const exclude = uniqueStrings((Array.isArray(raw.exclude) ? raw.exclude : []).map(toExactName))
    .filter(name => known.size === 0 || known.has(name))

  const labelEn = isObject(raw.name) && typeof raw.name.en === 'string' ? raw.name.en : typeof raw.en === 'string' ? raw.en : ''
  const labelZh = isObject(raw.name) && typeof raw.name.zh === 'string' ? raw.name.zh : ''
  const given = typeof raw.id === 'string' ? raw.id.trim() : ''

  return normalizeDomain(
    {
      id: given !== '' ? given : slug(labelEn) || slug(labelZh) || `dom-${index + 1}`,
      name: raw.name ?? raw.en,
      description: raw.description ?? raw.desc,
      icon: raw.icon,
      rules: { prefixes, names },
      include,
      exclude,
      defaultOn: raw.defaultOn === true || raw.default === true || raw.default === 'on',
      order: index,
    },
    index,
  )
}

/**
 * The one-line explanation the client shows under the preview.
 * @param reply - parsed reply.
 * @param holder - the object that carried `domains`.
 * @param preset - normalized preset.
 * @returns text, never empty.
 */
function pickNote(reply, holder, preset) {
  const candidates = [reply.note, holder?.note, reply.summary, reply.explanation, reply.reason]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return clip(candidate, 300)
  }
  const names = preset.domains.map(domain => domain.name.zh || domain.name.en).join('、')
  return `按「${names}」划分出 ${preset.domains.length} 个域,可先预览再保存。`
}

/**
 * Build a normalized preset from a reply.
 * @param text - raw reply.
 * @param known - restrictable tool names.
 * @returns `{ preset, note }`.
 */
function presetFromReply(text, known) {
  const reply = parseModelJson(text)
  if (!isObject(reply)) throw failure(`模型返回的 JSON 不是对象(原文开头:${clip(text, SNIPPET_LIMIT)})`, 'bad-shape')
  const holder = isObject(reply.preset) ? reply.preset : reply
  const rawDomains = Array.isArray(holder.domains)
    ? holder.domains
    : Array.isArray(reply.domains)
      ? reply.domains
      : undefined
  if (rawDomains === undefined) {
    throw failure(`模型返回的 JSON 里没有 domains 数组(原文开头:${clip(text, SNIPPET_LIMIT)})`, 'bad-shape')
  }

  const domains = []
  const seen = new Set()
  for (const item of rawDomains) {
    const domain = sanitizeDomain(item, domains.length, known)
    if (domain === undefined || seen.has(domain.id)) continue
    seen.add(domain.id)
    domains.push(domain)
  }
  if (domains.length === 0) {
    throw failure(
      `模型给出的 ${rawDomains.length} 个域都没通过校验(需要合法的 id,以及至少一条前缀或精确工具名);原文开头:${clip(text, SNIPPET_LIMIT)}`,
      'no-domain',
    )
  }

  // A missing preset name would normalize to the bare id, which reads like a
  // bug in the preview; give it something the user can recognise instead.
  const rawName = holder.name ?? reply.name ?? { zh: 'AI 生成', en: 'AI generated' }
  const nameEn = isObject(rawName) ? rawName.en : typeof rawName === 'string' ? rawName : ''
  const givenId = typeof holder.id === 'string' ? holder.id.trim() : ''
  const now = new Date().toISOString()
  const preset = normalizePreset(
    {
      id: givenId !== '' && isValidId(givenId) ? givenId : slug(nameEn) || 'ai',
      name: rawName,
      createdAt: now,
      updatedAt: now,
      origin: 'ai',
      domains,
    },
    0,
  )
  if (preset === undefined) throw failure('生成的预设没有可用的域', 'no-domain')
  return { preset, note: pickNote(reply, holder, preset) }
}

/* ------------------------------------------------------------------ *
 * Prompt building
 * ------------------------------------------------------------------ */

/**
 * Normalize the tool input the HTTP layer passes down.
 * Accepts `['name']` and `[{ name, description }]` because the contract's own
 * examples use both, and merges `allNames` so a caller that only has the
 * registry list still gets a full picture.
 * @param req - request object.
 * @returns `{ names, descriptions }`.
 */
function readTools(req) {
  const names = []
  const descriptions = new Map()
  for (const item of Array.isArray(req.tools) ? req.tools : []) {
    if (typeof item === 'string') {
      names.push(item)
      continue
    }
    if (!isObject(item) || typeof item.name !== 'string') continue
    names.push(item.name)
    if (typeof item.description === 'string' && item.description.trim() !== '') {
      descriptions.set(item.name.trim(), item.description.trim())
    }
  }
  const registry = Array.isArray(req.allNames) ? req.allNames : []
  return { names: uniqueStrings([...registry, ...names]), descriptions }
}

/**
 * Sub-prefix breakdown for a bucket that is too wide for representative names
 * to convey. `mcp__wps-office__` is one prefix but 250 tools across word, excel
 * and ppt; without this the model sees only that "office" exists and cannot
 * split it, which is exactly what users ask for.
 *
 * Both patterns are tried because bucket depth differs: `dsh_*` needs one more
 * segment after `dsh_`, `mcp__x__*` needs two (`wps_excel_`). A grouping is
 * only emitted when it is stable (most names matched, a handful of groups) —
 * `mcp__rea__` has 200 distinct verbs, so it correctly stays one bucket.
 * @param key - bucket key as produced by bucketize ('' or `prefix*`).
 * @param list - that bucket's names.
 * @returns `[{ label, count }]`, or [] when no useful split exists.
 */
function subgroupHint(key, list) {
  if (list.length <= SPLIT_THRESHOLD) return []
  const prefix = key === '' ? '' : key.slice(0, -1)
  for (const pattern of [/^([a-z0-9]+_[a-z0-9]+_)/, /^([a-z0-9]+_)/]) {
    const groups = new Map()
    let unmatched = 0
    for (const name of list) {
      const rest = prefix !== '' && name.startsWith(prefix) ? name.slice(prefix.length) : name
      const match = pattern.exec(rest)
      if (match === null) {
        unmatched += 1
        continue
      }
      groups.set(match[1], (groups.get(match[1]) ?? 0) + 1)
    }
    const kept = [...groups.entries()]
      .filter(([, count]) => count >= SUBGROUP_MIN_SIZE)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    const covered = kept.reduce((sum, [, count]) => sum + count, 0)
    if (
      kept.length >= 2 &&
      kept.length <= SUBGROUP_MAX_COUNT &&
      covered >= list.length / 2 &&
      unmatched <= list.length / 5
    ) {
      return kept.map(([label, count]) => ({ label, count }))
    }
  }
  return []
}

/**
 * Describe the tool set compactly: one line per prefix bucket.
 * @param names - every restrictable tool name.
 * @param descriptions - name → description, used only for singleton buckets.
 * @returns `{ lines, noPrefix, bucketCount }`.
 */
function bucketPlan(names, descriptions) {
  const buckets = bucketize(names)
  const lines = []
  const shown = buckets.slice(0, BUCKET_LIMIT)
  for (const bucket of shown) {
    const reps = spread(bucket.list, REPRESENTATIVES)
    const title = bucket.key === '' ? '(无前缀)' : bucket.key
    let line = `- ${title} ${bucket.list.length} 个:${reps.join(', ')}`
    // A singleton tool is where a description is worth its characters: there is
    // no sibling name to infer the meaning from.
    if (bucket.list.length === 1) {
      const description = descriptions.get(bucket.list[0])
      if (description !== undefined) line += ` —— ${clip(description, DESCRIPTION_LIMIT)}`
    }
    const subgroups = subgroupHint(bucket.key, bucket.list)
    if (subgroups.length > 0) {
      line += `\n  细分:${subgroups.map(item => `${item.label}(${item.count})`).join(' ')}`
    }
    lines.push(line)
  }
  if (buckets.length > shown.length) {
    lines.push(`- …… 还有 ${buckets.length - shown.length} 个前缀桶没有列出`)
  }
  const empty = buckets.find(bucket => bucket.key === '')
  return { lines, noPrefix: empty === undefined ? [] : empty.list, bucketCount: buckets.length }
}

/**
 * Render the existing preset as a rewrite baseline.
 * @param preset - normalized preset.
 * @param allNames - restrictable names, for live counts.
 * @returns lines.
 */
function currentPresetLines(preset, allNames) {
  const lines = [`当前预设「${preset.name.zh || preset.name.en}」已有 ${preset.domains.length} 个域(可以沿用、拆分、合并或改名):`]
  for (const domain of preset.domains) {
    const parts = []
    if (domain.rules.prefixes.length > 0) {
      const shown = domain.rules.prefixes.slice(0, PREFIX_LIMIT)
      const more = domain.rules.prefixes.length > shown.length ? ` 等 ${domain.rules.prefixes.length} 条` : ''
      parts.push(`前缀 ${shown.join(', ')}${more}`)
    }
    if (domain.rules.names.length > 0) {
      const shown = domain.rules.names.slice(0, 4)
      const more = domain.rules.names.length > shown.length ? ' 等' : ''
      parts.push(`精确名 ${shown.join(', ')}${more}`)
    }
    if (domain.include.length > 0) parts.push(`手工加入 ${domain.include.slice(0, 3).join(', ')}`)
    if (domain.exclude.length > 0) parts.push(`排除 ${domain.exclude.slice(0, 3).join(', ')}`)
    if (parts.length === 0) parts.push('(没有规则)')
    const count = allNames.length > 0 ? membersOf(domain, allNames).length : 0
    const suffix = count > 0 ? `,当前认领 ${count} 个工具` : ''
    lines.push(`- ${domain.id}(${domain.name.zh || domain.name.en}):${parts.join(';')}${suffix}`)
  }
  return lines
}

/**
 * The "nothing governs this yet" section — the tools an AI preset should
 * probably pick up, or the user should be told are deliberately core.
 * @param preset - normalized preset.
 * @param allNames - restrictable names.
 * @returns lines (empty when there is nothing to say).
 */
function unassignedLines(preset, allNames) {
  if (allNames.length === 0) return []
  const rest = unassignedTools(preset, allNames)
  if (rest.length === 0) return ['当前预设覆盖了全部可治理工具,没有未归类的工具。']
  const groups = bucketize(rest)
    .slice(0, 12)
    .map(bucket => `${bucket.key === '' ? '(无前缀)' : bucket.key} ${bucket.list.length} 个`)
  const sample = spread(rest, UNASSIGNED_LIMIT)
  const more = rest.length > sample.length ? `,还有 ${rest.length - sample.length} 个` : ''
  return [
    `当前预设没有覆盖的 ${rest.length} 个工具:${groups.join('、')}`,
    `例如:${sample.join(', ')}${more}`,
  ]
}

/**
 * System prompt for preset generation. Kept next to `presetFromReply` on
 * purpose: the example JSON here and the parser there are one contract.
 * @returns text.
 */
function presetSystemPrompt() {
  return [
    '你是 DeepSeek Harness 的工具分组助手。',
    'Harness 里有几百个工具;用户希望把它们按使用场景切成若干个「域」,每个域在输入框下面变成一颗可以整体隐藏/显示的胶囊。',
    '',
    '硬性要求:',
    '1. 一个域只能靠「工具名前缀」(rules.prefixes)或「精确工具名」(rules.names)来认领工具;前缀按 startsWith 匹配,不要带 *;',
    '2. 每个域至少要有 1 条前缀或 1 个精确工具名,否则该域会被丢弃;',
    '3. 域之间不能重叠:同一个工具只能落在一个域里,所以前缀不要互相覆盖(例如有了 mcp__wps-office__ 就不要再单列 wps_excel_);',
    '4. 域的 id 只能用小写字母、数字、下划线或连字符,必须以字母或数字开头,不超过 64 字符,例如 office、cua、bio-lit;',
    '5. 每个域给 name.zh 和 name.en(name 控制在 4 个词以内)与 description.zh 一句话;description.en 可选 —— 能顺手写就写,没把握就整段省略,省下的输出长度比一句英文更有价值;',
    '6. 精确工具名必须原样照抄提示里出现过的工具名,不要编造;',
    '7. 域的数量和划分方式优先服从用户的自然语言要求;用户没提要求时给 6 到 12 个域;',
    '8. 只输出一个 JSON 对象,不要解释文字,不要 Markdown 代码围栏。',
    '',
    '输出结构:',
    '{"note":"一句话说明你的划分思路",',
    ' "preset":{"id":"tidy","name":{"zh":"精简分组","en":"Tidy groups"},',
    '  "domains":[{"id":"office","name":{"zh":"办公","en":"Office"},',
    '    "description":{"zh":"文档、表格、演示文稿的读写","en":"Word, Excel and slide editing"},',
    '    "rules":{"prefixes":["mcp__wps-office__"],"names":[]},',
    '    "defaultOn":false}]}}',
  ].join('\n')
}

/**
 * System prompt for classification.
 * @returns text.
 */
function classifySystemPrompt() {
  return [
    '你是 DeepSeek Harness 的工具分组助手。',
    '用户会给出若干工具名,以及当前预设里已经存在的域;你要为每个工具挑一个最合适的域。',
    '',
    '硬性要求:',
    '1. domain 必须是给定域列表里的 id,原样照抄,不要新建域,也不要改名;',
    '2. 每个工具只出现一次;',
    '3. reason 用中文写一句话,说明为什么归到这个域(依据工具名或描述);',
    '4. 实在拿不准时,选最接近的域,并在 reason 里说明不确定;',
    '5. 只输出一个 JSON 对象,不要解释文字,不要 Markdown 代码围栏。',
    '',
    '输出结构:',
    '{"suggestions":[{"tool":"x_search","domain":"research","reason":"按关键词检索网页,属于检索类"}]}',
  ].join('\n')
}

/**
 * Render the existing domains for the classify prompt.
 * @param entries - `[{ id, name, description, prefixes }]`.
 * @returns lines.
 */
function domainLines(entries) {
  return entries.map(entry => {
    const title = entry.name !== undefined && entry.name !== '' ? `${entry.id}(${entry.name})` : entry.id
    const parts = []
    if (entry.description !== '') parts.push(clip(entry.description, 120))
    if (entry.prefixes.length > 0) parts.push(`前缀 ${entry.prefixes.slice(0, PREFIX_LIMIT).join(', ')}`)
    return `- ${title}${parts.length > 0 ? `:${parts.join(';')}` : ''}`
  })
}

/* ------------------------------------------------------------------ *
 * Public API
 * ------------------------------------------------------------------ */

/**
 * Split the two supported call shapes.
 *
 * The contract calls these positionally (`fn(ctx, req)`); the host entry calls
 * them with one options object (`fn({ ctx, ... })`). Accepting both keeps the
 * two halves of the plugin decoupled instead of forcing one of them to change
 * a signature it already shipped.
 * @param first - ctx or options object.
 * @param second - request, when the positional form is used.
 * @returns `{ ctx, req }`.
 */
function splitArgs(first, second) {
  if (second !== undefined) return { ctx: first, req: isObject(second) ? second : {} }
  if (isObject(first) && (typeof first.get === 'function' || isObject(first.llm) || isObject(first.agentDefaultModel))) {
    return { ctx: first, req: {} }
  }
  const req = isObject(first) ? first : {}
  return { ctx: req.ctx, req }
}

/**
 * Generate a whole preset candidate from a natural-language instruction.
 *
 * The returned preset is already normalized, so a caller may save it directly;
 * normalizing it again (as the HTTP layer does) is a no-op. It is still only a
 * CANDIDATE: nothing here writes to the store.
 * @param first - Cordis context, or one options object carrying it.
 * @param second - request, when the positional form is used:
 * @param second.instruction - what the user asked for.
 * @param second.currentPreset - existing preset to rewrite (optional).
 * @param second.tools - `[{ name, description }]` or `['name']`.
 * @param second.allNames - restrictable tool names (alternative to `tools`).
 * @param second.signal - AbortSignal.
 * @returns `{ preset, note }`.
 */
export async function generatePreset(first, second) {
  const { ctx, req } = splitArgs(first, second)
  const { names, descriptions } = readTools(req)
  if (names.length === 0) throw failure('没有拿到工具列表,无法生成预设', 'no-tools')

  const known = new Set(names)
  const current = req.currentPreset === undefined ? undefined : normalizePreset(req.currentPreset, 0)
  const plan = bucketPlan(names, descriptions)

  const instruction = String(req.instruction ?? '').trim()
  const lines = [
    '用户要求:',
    // An empty instruction is legal (the settings page has a "just group it"
    // button); saying so explicitly beats an empty line the model may fill in.
    instruction === '' ? '(没有额外要求,按工具的用途做一次默认分组)' : instruction,
    '',
  ]
  if (current !== undefined) {
    lines.push(...currentPresetLines(current, names), '')
  }
  lines.push(`可治理的工具共 ${names.length} 个,按名称前缀分桶如下(每个桶只列几个代表名,仅供参考):`)
  lines.push(...plan.lines, '')
  if (plan.noPrefix.length > 0) {
    lines.push(
      `下面这 ${plan.noPrefix.length} 个工具名看不出可切分的前缀,只能用精确名归类:${spread(plan.noPrefix, UNASSIGNED_LIMIT).join(', ')}`,
      '',
    )
  }
  if (current !== undefined) {
    const unassigned = unassignedLines(current, names)
    if (unassigned.length > 0) lines.push(...unassigned, '')
  }
  lines.push('请按上面的要求输出 JSON。')

  const text = await askModel(ctx, {
    system: presetSystemPrompt(),
    prompt: lines.join('\n'),
    maxTokens: MAX_TOKENS_PRESET,
    signal: req.signal,
  })
  return presetFromReply(text, known)
}

/**
 * Contract-named export: `suggestPreset(ctx, req)`.
 * @param ctx - Cordis context.
 * @param req - `{ instruction, currentPreset?, tools, allNames?, signal? }`.
 * @returns `{ preset, note }`.
 */
export async function suggestPreset(ctx, req) {
  return generatePreset(ctx, req)
}

/**
 * Suggest a domain for each of several tools.
 *
 * Only tools that were asked about are answered, and only domains that already
 * exist — the contract makes both filters mandatory, and they are applied here
 * as well so a caller that skips them cannot corrupt the preset.
 * @param first - Cordis context, or one options object carrying it.
 * @param second - request, when the positional form is used:
 * @param second.tools - tool names to classify.
 * @param second.domains - allowed domain ids (the model may choose only these).
 * @param second.preset - alternative to `domains`: allowed ids plus their labels.
 * @param second.signal - AbortSignal.
 * @returns `{ suggestions: [{ tool, domain, reason }] }`.
 */
export async function classifyTools(first, second) {
  const { ctx, req } = splitArgs(first, second)

  const requested = uniqueStrings(
    (Array.isArray(req.tools) ? req.tools : [])
      .map(item => (typeof item === 'string' ? item : isObject(item) && typeof item.name === 'string' ? item.name : ''))
      .filter(text => text !== ''),
  )
  if (requested.length === 0) throw failure('没有指定要归类的工具', 'no-tools')

  const preset = req.preset === undefined ? undefined : normalizePreset(req.preset, 0)
  const entries = new Map()
  for (const item of Array.isArray(req.domains) ? req.domains : []) {
    const id = typeof item === 'string' ? item.trim() : isObject(item) && typeof item.id === 'string' ? item.id.trim() : ''
    if (id !== '') entries.set(id, { id, name: '', description: '', prefixes: [] })
  }
  if (preset !== undefined) {
    for (const domain of preset.domains) {
      entries.set(domain.id, {
        id: domain.id,
        name: domain.name.zh || domain.name.en,
        description: domain.description.zh || domain.description.en,
        prefixes: domain.rules.prefixes,
      })
    }
  }
  if (entries.size === 0) {
    throw failure('当前预设还没有域,请先建好域再让模型归类', 'no-domain')
  }

  const listed = uniqueStrings([...entries.keys()])
  const batch = requested.slice(0, CLASSIFY_LIMIT)
  const lines = [
    '已有域(只能从这些 id 里选):',
    ...domainLines([...entries.values()]),
    '',
    `需要归类的工具(${batch.length} 个):`,
    ...batch.map(name => `- ${name}`),
  ]
  if (requested.length > batch.length) {
    lines.push(`(另有 ${requested.length - batch.length} 个工具超出单次上限,没有列入)`)
  }
  lines.push('', '请按上面的要求输出 JSON。')

  const text = await askModel(ctx, {
    system: classifySystemPrompt(),
    prompt: lines.join('\n'),
    maxTokens: MAX_TOKENS_CLASSIFY,
    signal: req.signal,
  })

  const reply = parseModelJson(text)
  const raw = Array.isArray(reply?.suggestions)
    ? reply.suggestions
    : Array.isArray(reply?.result)
      ? reply.result
      : Array.isArray(reply)
        ? reply
        : isObject(reply)
          ? Object.entries(reply)
              .filter(([, value]) => typeof value === 'string')
              .map(([tool, domain]) => ({ tool, domain }))
          : []
  const allowed = new Set(listed)
  const wanted = new Set(batch)
  const suggestions = []
  const seen = new Set()
  for (const item of raw) {
    if (!isObject(item)) continue
    const tool = typeof item.tool === 'string' ? item.tool.trim() : typeof item.name === 'string' ? item.name.trim() : ''
    const domain = typeof item.domain === 'string' ? item.domain.trim() : typeof item.id === 'string' ? item.id.trim() : ''
    if (tool === '' || domain === '') continue
    if (!wanted.has(tool) || !allowed.has(domain) || seen.has(tool)) continue
    seen.add(tool)
    const reason = typeof item.reason === 'string' ? item.reason : typeof item.why === 'string' ? item.why : ''
    suggestions.push({ tool, domain, reason: clip(reason, 200) })
  }
  return { suggestions }
}

/**
 * Back-compat aliases the host entry probes for while the two halves of the
 * plugin are written in parallel. Same behavior as `generatePreset`: they take
 * `(ctx, req)` or one `{ ctx, ... }` object.
 */
export const presetFromInstruction = generatePreset
export const buildPreset = generatePreset

/**
 * Back-compat alias for `classifyTools`.
 */
export const classify = classifyTools
export const suggestDomain = classifyTools
