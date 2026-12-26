/**
 * dsh-context-domains — Client half.
 *
 * One file, two surfaces:
 *
 *  1. A row of small pills in the composer dock, one per configured tool domain.
 *     The slot hands the component its `sessionId`, which is the same id the Host
 *     keys its per-conversation state by, so the pills follow the user between
 *     conversations instead of describing one global switch.
 *
 *  2. A settings section (`settings.section`), where presets, domains, rules,
 *     per-tool overrides and the two AI entry points are edited.
 *
 * ## Why the hover card is portaled
 *
 * The composer dock sits inside `.composerSeat`, which carries
 * `will-change: transform`; that makes the seat the containing block for every
 * `position: fixed` descendant, so a bubble rendered in place is positioned
 * against the seat instead of the viewport, lands far below the fold, and —
 * because the seat lives inside the transcript's scroll container — extends that
 * container's scroll height, which makes the virtualised message list re-measure
 * and repaint. That was the screen flicker. A portal to `body` restores
 * viewport-relative `fixed` positioning.
 *
 * The card text is one `pre-line` string, so nothing can be truncated by a
 * clipped child: no per-row flex, no `max-height`, no `overflow: hidden`.
 * `pointer-events: none` keeps it from stealing hover or clicks.
 *
 * ## Settings section slot (verified against the shipped runtime)
 *
 * `ctx.slots.register({ name: 'settings.section', id, order, label }, Component)`.
 * The slot is `kind: 'list'`, `scope: 'root'`, declared by the factory
 * `settings.section.view` (`@deepseek-ai/dsh-client-ui-settings-general`,
 * contract source `packages/client/ui-settings/src/client/contract/slots.ts:80`).
 * The shell renders each entry at the content-column render site and hands it
 * only `{ close }` plus the standard hook props; all data here comes from the
 * plugin's own HTTP routes instead, so nothing else is needed. A bare
 * `slots.register` into an undeclared slot is an error, so registration goes
 * through `ctx.slots.inject`, which waits for the declaration and removes the
 * contribution when it collapses.
 *
 * ## Degradation contract
 *
 *  - `react-dom` unavailable → no portal: the pills fall back to the native
 *    `title` tooltip and do not inject a mispositioned bubble.
 *  - `settings.section` never declared (older shell, or the injection never
 *    lands) → the settings entry simply never appears; the pills keep working.
 *  - Host routes missing → the pills render the "unavailable" chip and the
 *    settings page shows a banner instead of throwing.
 */

window.__ModuleLoader__.load({
  id: 'dsh-context-domains',
  factory: require => {
    const react = require('react')

    // Platform modules (shell-seeded): `react-dom` for the portal, so the card
    // can leave the composer seat's containing block.
    const createPortal = (() => {
      try {
        return require('react-dom').createPortal
      } catch {
        return undefined
      }
    })()

    const name = 'context-domains'
    const inject = ['slots', 'locale']

    /** Locale namespace for this plugin's own copy. */
    const NS = 'context-domains'

    /** Every route lives under this prefix (contract: `{ kind: 'prefix' }`). */
    const API = '/context-domains/api'

    /** The 0.1.0/0.2.0 route, used only as a fallback while a Host catches up. */
    const LEGACY_API = '/context-domains'

    /** Card geometry. */
    const TIP_WIDTH = 460
    const TIP_MARGIN = 8
    /** Gap between the pill's top edge and the card's bottom edge. */
    const TIP_GAP = 6

    /** Tool lists longer than this render in slices. */
    const TOOL_PAGE = 150

    /** Debounce for the tool search box. */
    const SEARCH_DELAY = 160

    /** Where the settings entry sits among the shipped sections. */
    const SECTION_ORDER = 30

    const h = react.createElement

    // ────────────────────────────────────────────────────────────────────────
    // Copy. One table of `{ en, zh }` pairs so the two dictionaries can never
    // drift apart; the locale service receives two flat maps built from it.
    // ────────────────────────────────────────────────────────────────────────

    const COPY = {
      // Pills
      pillRowLabel: { en: 'Tool domains', zh: '工具域' },
      busy: { en: 'Switching...', zh: '切换中...' },
      failed: { en: 'The host did not answer. Is the plugin still installed?', zh: '宿主没有应答，插件还在吗？' },
      unavailable: { en: 'Domains unavailable', zh: '域开关不可用' },
      onTitle: { en: 'visible in this conversation — click to hide', zh: '本对话可见——点击隐藏' },
      offTitle: { en: 'hidden from this conversation — click to show', zh: '本对话已隐藏——点击显示' },
      // The Host reports `hidden` as "the deny list is actually installed". When a
      // domain reads off but nothing was denied, saying so is the only way the
      // user can tell a real off pill from a failed one.
      notApplied: {
        en: 'the deny list did not install — its tools are still available',
        zh: '隐藏没有真正生效——这批工具仍然可用',
      },
      count: { en: 'tools', zh: '个工具' },

      // Shell
      nav: { en: 'Tool domains', zh: '工具域' },
      title: { en: 'Tool domains', zh: '工具域' },
      intro: {
        en: 'Hide whole groups of tools per conversation so their schemas stay out of the model context. Presets, domains, rules and per-tool overrides are edited here.',
        zh: '按对话隐藏整组工具，让它们的 schema 不进入模型上下文。预设、域、规则和单工具覆盖都在这里编辑。',
      },
      loading: { en: 'Reading configuration…', zh: '读取配置…' },
      loadFailed: { en: 'The host did not answer. Check that the plugin is installed and loaded in this deployment.', zh: '宿主没有应答。请确认插件已安装并在本部署中加载。' },
      reload: { en: 'Reload', zh: '重新读取' },
      retry: { en: 'Retry', zh: '重试' },
      dismiss: { en: 'Dismiss', zh: '关闭' },
      save: { en: 'Save', zh: '保存' },
      saving: { en: 'Saving…', zh: '保存中…' },
      cancel: { en: 'Cancel', zh: '取消' },
      close: { en: 'Close', zh: '关闭' },
      edit: { en: 'Edit', zh: '编辑' },
      remove: { en: 'Delete', zh: '删除' },
      confirmRemove: { en: 'Confirm delete', zh: '确认删除' },
      create: { en: 'New', zh: '新建' },
      rename: { en: 'Rename', zh: '改名' },
      duplicate: { en: 'Duplicate', zh: '复制' },
      activate: { en: 'Activate', zh: '启用' },
      active: { en: 'Active', zh: '当前' },
      apply: { en: 'Apply', zh: '应用' },
      stop: { en: 'Stop', zh: '停止' },
      clear: { en: 'Clear', zh: '清空' },
      refresh: { en: 'Refresh', zh: '刷新' },
      total: { en: 'total', zh: '合计' },
      done: { en: 'Done', zh: '完成' },
      optional: { en: 'optional', zh: '可选' },

      // Tabs
      'tab.presets': { en: 'Presets', zh: '预设' },
      'tab.domains': { en: 'Domains', zh: '域' },
      'tab.tools': { en: 'Tools', zh: '工具' },
      'tab.ai': { en: 'AI', zh: 'AI' },
      'tab.io': { en: 'Import & export', zh: '导入导出' },

      // Presets
      'presets.head': { en: 'Presets', zh: '预设' },
      'presets.intro': { en: 'A preset is one complete set of domains. Exactly one preset is active; switching it recomputes what this deployment hides right away.', zh: '一个预设就是一整套域。只有一个是启用状态；切换后本部署立即重新计算要隐藏的工具。' },
      'presets.new': { en: 'New preset', zh: '新建预设' },
      'presets.nameZh': { en: 'Name (Chinese)', zh: '名称（中文）' },
      'presets.nameEn': { en: 'Name (English)', zh: '名称（英文）' },
      'presets.nameRequired': { en: 'Enter a name first.', zh: '请先填一个名称。' },
      'presets.empty': { en: 'No preset yet. Create one to start grouping tools.', zh: '还没有预设。新建一个开始划分工具。' },
      'presets.domains': { en: 'domains', zh: '个域' },
      'presets.aiOrigin': { en: 'AI', zh: 'AI' },
      'presets.keepOne': { en: 'At least one preset must remain.', zh: '至少要保留一个预设。' },
      'presets.createHint': { en: 'A new preset starts empty; add domains on the Domains tab.', zh: '新预设是空的，建好之后到“域”页添加。' },
      'presets.created': { en: 'Preset created.', zh: '已新建预设。' },
      'presets.duplicated': { en: 'Preset duplicated.', zh: '已复制预设。' },
      'presets.renamed': { en: 'Preset renamed.', zh: '已改名。' },
      'presets.activated': { en: 'Preset activated.', zh: '已切换预设。' },
      'presets.deleted': { en: 'Preset deleted.', zh: '已删除预设。' },

      // Domains
      'domains.head': { en: 'Domains', zh: '域' },
      'domains.intro': { en: 'Drag a row to reorder; the order is the order of the pills under the composer.', zh: '拖动行可以调整顺序；这个顺序就是输入框下胶囊的顺序。' },
      'domains.new': { en: 'New domain', zh: '新建域' },
      'domains.empty': { en: 'This preset has no domain yet.', zh: '这个预设还没有域。' },
      'domains.noPreset': { en: 'Create a preset first.', zh: '请先新建一个预设。' },
      'domains.id': { en: 'Key', zh: '标识' },
      'domains.idHint': { en: 'lowercase letters, digits, - and _ (up to 64)', zh: '小写字母、数字、- 和 _（最多 64）' },
      'domains.nameZh': { en: 'Name (Chinese)', zh: '名称（中文）' },
      'domains.nameEn': { en: 'Name (English)', zh: '名称（英文）' },
      'domains.descZh': { en: 'Description (Chinese)', zh: '描述（中文）' },
      'domains.descEn': { en: 'Description (English)', zh: '描述（英文）' },
      'domains.icon': { en: 'Icon', zh: '图标' },
      'domains.iconHint': { en: 'optional: one character or a short glyph', zh: '可选：一个字符或短符号' },
      'domains.prefixes': { en: 'Prefixes (one per line)', zh: '前缀（每行一个）' },
      'domains.names': { en: 'Exact names (one per line)', zh: '精确名（每行一个）' },
      'domains.prefixShort': { en: 'prefixes', zh: '个前缀' },
      'domains.nameShort': { en: 'exact names', zh: '个精确名' },
      'domains.sectionShort': { en: 'sections', zh: '个段落' },
      'domains.include': { en: 'Force include (one per line)', zh: '强制加入（每行一个）' },
      'domains.exclude': { en: 'Force exclude (one per line)', zh: '强制排除（每行一个）' },
      'domains.sections': { en: 'Prompt sections (one per line)', zh: '提示词段落（每行一个）' },
      'domains.sectionsHint': { en: 'shadowed while the domain is hidden; empty is fine', zh: '域隐藏时一并遮蔽；留空也可以' },
      'domains.defaultOn': { en: 'Visible by default in a new conversation', zh: '新对话默认显示' },
      'domains.match': { en: 'Matches {n} tools now', zh: '当前匹配 {n} 个工具' },
      'domains.saved': { en: 'Domain saved.', zh: '已保存域。' },
      'domains.created': { en: 'Domain created.', zh: '已新建域。' },
      'domains.deleted': { en: 'Domain deleted.', zh: '已删除域。' },
      'domains.reordered': { en: 'Order saved.', zh: '顺序已保存。' },
      'domains.savedWithWarnings': { en: 'Saved with warnings:', zh: '已保存，但有提醒：' },
      'domains.validateSkipped': { en: 'Validation was unavailable ({message}), so the save went ahead unchecked.', zh: '校验不可用（{message}），这次保存没有经过检查。' },
      'domains.invalidId': { en: 'The key may only use letters, digits, - and _ (max 64).', zh: '标识只能用字母、数字、- 和 _（最多 64 个字符）。' },
      'domains.needRule': { en: 'A domain needs at least one prefix, exact name or forced member.', zh: '一个域至少要有前缀、精确名或强制加入的工具。' },
      'domains.moveUp': { en: 'Move up', zh: '上移' },
      'domains.moveDown': { en: 'Move down', zh: '下移' },
      'domains.drag': { en: 'Drag to reorder', zh: '拖动排序' },
      'domains.hiddenNote': { en: 'this conversation: visible', zh: '本对话：可见' },
      'domains.members': { en: '{n} tools', zh: '{n} 个工具' },
      'domains.toolsTabHint': { en: 'Per-tool include/exclude lives on the Tools tab.', zh: '单工具强制加入／排除在“工具”页。' },
      'domains.partial': { en: 'The host could not return the complete configuration, so domains are shown for reference only and cannot be edited here.', zh: '宿主没能返回完整配置，这里只能查看域，不能编辑。' },

      // Tools
      'tools.head': { en: 'Tools', zh: '工具' },
      'tools.intro': { en: 'Search the tool registry, then expand a tool to force it into or out of one domain.', zh: '搜索工具注册表；展开某个工具，就能把它强制归入或排除出某个域。' },
      'tools.search': { en: 'Search tool name or description', zh: '搜索工具名或描述' },
      'tools.filterAll': { en: 'All tools', zh: '全部工具' },
      'tools.filterUnassigned': { en: 'Unassigned', zh: '未归类' },
      'tools.onlyDomain': { en: 'Only domain', zh: '只看域' },
      'tools.tally': { en: '{shown} of {total} shown', zh: '显示 {shown} / {total}' },
      'tools.more': { en: 'Show more', zh: '显示更多' },
      'tools.noMatch': { en: 'No tool matches.', zh: '没有匹配的工具。' },
      'tools.catalogMissing': { en: 'The host did not return a tool catalogue, so this tab has nothing to list.', zh: '宿主没有返回工具目录，这一页暂时没有可列出的内容。' },
      'tools.claimed': { en: 'Rules claim it for', zh: '规则归属' },
      'tools.include': { en: 'Force include', zh: '强制加入' },
      'tools.exclude': { en: 'Force exclude', zh: '强制排除' },
      'tools.overrideHint': { en: 'Force exclude beats force include, and both beat the rules. Ticking force include here also excludes the tool from any other domain that would have claimed it, so a save is never rejected as a conflict.', zh: '强制排除优先于强制加入，两者都优先于规则。在这里勾选“强制加入”时，同时会把它从其他本来会认领它的域里排除，因此保存不会被冲突校验打回。' },
      'tools.select': { en: 'Select {name}', zh: '选择 {name}' },
      'tools.selected': { en: '{n} selected', zh: '已选 {n} 个' },
      'tools.selectNone': { en: 'Select none', zh: '清空选择' },
      'tools.classify': { en: 'Classify selected with AI', zh: 'AI 归类选中工具' },
      'tools.saved': { en: 'Override saved.', zh: '覆盖已保存。' },
      'tools.unassigned': { en: 'unassigned', zh: '未归类' },
      'tools.flagged': { en: 'unassigned tools', zh: '个未归类工具' },
      'tools.of': { en: 'of', zh: '共' },

      // AI
      'ai.head': { en: 'AI', zh: 'AI' },
      'ai.intro': { en: 'Generate a whole preset from natural language, or let the model suggest a domain for tools you selected.', zh: '用自然语言生成整套预设，或者让模型给选中的工具建议归属。' },
      'ai.generateTitle': { en: 'Generate a whole preset', zh: '生成整套预设' },
      'ai.instruction': { en: 'Describe the split you want', zh: '描述你想要的划分' },
      'ai.instructionPlaceholder': { en: 'e.g. split by business scenario into 6 to 8 domains, merge the office tools, keep security separate', zh: '例如：按业务场景分成 6 到 8 个域，办公类合并，安全类单独一个' },
      'ai.generate': { en: 'Generate', zh: '生成' },
      'ai.working': { en: 'Generating…', zh: '生成中…' },
      'ai.candidate': { en: 'Preview', zh: '预览' },
      'ai.note': { en: 'Model note', zh: '模型说明' },
      'ai.feedback': { en: 'Ask for changes', zh: '继续提修改意见' },
      'ai.feedbackPlaceholder': { en: 'e.g. merge browser and computer use into one domain', zh: '例如：把浏览器和电脑操作合并成一个域' },
      'ai.refine': { en: 'Regenerate', zh: '重新生成' },
      'ai.saveAs': { en: 'Save as a new preset', zh: '保存为新预设' },
      'ai.saveActivate': { en: 'Save and activate', zh: '保存并启用' },
      'ai.saved': { en: 'Saved as a new preset.', zh: '已保存为新预设。' },
      'ai.savedActive': { en: 'Saved and activated.', zh: '已保存并启用。' },
      'ai.failed': { en: 'Generation failed: {message}', zh: '生成失败：{message}' },
      'ai.emptyDomains': { en: 'The model returned no domain.', zh: '模型没有给出任何域。' },
      'ai.candidateDomains': { en: '{n} domains', zh: '{n} 个域' },
      'ai.unmatched': { en: '{n} tools claimed by no domain', zh: '{n} 个工具没有被任何域认领' },
      'ai.classifyTitle': { en: 'Classify selected tools', zh: '归类选中工具' },
      'ai.classifyEmpty': { en: 'Tick tools on the Tools tab first.', zh: '先到“工具”页勾选要归类的工具。' },
      'ai.classifyRun': { en: 'Classify', zh: '归类' },
      'ai.classifyWorking': { en: 'Classifying…', zh: '归类中…' },
      'ai.suggestion': { en: 'Suggestion', zh: '建议' },
      'ai.reason': { en: 'Reason', zh: '理由' },
      'ai.applyAll': { en: 'Apply all', zh: '应用全部' },
      'ai.applied': { en: 'Applied {n}.', zh: '已应用 {n} 条。' },
      'ai.wouldDrop': {
        en: 'Not applied: moving that tool would leave domain(s) "{ids}" with nothing to govern, and the save would silently delete them. Add a rule to those domains first.',
        zh: '未应用:这样搬走工具会让域「{ids}」变成空域,保存时会被静默删除。请先给这些域加一条规则。',
      },
      'ai.noSuggestion': { en: 'No suggestion came back.', zh: '没有返回建议。' },
      'ai.unknownDomain': { en: 'domain "{id}" is not in this preset — skipped', zh: '域“{id}”不在当前预设里——已跳过' },
      'ai.instructionRequired': { en: 'Describe what you want first.', zh: '先写一句你想要什么。' },
      'ai.aborted': { en: 'Stopped.', zh: '已停止。' },
      'ai.conflicts': { en: 'The candidate still has problems; saving it would be rejected:', zh: '候选还有问题，直接保存会被拒绝：' },
      'ai.warnings': { en: 'Warnings', zh: '提醒' },
      'ai.toolsOf': { en: 'Tools ({n})', zh: '工具({n})' },
      'ai.hideTools': { en: 'Hide list ({n})', zh: '收起({n})' },
      'ai.domainEmpty': {
        en: 'No live tool matches this domain right now — its rules are dead prefixes, so the pill would govern nothing.',
        zh: '这个域当前没有匹配到任何工具——规则都是失效前缀,胶囊会什么都管不到。',
      },
      'ai.noToolsHint': {
        en: 'The tool registry was not available, so the tool list cannot be shown.',
        zh: '拿不到工具注册表,无法显示每个域装了哪些工具。',
      },
      'ai.addDomain': { en: 'Add a domain', zh: '添加一个域' },
      'ai.previewEdits': {
        en: 'Preview only: edits here change the candidate, not the saved preset.',
        zh: '仅预览:这里的修改只改候选,不影响已保存的预设。',
      },

      // Import / export
      'io.head': { en: 'Import & export', zh: '导入导出' },
      'io.intro': { en: 'Export the whole configuration document, or paste one back to replace every preset.', zh: '导出完整的配置文档，或者粘贴一份回来覆盖全部预设。' },
      'io.export': { en: 'Export', zh: '导出' },
      'io.exportHint': { en: 'The complete configuration document (JSON).', zh: '完整的配置文档（JSON）。' },
      'io.copy': { en: 'Copy', zh: '复制' },
      'io.copied': { en: 'Copied.', zh: '已复制。' },
      'io.download': { en: 'Download', zh: '下载' },
      'io.import': { en: 'Import', zh: '导入' },
      'io.importHint': { en: 'Paste a configuration document. Importing replaces every preset on this deployment.', zh: '粘贴一份配置文档。导入会覆盖本部署的全部预设。' },
      'io.imported': { en: 'Imported.', zh: '已导入。' },
      'io.invalidJson': { en: 'That is not valid JSON: {message}', zh: '这不是合法的 JSON：{message}' },
      'io.confirmImport': { en: 'Importing replaces the current configuration. Continue?', zh: '导入会覆盖现有配置，继续吗？' },
      'io.chooseFile': { en: 'Read a file', zh: '读取文件' },
      'io.readFailed': { en: 'Could not read that file.', zh: '读不到这个文件。' },
    }

    /** Flat `en` dictionary handed to the locale service. */
    const en = {}
    /** Flat `zh` dictionary handed to the locale service. */
    const zh = {}
    for (const key of Object.keys(COPY)) {
      en[key] = COPY[key].en
      zh[key] = COPY[key].zh
    }

    // ────────────────────────────────────────────────────────────────────────
    // Small utilities
    // ────────────────────────────────────────────────────────────────────────

    /** The UI language, used to pick a domain's `zh` or `en` label. */
    function prefersChinese() {
      try {
        const lang = String(document?.documentElement?.lang || navigator?.language || '').toLowerCase()
        return lang.startsWith('zh')
      } catch {
        return false
      }
    }

    /**
     * Read one localized pair from a config value.
     * @param value - `{ en, zh }`, a bare string, or anything else.
     * @param chinese - which member to prefer.
     * @param fallback - text when nothing usable is present.
     * @returns the text to render.
     */
    function localized(value, chinese, fallback) {
      if (typeof value === 'string' && value !== '') return value
      if (value !== null && typeof value === 'object') {
        const first = chinese ? value.zh : value.en
        const second = chinese ? value.en : value.zh
        if (typeof first === 'string' && first !== '') return first
        if (typeof second === 'string' && second !== '') return second
      }
      return fallback === undefined ? '' : fallback
    }

    /**
     * Normalize a raw label into a `{ en, zh }` pair with no empty member.
     * @param value - config value.
     * @param fallback - text for both members when nothing is usable.
     * @returns the pair.
     */
    function pair(value, fallback) {
      if (typeof value === 'string' && value.trim() !== '') return { en: value.trim(), zh: value.trim() }
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        const one = typeof value.en === 'string' && value.en.trim() !== '' ? value.en.trim() : ''
        const two = typeof value.zh === 'string' && value.zh.trim() !== '' ? value.zh.trim() : ''
        if (one !== '' || two !== '') return { en: one === '' ? two : one, zh: two === '' ? one : two }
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

    /** Split a textarea into one entry per line, dropping blanks and duplicates. */
    function lines(text) {
      return strings(String(text).split('\n'))
    }

    /** Append when missing. */
    function withValue(list, value) {
      return list.includes(value) ? list.slice() : list.concat([value])
    }

    /** Remove every occurrence. */
    function withoutValue(list, value) {
      return list.filter(item => item !== value)
    }

    /** Whether an abort error came back from `fetch`. */
    function isAbort(error) {
      return error !== null && error !== undefined && (error.name === 'AbortError' || error.code === 20)
    }

    /** A printable message for an error object, promise rejection, or anything. */
    function messageOf(error) {
      if (error === null || error === undefined) return ''
      if (typeof error === 'string') return error
      if (typeof error.message === 'string' && error.message !== '') return error.message
      if (typeof error.code === 'string' && error.code !== '') return error.code
      try {
        return JSON.stringify(error)
      } catch {
        return String(error)
      }
    }

    // ────────────────────────────────────────────────────────────────────────
    // HTTP
    // ────────────────────────────────────────────────────────────────────────

    const ABORTED = Object.freeze({ ok: false, aborted: true, error: { code: 'aborted', message: 'aborted' } })

    /**
     * One request, normalized.
     *
     * The Host answers `{ ok: true, value }` or `{ ok: false, error }`; a bare
     * JSON body is accepted as the value so the 0.2.0 routes keep working.
     * Never throws: every outcome is a result object.
     * @param path - same-origin path.
     * @param options - `{ method, body }`, optional.
     * @param signal - abort signal, optional.
     * @returns `{ ok: true, value }` or `{ ok: false, error: { code, message } }`.
     */
    async function requestJson(path, options, signal) {
      const settings = options === undefined || options === null ? {} : options
      const init = {
        method: settings.method === undefined ? 'GET' : settings.method,
        credentials: 'same-origin',
      }
      if (signal !== undefined && signal !== null) init.signal = signal
      if (settings.body !== undefined) {
        init.headers = { 'content-type': 'application/json' }
        init.body = JSON.stringify(settings.body)
      }
      let response
      try {
        response = await fetch(path, init)
      } catch (error) {
        if (isAbort(error)) return ABORTED
        return { ok: false, error: { code: 'network', message: messageOf(error) } }
      }
      let payload
      try {
        payload = await response.json()
      } catch {
        // A non-JSON body (an HTML error page, a proxy 502) is reported by status.
        payload = undefined
      }
      const record = payload !== null && typeof payload === 'object' ? payload : undefined
      if (record !== undefined && record.ok === true) return { ok: true, value: record.value }
      if (record !== undefined && record.ok === false) {
        return { ok: false, error: asError(record.error, response.status) }
      }
      if (!response.ok) {
        return {
          ok: false,
          error: { code: `http-${response.status}`, message: `HTTP ${response.status}`, status: response.status },
        }
      }
      return { ok: true, value: payload }
    }

    /**
     * @param error - the Host's `{ code, message }`, or anything.
     * @param status - the HTTP status, for messages that carry none.
     * @returns a printable error with a code and a status.
     */
    function asError(error, status) {
      const code = error !== null && error !== undefined && typeof error.code === 'string' ? error.code : `http-${status}`
      const message = error !== null && error !== undefined && typeof error.message === 'string' && error.message !== ''
        ? error.message
        : `HTTP ${status}`
      return { code, message, status, detail: error }
    }

    // ────────────────────────────────────────────────────────────────────────
    // Route helpers
    // ────────────────────────────────────────────────────────────────────────

    /**
     * This conversation's pill state.
     *
     * The contract route is `/context-domains/api/state`; while a Host still
     * runs the 0.2.0 route the pills fall back once on a 404 so an upgrade in
     * progress does not blank the row.
     * @param session - the slot's conversation id.
     * @returns the state object, or undefined.
     */
    async function readState(session) {
      const query = `?session=${encodeURIComponent(session)}`
      const primary = await requestJson(`${API}/state${query}`)
      if (primary.ok) return primary.value
      if (primary.error !== undefined && primary.error.status === 404) {
        const legacy = await requestJson(`${LEGACY_API}/state${query}`)
        if (legacy.ok) return legacy.value
      }
      return undefined
    }

    /**
     * Move one domain for this conversation on the Host.
     * @param session - the slot's conversation id.
     * @param domain - the domain id.
     * @param enabled - the desired visibility.
     * @returns the state after the call, or undefined.
     */
    async function writeState(session, domain, enabled) {
      const body = { session, domain, enabled }
      const primary = await requestJson(`${API}/session`, { method: 'POST', body })
      if (primary.ok) return primary.value
      if (primary.error !== undefined && primary.error.status === 404) {
        const legacy = await requestJson(`${LEGACY_API}/state`, { method: 'POST', body })
        if (legacy.ok) return legacy.value
      }
      return undefined
    }

    /**
     * Turn a `{ errors }` / `{ warnings }` payload into printable messages.
     * @param raw - the payload array, holding objects or strings.
     * @returns the non-empty messages.
     */
    function issuesOf(raw) {
      if (!Array.isArray(raw)) return []
      const out = []
      for (const item of raw) {
        if (typeof item === 'string') {
          if (item !== '') out.push(item)
          continue
        }
        if (item !== null && typeof item === 'object' && typeof item.message === 'string' && item.message !== '') {
          out.push(item.message)
        }
      }
      return out
    }

    /**
     * Ask the Host whether a candidate preset may be written.
     *
     * The Host owns the registry, so only it can tell a duplicate claim from a
     * legal one; the page asks right before every write. `ok: false` means the
     * validator itself is unavailable, which must not block the user forever.
     * @param preset - the complete preset that would be saved.
     * @returns `{ ok, errors, warnings, message }`.
     */
    async function validateCandidate(preset) {
      const result = await requestJson(`${API}/validate`, { method: 'POST', body: { preset } })
      if (!result.ok) {
        return { ok: false, errors: [], warnings: [], message: messageOf(result.error) }
      }
      const value = result.value !== null && typeof result.value === 'object' ? result.value : {}
      return { ok: true, errors: issuesOf(value.errors), warnings: issuesOf(value.warnings), message: '' }
    }

    // ────────────────────────────────────────────────────────────────────────
    // Configuration shapes (tolerant: the Host owns the truth, this only reads)
    // ────────────────────────────────────────────────────────────────────────

    /**
     * @param raw - one preset from `/export` or `/presets`.
     * @returns a preset with every field the UI reads.
     */
    function normalizePreset(raw) {
      const domains = Array.isArray(raw?.domains) ? raw.domains : []
      return {
        id: typeof raw?.id === 'string' ? raw.id : '',
        name: pair(raw?.name, typeof raw?.id === 'string' ? raw.id : ''),
        origin: raw?.origin === 'ai' ? 'ai' : 'manual',
        updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : '',
        domains: domains.map(normalizeDomain),
      }
    }

    /**
     * @param raw - one domain from a preset.
     * @returns a domain with every field the editor writes back.
     */
    function normalizeDomain(raw) {
      const rules = raw?.rules !== null && typeof raw?.rules === 'object' ? raw.rules : {}
      return {
        id: typeof raw?.id === 'string' ? raw.id : '',
        name: pair(raw?.name, typeof raw?.id === 'string' ? raw.id : ''),
        description: pair(raw?.description, ''),
        icon: typeof raw?.icon === 'string' ? raw.icon : '',
        rules: { prefixes: strings(rules.prefixes), names: strings(rules.names) },
        include: strings(raw?.include),
        exclude: strings(raw?.exclude),
        // Prompt sections shadowed while this domain is hidden.
        sections: strings(raw?.sections),
        defaultOn: raw?.defaultOn === true,
        order: Number.isFinite(raw?.order) ? raw.order : 0,
      }
    }

    /**
     * @param raw - the whole document.
     * @returns `{ activePresetId, presets }`.
     */
    function normalizeDocument(raw) {
      const presets = Array.isArray(raw?.presets) ? raw.presets.map(normalizePreset) : []
      const active = typeof raw?.activePresetId === 'string' ? raw.activePresetId : ''
      const known = presets.some(preset => preset.id === active)
      return { activePresetId: known ? active : (presets[0]?.id ?? ''), presets }
    }

    /**
     * @param raw - `/catalog` value.
     * @returns `{ tools, unassigned, domains }` with nothing undefined.
     */
    function normalizeCatalog(raw) {
      const tools = (Array.isArray(raw?.tools) ? raw.tools : [])
        .map(item => {
          if (typeof item === 'string') return { name: item, description: '' }
          // The Host serializes `[name, description]` pairs today; an object with
          // those two fields is accepted too so the read does not depend on one
          // wire spelling.
          if (Array.isArray(item)) {
            const pairName = typeof item[0] === 'string' ? item[0] : ''
            if (pairName === '') return undefined
            return { name: pairName, description: typeof item[1] === 'string' ? item[1] : '' }
          }
          if (item === null || typeof item !== 'object') return undefined
          const toolName = typeof item.name === 'string' ? item.name : ''
          if (toolName === '') return undefined
          return { name: toolName, description: typeof item.description === 'string' ? item.description : '' }
        })
        .filter(tool => tool !== undefined)
      const domains = (Array.isArray(raw?.domains) ? raw.domains : [])
        .map(item => {
          if (item === null || typeof item !== 'object') return undefined
          const id = typeof item.id === 'string' ? item.id : ''
          if (id === '') return undefined
          return { id, count: Number.isFinite(item.count) ? item.count : 0 }
        })
        .filter(item => item !== undefined)
      return { tools, unassigned: strings(raw?.unassigned), domains }
    }

    /** The preset in force, falling back to the first one. */
    function presetOf(doc, id) {
      if (doc === undefined) return undefined
      const found = doc.presets.find(preset => preset.id === id)
      return found !== undefined ? found : doc.presets[0]
    }

    /** Where a tool lands by rule alone (mirrors `lib/model.js#ruleMatches`). */
    function matchesRule(domain, tool) {
      if (domain.rules.names.includes(tool)) return true
      return domain.rules.prefixes.some(prefix => tool.startsWith(prefix))
    }

    /**
     * Whether one domain governs a tool, overrides included
     * (mirrors `lib/model.js#claims`: exclude > include > rules).
     */
    function claimsTool(domain, tool) {
      if (domain.exclude.includes(tool)) return false
      if (domain.include.includes(tool)) return true
      return matchesRule(domain, tool)
    }

    /**
     * Every domain claiming one tool, with the reason.
     * @param preset - the active preset.
     * @param tool - a tool name.
     * @returns `{ claimed, byRule, byInclude, byExclude }` domain id lists.
     */
    function toolOwners(preset, tool) {
      const byRule = []
      const byInclude = []
      const byExclude = []
      if (preset === undefined) return { claimed: [], byRule, byInclude, byExclude }
      for (const domain of preset.domains) {
        if (domain.exclude.includes(tool)) {
          byExclude.push(domain.id)
          continue
        }
        if (domain.include.includes(tool)) {
          byInclude.push(domain.id)
          continue
        }
        if (matchesRule(domain, tool)) byRule.push(domain.id)
      }
      return { claimed: byRule.concat(byInclude), byRule, byInclude, byExclude }
    }

    /**
     * How many tools of a list one domain governs.
     * @param domain - a domain (or an editor draft shaped like one).
     * @param tools - every tool name to test.
     * @returns the count.
     */
    function countClaims(domain, tools) {
      let total = 0
      for (const tool of tools) if (claimsTool(domain, tool)) total += 1
      return total
    }

    // ────────────────────────────────────────────────────────────────────────
    // Stylesheet. One `<style>` element, injected once, tokens only.
    // ────────────────────────────────────────────────────────────────────────

    const STYLE_ID = 'context-domains-client-styles'

    const CSS = [
      '.dcd-root{display:flex;flex-direction:column;gap:16px;max-width:880px;color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family);}',
      '.dcd-head{display:flex;flex-direction:column;gap:6px;}',
      '.dcd-title{margin:0;font-size:16px;font-weight:500;line-height:24px;}',
      '.dcd-intro{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-tertiary);}',
      '.dcd-banner{display:flex;align-items:flex-start;gap:10px;padding:8px 10px;border-radius:var(--dsw-radius-md);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);}',
      '.dcd-banner[data-kind="error"]{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);background:transparent;}',
      '.dcd-banner[data-kind="ok"]{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary);background:transparent;}',
      '.dcd-banner[data-kind="warn"]{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary);background:transparent;}',
      '.dcd-banner-text{flex:1 1 auto;min-width:0;white-space:pre-wrap;overflow-wrap:break-word;}',
      '.dcd-tabs{display:flex;flex-wrap:wrap;gap:4px;border-bottom:1px solid var(--dsw-alias-border-l1);}',
      '.dcd-tab{appearance:none;border:none;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;line-height:20px;padding:6px 10px;border-radius:var(--dsw-radius-sm);cursor:pointer;}',
      '.dcd-tab:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);}',
      '.dcd-tab[aria-selected="true"]{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-active);font-weight:500;}',
      '.dcd-panel{display:flex;flex-direction:column;gap:16px;}',
      // The UA sheet hides [hidden] with display:none, but the author-level
      // display: flex above outranks it, so every panel stayed rendered and
      // stacked. Switching tabs then looked like it did nothing.
      '.dcd-panel[hidden]{display:none;}',
      '.dcd-card{display:flex;flex-direction:column;gap:12px;padding:14px;border:1px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-settings-card-fill);}',
      '.dcd-card-title{margin:0;font-size:14px;font-weight:500;line-height:22px;}',
      '.dcd-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;}',
      '.dcd-col{display:flex;flex-direction:column;gap:8px;}',
      '.dcd-grow{flex:1 1 auto;min-width:0;}',
      '.dcd-muted{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;}',
      '.dcd-small{font-size:12px;line-height:18px;}',
      '.dcd-mono{font-family:var(--dsw-font-mono);font-size:12px;}',
      '.dcd-truncate{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.dcd-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;height:28px;padding:0 12px;border-radius:var(--dsw-radius-sm);border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:1;cursor:pointer;transition:background 120ms ease,border-color 120ms ease,color 120ms ease;}',
      '.dcd-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);}',
      '.dcd-btn:disabled{opacity:.45;cursor:not-allowed;}',
      '.dcd-btn-primary{border-color:transparent;background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground);}',
      '.dcd-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover);}',
      '.dcd-btn-danger{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);}',
      '.dcd-btn-danger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger);}',
      '.dcd-btn-ghost{border-color:transparent;color:var(--dsw-alias-label-secondary);}',
      '.dcd-btn-sm{height:24px;padding:0 8px;font-size:11px;}',
      '.dcd-input,.dcd-textarea,.dcd-select{box-sizing:border-box;width:100%;min-width:0;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:var(--dsw-specific-input-major);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;padding:5px 8px;}',
      '.dcd-input:hover,.dcd-textarea:hover,.dcd-select:hover{border-color:var(--dsw-alias-border-l3);}',
      '.dcd-textarea{resize:vertical;min-height:64px;font-family:var(--dsw-font-mono);font-size:12px;line-height:18px;}',
      '.dcd-field{display:flex;flex-direction:column;gap:4px;min-width:0;}',
      '.dcd-field-label{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);}',
      '.dcd-field-hint{font-size:11px;line-height:16px;color:var(--dsw-alias-label-caption);}',
      '.dcd-grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;}',
      '.dcd-grid4{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px;}',
      '.dcd-check{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);cursor:pointer;white-space:nowrap;}',
      '.dcd-check input{accent-color:var(--dsw-alias-brand-primary);margin:0;flex:none;}',
      '.dcd-badge{display:inline-flex;align-items:center;height:18px;padding:0 7px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);font-size:11px;line-height:1;color:var(--dsw-alias-label-tertiary);white-space:nowrap;}',
      '.dcd-badge[data-tone="active"]{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary);}',
      '.dcd-badge[data-tone="ai"]{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary);}',
      '.dcd-badge[data-tone="in"]{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary);}',
      '.dcd-badge[data-tone="out"]{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary);}',
      '.dcd-list{display:flex;flex-direction:column;gap:8px;margin:0;padding:0;list-style:none;}',
      '.dcd-domain{display:flex;align-items:center;gap:10px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);}',
      '.dcd-domain:hover{border-color:var(--dsw-alias-border-l3);}',
      '.dcd-domain[data-drop="true"]{border-color:var(--dsw-alias-border-selected);background:var(--dsw-alias-interactive-bg-hover);}',
      '.dcd-handle{cursor:grab;color:var(--dsw-alias-label-caption);user-select:none;font-size:12px;line-height:1;}',
      '.dcd-scroll{max-height:380px;overflow-y:auto;overscroll-behavior:contain;}',
      '.dcd-tool{display:flex;flex-direction:column;gap:2px;padding:5px 6px;border-radius:var(--dsw-radius-xs);border:1px solid transparent;}',
      '.dcd-tool:hover{background:var(--dsw-alias-interactive-bg-hover);}',
      '.dcd-tool[data-open="true"]{border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);}',
      '.dcd-tool-head{display:flex;align-items:center;gap:8px;min-width:0;}',
      '.dcd-tool-name{font-family:var(--dsw-font-mono);font-size:12px;line-height:18px;}',
      '.dcd-tool-desc{font-size:11px;line-height:16px;color:var(--dsw-alias-label-caption);}',
      '.dcd-override{display:flex;flex-direction:column;gap:4px;padding:8px 4px 4px;margin-top:4px;border-top:1px dashed var(--dsw-alias-border-l2);}',
      '.dcd-override-row{display:grid;grid-template-columns:minmax(90px,160px) auto auto;align-items:center;gap:10px;}',
      '.dcd-empty{padding:16px;text-align:center;color:var(--dsw-alias-label-tertiary);font-size:12px;border:1px dashed var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);}',
      '.dcd-sep{height:1px;background:var(--dsw-alias-border-l1);}',
      '.dcd-domain-card{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);}',
      '.dcd-preview-tools{display:flex;flex-wrap:wrap;gap:4px 10px;max-height:220px;overflow-y:auto;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);}',
      '.dcd-preview-tool{font-family:var(--dsw-font-mono);font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap;}',
      '.dcd-domain-card-title{font-size:13px;font-weight:500;line-height:20px;}',
      '.dcd-kv{display:flex;gap:8px;align-items:baseline;font-size:12px;line-height:18px;}',
      '.dcd-kv-key{color:var(--dsw-alias-label-tertiary);flex:none;min-width:72px;}',
      '.dcd-hover{display:inline-flex;align-items:center;gap:6px;border:none;background:transparent;padding:0;font:inherit;color:inherit;cursor:pointer;text-align:left;min-width:0;}',
      '.dcd-hover:hover .dcd-tool-name{color:var(--dsw-alias-link);}',
      '.dcd-focus:focus-visible,.dcd-btn:focus-visible,.dcd-tab:focus-visible,.dcd-input:focus-visible,.dcd-textarea:focus-visible,.dcd-select:focus-visible,.dcd-hover:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color);outline-offset:1px;}',
    ].join('')

    /**
     * Inject the stylesheet once. Kept out of `apply` so a failure here can
     * never take the pill row down with it.
     */
    function ensureStyles() {
      try {
        if (typeof document === 'undefined' || document.head === null || document.head === undefined) return
        if (document.getElementById(STYLE_ID) !== null) return
        const element = document.createElement('style')
        element.id = STYLE_ID
        element.textContent = CSS
        document.head.appendChild(element)
      } catch {
        // Unstyled is degraded but usable; the pill row is unaffected.
      }
    }

    /** Debounce a value, for search boxes. */
    function useDebounced(value, delay) {
      const [settled, setSettled] = react.useState(value)
      react.useEffect(() => {
        const timer = setTimeout(() => setSettled(value), delay)
        return () => clearTimeout(timer)
      }, [value, delay])
      return settled
    }

    /** Subscribe to nothing but keep a value in a ref for the latest render. */
    function useLatest(value) {
      const ref = react.useRef(value)
      ref.current = value
      return ref
    }

    // ────────────────────────────────────────────────────────────────────────
    // Pills (unchanged behaviour, contract state shape)
    // ────────────────────────────────────────────────────────────────────────

    /**
     * The card's text: what the domain is FOR — never its member list.
     * @param domain - one entry of the Host's `domains` array.
     * @param t - the bound translate function.
     * @param chinese - whether to render the Chinese copy.
     * @returns a multi-line string rendered with `white-space: pre-line`.
     */
    function tipText(domain, t, chinese) {
      const label = localized(domain.name, chinese, domain.id)
      const description = localized(domain.description, chinese, '')
      const total = Number.isFinite(domain.count) ? domain.count : 0
      const lines = [
        `${label} · ${total} ${t('count')} — ${domain.on === true ? t('onTitle') : t('offTitle')}`,
      ]
      // Purpose only. The header already carries how much the pill governs.
      if (description !== '') lines.push('', description)
      return lines.join('\n')
    }

    /**
     * Viewport-anchored geometry: the card sits just above the pill, grows
     * upwards, and never leaves the window on either side.
     * @param rect - the hovered pill's bounding box.
     * @returns fixed-position offsets and a clamped width.
     */
    function tipBox(rect) {
      const viewportWidth = Number(window.innerWidth) || 1024
      const viewportHeight = Number(window.innerHeight) || 768
      const width = Math.max(240, Math.min(TIP_WIDTH, viewportWidth - 2 * TIP_MARGIN))
      const left = Math.max(TIP_MARGIN, Math.min(rect.left, viewportWidth - width - TIP_MARGIN))
      const bottom = Math.max(TIP_MARGIN, viewportHeight - rect.top + TIP_GAP)
      return { width, left, bottom }
    }

    /**
     * The hover card. Rendered through a portal into `document.body` so the
     * composer seat's `will-change: transform` cannot capture its `fixed`
     * positioning or grow the transcript scroller.
     */
    function DomainTip(props) {
      return h(
        'div',
        {
          role: 'tooltip',
          style: {
            position: 'fixed',
            left: `${props.box.left}px`,
            bottom: `${props.box.bottom}px`,
            width: `${props.box.width}px`,
            maxWidth: 'calc(100vw - 16px)',
            // Without this the inline width is the CONTENT box, so the card
            // renders padding wider than the width `tipBox` clamped against and
            // pokes past the viewport's right edge.
            boxSizing: 'border-box',
            zIndex: 1000,
            pointerEvents: 'none',
            padding: '8px 10px',
            borderRadius: '8px',
            background: 'var(--dsw-alias-tooltip-bg)',
            color: 'var(--dsw-static-neutral-bluish-00)',
            boxShadow: 'var(--dsw-elevation-panel)',
            font: 'inherit',
            fontSize: '12px',
            lineHeight: 1.55,
            textAlign: 'left',
            // The whole card is one string: line breaks survive, long tool
            // names wrap, and there is no max-height to clip against.
            whiteSpace: 'pre-line',
            overflowWrap: 'break-word',
          },
        },
        props.text,
      )
    }

    /** One pill: a dot and a label, green when the domain is visible. */
    function DomainPill(props) {
      const t = props.t
      const domain = props.domain
      const live = props.live === true
      const host = react.useRef(null)
      const [tip, setTip] = react.useState(undefined)
      const chinese = prefersChinese()
      const label = localized(domain.name, chinese, domain.id)
      const total = Number.isFinite(domain.count) ? domain.count : 0
      const title = `${label} · ${total} ${t('count')} — ${domain.on === true ? t('onTitle') : t('offTitle')}`
        + (domain.on !== true && domain.hidden === false && total > 0 && live === true ? `\n⚠ ${t('notApplied')}` : '')

      // Measured on entry, not on render: the card must follow the pill when the
      // dock re-wraps or the window resizes between hovers.
      const open = () => {
        const node = host.current
        if (node === null || node === undefined) return
        try {
          setTip({ box: tipBox(node.getBoundingClientRect()), text: tipText(domain, t, chinese) })
        } catch {
          setTip(undefined)
        }
      }
      const close = () => setTip(undefined)

      const pill = h(
        'button',
        {
          type: 'button',
          onClick: () => props.onToggle(domain),
          disabled: props.busy === true,
          // The native tooltip carries the same text whenever the custom bubble
          // is not on screen — which is always, without a portal, and between
          // hovers with one. While the bubble shows, the title is dropped so the
          // browser cannot paint a second copy of it.
          ...(tip === undefined ? { title: tipText(domain, t, chinese) } : {}),
          'aria-pressed': domain.on === true,
          'aria-label': title,
          'data-context-domain': domain.id,
          'data-state': domain.on === true ? 'on' : 'off',
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: '5px',
            height: '22px',
            maxWidth: '100%',
            padding: '0 8px',
            borderRadius: '999px',
            border: `1px solid ${domain.on === true ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-border-l1)'}`,
            background: domain.on === true ? 'transparent' : 'var(--dsw-alias-bg-layer-1)',
            color: domain.on === true ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-label-secondary)',
            font: 'inherit',
            fontSize: '11px',
            lineHeight: 1,
            letterSpacing: '0.02em',
            cursor: props.busy === true ? 'progress' : 'pointer',
            opacity: props.busy === true ? 0.6 : 1,
            transition: 'color 120ms ease, border-color 120ms ease, background 120ms ease',
            userSelect: 'none',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
          },
        },
        h('span', {
          'aria-hidden': 'true',
          style: {
            width: '5px',
            height: '5px',
            borderRadius: '50%',
            flex: 'none',
            background: domain.on === true
              ? 'var(--dsw-alias-state-success-primary)'
              : 'var(--dsw-alias-state-idle-primary)',
          },
        }),
        h(
          'span',
          {
            style: {
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              minWidth: 0,
            },
          },
          (typeof domain.icon === 'string' && domain.icon !== '' ? `${domain.icon} ` : '') + label,
        ),
      )

      const card = tip !== undefined && createPortal !== undefined
        ? createPortal(h(DomainTip, { text: tip.text, box: tip.box }), document.body)
        : null

      return h(
        'span',
        {
          ref: host,
          onMouseEnter: open,
          onMouseLeave: close,
          onFocus: open,
          onBlur: close,
          style: { display: 'inline-flex', minWidth: 0, flex: '0 1 auto' },
        },
        pill,
        card,
      )
    }

    /**
     * The pill row itself.
     * @param props - `t` the bound translate function, `session` the slot's id.
     */
    function DomainPills(props) {
      const t = props.t
      const session = props.session
      const [state, setState] = react.useState(undefined)
      const [busy, setBusy] = react.useState(undefined)
      const [failed, setFailed] = react.useState(false)

      // Re-read whenever the pill row is moved to another conversation, and keep
      // it fresh afterwards: the pills have a second writer the client cannot
      // see — the `/domains` slash command changes the same positions inside this
      // process — so a single read on mount leaves the row showing the opposite
      // of what the command just did.
      react.useEffect(() => {
        let live = true
        setState(undefined)
        setFailed(false)
        setBusy(undefined)
        // A draft composer has no conversation id yet; asking for "undefined"
        // would render every pill as OFF, which is a lie about the defaults.
        if (typeof session !== 'string' || session === '') {
          return () => {
            live = false
          }
        }
        const pull = () => readState(session).then(next => {
          if (!live) return
          if (next !== undefined) {
            setState(next)
            // Clear a previous failure: with the row polling, one transient
            // error used to stick forever because `failed` renders a disabled
            // button and early-returns, so nothing could ever reach this branch.
            setFailed(false)
          } else {
            setFailed(true)
          }
        })
        pull()
        const onVisible = () => {
          if (document.visibilityState === 'visible') pull()
        }
        document.addEventListener('visibilitychange', onVisible)
        window.addEventListener('focus', pull)
        // The command path has no event to subscribe to, so poll while mounted;
        // /state is an in-process read, not a network round trip.
        const timer = setInterval(pull, 5000)
        return () => {
          live = false
          document.removeEventListener('visibilitychange', onVisible)
          window.removeEventListener('focus', pull)
          clearInterval(timer)
        }
      }, [session])

      const busyRef = useLatest(busy)

      const toggle = react.useCallback(
        async domain => {
          if (busyRef.current !== undefined) return
          setBusy(domain.id)
          setFailed(false)
          const next = await writeState(session, domain.id, domain.on !== true)
          if (next !== undefined) {
            setState(next)
            setFailed(false)
          } else setFailed(true)
          setBusy(undefined)
        },
        [busyRef, session],
      )

      if (failed) {
        return h(
          'button',
          {
            type: 'button',
            disabled: true,
            title: t('failed'),
            style: {
              height: '22px',
              padding: '0 9px',
              borderRadius: '999px',
              border: '1px solid var(--dsw-alias-state-error-primary)',
              background: 'transparent',
              color: 'var(--dsw-alias-state-error-primary)',
              font: 'inherit',
              fontSize: '11px',
              lineHeight: 1,
              cursor: 'not-allowed',
            },
          },
          t('unavailable'),
        )
      }

      // Nothing to offer until the Host answers.
      if (state === undefined) return null
      const domains = Array.isArray(state.domains) ? state.domains : []
      if (domains.length === 0) return null

      return h(
        'div',
        {
          // All twelve domains must fit: the row wraps instead of overflowing,
          // and each pill may shrink its own label.
          style: {
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: '6px',
            maxWidth: '100%',
            minWidth: 0,
            marginBottom: '2px',
          },
        },
        domains.map(domain =>
          h(DomainPill, {
            key: domain.id,
            t,
            domain,
            // "No agent here" is not "the deny list failed": a finished
            // subagent's tab has positions but nothing left to hide, so the
            // warning must not fire there.
            live: (state.agents ?? 0) > 0,
            busy: busy === domain.id,
            onToggle: toggle,
          }),
        ),
      )
    }

    // ────────────────────────────────────────────────────────────────────────
    // Settings atoms
    // ────────────────────────────────────────────────────────────────────────

    function Button(props) {
      const tone = props.tone === undefined ? '' : ` dcd-btn-${props.tone}`
      const small = props.small === true ? ' dcd-btn-sm' : ''
      return h(
        'button',
        {
          type: 'button',
          className: `dcd-btn${tone}${small}`,
          onClick: props.onClick,
          disabled: props.disabled === true,
          title: props.title === undefined ? undefined : props.title,
          'aria-label': props.ariaLabel === undefined ? undefined : props.ariaLabel,
        },
        props.label,
      )
    }

    function Check(props) {
      return h(
        'label',
        { className: 'dcd-check', title: props.title === undefined ? undefined : props.title },
        h('input', {
          type: 'checkbox',
          checked: props.checked === true,
          disabled: props.disabled === true,
          'aria-label': props.ariaLabel === undefined ? undefined : props.ariaLabel,
          onChange: event => props.onChange(event.target.checked),
        }),
        props.label === undefined || props.label === '' ? null : props.label,
      )
    }

    function Field(props) {
      return h(
        'div',
        { className: 'dcd-field' },
        h('span', { className: 'dcd-field-label' }, props.label),
        props.children,
        props.hint === undefined ? null : h('span', { className: 'dcd-field-hint' }, props.hint),
      )
    }

    function TextInput(props) {
      return h('input', {
        type: 'text',
        className: 'dcd-input',
        value: props.value,
        placeholder: props.placeholder,
        disabled: props.disabled === true,
        spellCheck: false,
        onChange: event => props.onChange(event.target.value),
      })
    }

    function TextArea(props) {
      return h('textarea', {
        className: 'dcd-textarea',
        value: props.value,
        rows: props.rows === undefined ? 4 : props.rows,
        placeholder: props.placeholder,
        disabled: props.disabled === true,
        spellCheck: false,
        onChange: event => props.onChange(event.target.value),
      })
    }

    function Select(props) {
      return h(
        'select',
        {
          className: 'dcd-select',
          value: props.value,
          disabled: props.disabled === true,
          onChange: event => props.onChange(event.target.value),
        },
        props.options.map(option => h('option', { key: option.value, value: option.value }, option.label)),
      )
    }

    function Badge(props) {
      return h('span', { className: 'dcd-badge', 'data-tone': props.tone === undefined ? undefined : props.tone }, props.label)
    }

    function Empty(props) {
      return h('div', { className: 'dcd-empty' }, props.text)
    }

    function Banner(props) {
      return h(
        'div',
        { className: 'dcd-banner', 'data-kind': props.kind, role: props.kind === 'error' ? 'alert' : 'status' },
        h('span', { className: 'dcd-banner-text' }, props.text),
        props.onDismiss === undefined
          ? null
          : h(Button, { label: props.dismissLabel, small: true, tone: 'ghost', onClick: props.onDismiss }),
      )
    }

    function Card(props) {
      return h(
        'section',
        { className: 'dcd-card' },
        props.title === undefined ? null : h('h3', { className: 'dcd-card-title' }, props.title),
        props.children,
      )
    }

    // ────────────────────────────────────────────────────────────────────────
    // Settings: presets
    // ────────────────────────────────────────────────────────────────────────

    function PresetRow(props) {
      const t = props.t
      const preset = props.preset
      const [confirming, setConfirming] = react.useState(false)
      const active = props.active === true
      const domainCount = preset.domains.length

      return h(
        'li',
        { className: 'dcd-domain' },
        h(
          'div',
          { className: 'dcd-grow', style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 } },
          h('span', { className: 'dcd-truncate' }, localized(preset.name, prefersChinese(), preset.id)),
          active ? h(Badge, { label: t('active'), tone: 'active' }) : null,
          preset.origin === 'ai' ? h(Badge, { label: t('presets.aiOrigin'), tone: 'ai' }) : null,
          h('span', { className: 'dcd-muted' }, `${domainCount} ${t('presets.domains')}`),
        ),
        h(
          'div',
          { className: 'dcd-row', style: { gap: '6px', flex: 'none' } },
          active
            ? null
            : h(Button, { label: t('activate'), small: true, onClick: () => props.onActivate(preset) }),
          h(Button, { label: t('rename'), small: true, onClick: () => props.onRename(preset) }),
          h(Button, { label: t('duplicate'), small: true, onClick: () => props.onDuplicate(preset) }),
          confirming
            ? h(Button, {
                label: t('confirmRemove'),
                small: true,
                tone: 'danger',
                disabled: props.canDelete !== true,
                onClick: () => {
                  setConfirming(false)
                  props.onDelete(preset)
                },
              })
            : h(Button, {
                label: t('remove'),
                small: true,
                tone: 'danger',
                disabled: props.canDelete !== true,
                title: props.canDelete === true ? undefined : t('presets.keepOne'),
                onClick: () => setConfirming(true),
              }),
        ),
      )
    }

    function NameForm(props) {
      const t = props.t
      const [enName, setEnName] = react.useState(props.initialEn === undefined ? '' : props.initialEn)
      const [zhName, setZhName] = react.useState(props.initialZh === undefined ? '' : props.initialZh)
      const submit = () => {
        const enText = enName.trim()
        const zhText = zhName.trim()
        if (enText === '' && zhText === '') {
          props.onError(t('presets.nameRequired'))
          return
        }
        props.onSubmit(pair({ en: enText === '' ? zhText : enText, zh: zhText === '' ? enText : zhText }, enText || zhText))
      }
      return h(
        'div',
        { className: 'dcd-card' },
        h('h3', { className: 'dcd-card-title' }, props.title),
        h(
          'div',
          { className: 'dcd-grid2' },
          h(Field, { label: t('presets.nameEn') }, h(TextInput, { value: enName, onChange: setEnName })),
          h(Field, { label: t('presets.nameZh') }, h(TextInput, { value: zhName, onChange: setZhName })),
        ),
        h(
          'div',
          { className: 'dcd-row' },
          h(Button, { label: props.submitLabel, tone: 'primary', onClick: submit, disabled: props.busy === true }),
          h(Button, { label: t('cancel'), onClick: props.onCancel }),
        ),
      )
    }

    function PresetsTab(props) {
      const t = props.t
      const doc = props.doc
      const [form, setForm] = react.useState(undefined)
      const [checking, setChecking] = react.useState(false)
      const [issues, setIssues] = react.useState({ errors: [], warnings: [] })
      const chinese = prefersChinese()

      if (doc === undefined) return null
      const presets = doc.presets

      const openCreate = () => setForm({ mode: 'create' })
      const openRename = preset => setForm({ mode: 'rename', preset })

      /**
       * Create a preset, but only after the Host has said the candidate is
       * legal. A brand-new preset has no domain yet, so this usually passes;
       * asking anyway keeps one rule for every write.
       */
      const createPreset = async name => {
        setIssues({ errors: [], warnings: [] })
        const candidate = { id: freshPresetId(name, presets.map(item => item.id)), name, domains: [] }
        setChecking(true)
        const check = await validateCandidate(candidate)
        setChecking(false)
        if (check.ok === true && check.errors.length > 0) {
          setIssues({ errors: check.errors, warnings: check.warnings })
          return
        }
        setForm(undefined)
        props.onOp({ op: 'create', id: candidate.id, name }, t('presets.created'))
        if (check.ok !== true) props.onNotice('warn', t('domains.validateSkipped', { message: check.message }))
        else if (check.warnings.length > 0) {
          props.onNotice('warn', `${t('domains.savedWithWarnings')} ${check.warnings.join(' · ')}`)
        }
      }

      return h(
        'div',
        { className: 'dcd-panel' },
        h('p', { className: 'dcd-intro' }, t('presets.intro')),
        issues.errors.length === 0 ? null : h(Banner, { kind: 'error', text: issues.errors.map(message => `• ${message}`).join('\n') }),
        issues.warnings.length === 0 ? null : h(Banner, { kind: 'warn', text: issues.warnings.map(message => `• ${message}`).join('\n') }),
        h(
          'div',
          { className: 'dcd-row' },
          h(Button, { label: t('presets.new'), tone: 'primary', onClick: openCreate }),
        ),
        form === undefined
          ? null
          : form.mode === 'create'
            ? h(NameForm, {
                t,
                title: t('presets.new'),
                submitLabel: t('create'),
                busy: props.busy === true || checking === true,
                onError: text => props.onNotice('error', text),
                onCancel: () => setForm(undefined),
                onSubmit: createPreset,
              })
            : h(NameForm, {
                t,
                title: `${t('rename')} · ${localized(form.preset.name, chinese, form.preset.id)}`,
                submitLabel: t('save'),
                busy: props.busy,
                initialEn: form.preset.name.en,
                initialZh: form.preset.name.zh,
                onError: text => props.onNotice('error', text),
                onCancel: () => setForm(undefined),
                onSubmit: name => {
                  setForm(undefined)
                  props.onOp({ op: 'rename', id: form.preset.id, name }, t('presets.renamed'))
                },
              }),
        presets.length === 0
          ? h(Empty, { text: t('presets.empty') })
          : h(
              'ul',
              { className: 'dcd-list' },
              presets.map(preset =>
                h(PresetRow, {
                  key: preset.id,
                  t,
                  preset,
                  active: preset.id === doc.activePresetId,
                  canDelete: presets.length > 1,
                  busy: props.busy,
                  onActivate: item => props.onOp({ op: 'activate', id: item.id }, t('presets.activated')),
                  onRename: openRename,
                  onDuplicate: item =>
                    props.onOp({ op: 'duplicate', id: item.id, name: pair(`${item.name.en} copy`, `${item.name.zh} 副本`) }, t('presets.duplicated')),
                  onDelete: item => props.onOp({ op: 'delete', id: item.id }, t('presets.deleted')),
                }),
              ),
            ),
        h('p', { className: 'dcd-muted' }, t('presets.createHint')),
      )
    }

    // ────────────────────────────────────────────────────────────────────────
    // Settings: domain editor
    // ────────────────────────────────────────────────────────────────────────

    /** Derive a valid domain key from free text. */
    function slugOf(text) {
      const slug = String(text).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
      return slug
    }

    /**
     * An id no existing preset uses.
     *
     * The Host derives a preset id from the body when one is missing, so a
     * second "new preset" would collide with the first; sending a unique id
     * keeps repeated creates and duplicates working.
     * @param label - the preset's `{ en, zh }` name.
     * @param taken - ids already in use.
     * @returns a fresh, valid id.
     */
    function freshPresetId(label, taken) {
      const base = slugOf(label.en === '' ? label.zh : label.en).slice(0, 56) || 'preset'
      const used = new Set(Array.isArray(taken) ? taken : [])
      if (!used.has(base)) return base
      for (let index = 2; index < 1000; index += 1) {
        const next = `${base}-${index}`
        if (!used.has(next)) return next
      }
      return `${base}-${Date.now().toString(36)}`
    }

    function DomainEditor(props) {
      const t = props.t
      const draft = props.draft
      const creating = props.mode === 'create'
      const [state, setState] = react.useState(draft)
      const [errors, setErrors] = react.useState([])
      const [warnings, setWarnings] = react.useState([])
      const [busy, setBusy] = react.useState(false)
      const alive = react.useRef(true)
      const tools = props.tools
      const preset = props.preset

      react.useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      const set = (key, value) => setState(previous => ({ ...previous, [key]: value }))

      const preview = {
        ...state,
        rules: { prefixes: lines(state.prefixesText), names: lines(state.namesText) },
        include: lines(state.includeText),
        exclude: lines(state.excludeText),
        sections: lines(state.sectionsText),
      }
      const matched = tools === undefined ? undefined : countClaims(preview, tools)

      const submit = async () => {
        const key = state.id.trim()
        if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(key)) {
          setErrors([t('domains.invalidId')])
          setWarnings([])
          return
        }
        if (preview.rules.prefixes.length === 0 && preview.rules.names.length === 0 && preview.include.length === 0) {
          setErrors([t('domains.needRule')])
          setWarnings([])
          return
        }
        const domain = {
          id: key,
          name: pair({ en: state.en.trim(), zh: state.zh.trim() }, key),
          description: pair({ en: state.descEn.trim(), zh: state.descZh.trim() }, ''),
          icon: state.icon.trim(),
          rules: preview.rules,
          include: preview.include,
          exclude: preview.exclude,
          sections: preview.sections,
          defaultOn: state.defaultOn,
        }
        setErrors([])
        setWarnings([])
        setBusy(true)
        // Validate the WHOLE preset, not just this domain: a new rule can clash
        // with a sibling domain, and only the Host's registry can tell.
        const candidate = {
          id: preset.id,
          name: preset.name,
          domains: creating
            ? preset.domains.concat([domain])
            : preset.domains.map(item => (item.id === domain.id ? domain : item)),
        }
        const check = await validateCandidate(candidate)
        if (!alive.current) return
        setBusy(false)
        if (check.ok !== true) {
          // No validator (older Host, or the route is down): save rather than
          // trapping the user, but say so.
          props.onNotice('warn', t('domains.validateSkipped', { message: check.message }))
        } else if (check.errors.length > 0) {
          setErrors(check.errors)
          setWarnings(check.warnings)
          return
        }
        props.onSubmit(domain, check.ok === true ? check.warnings : [])
      }

      const messageLines = messages => messages.map(message => `• ${message}`).join('\n')

      return h(
        Card,
        { title: creating ? t('domains.new') : `${t('edit')} · ${state.id}` },
        errors.length === 0 ? null : h(Banner, { kind: 'error', text: messageLines(errors) }),
        warnings.length === 0 ? null : h(Banner, { kind: 'warn', text: messageLines(warnings) }),
        props.error === undefined || props.error === '' ? null : h(Banner, { kind: 'error', text: props.error }),
        h(
          'div',
          { className: 'dcd-grid4' },
          h(
            Field,
            { label: t('domains.id'), hint: creating ? t('domains.idHint') : undefined },
            h(TextInput, {
              value: state.id,
              disabled: creating !== true,
              onChange: value => set('id', creating === true ? slugOf(value) : value),
            }),
          ),
          h(Field, { label: t('domains.nameEn') }, h(TextInput, { value: state.en, onChange: value => set('en', value) })),
          h(Field, { label: t('domains.nameZh') }, h(TextInput, { value: state.zh, onChange: value => set('zh', value) })),
          h(Field, { label: t('domains.icon'), hint: t('domains.iconHint') }, h(TextInput, { value: state.icon, onChange: value => set('icon', value) })),
        ),
        h(
          'div',
          { className: 'dcd-grid2' },
          h(Field, { label: t('domains.descEn') }, h(TextInput, { value: state.descEn, onChange: value => set('descEn', value) })),
          h(Field, { label: t('domains.descZh') }, h(TextInput, { value: state.descZh, onChange: value => set('descZh', value) })),
        ),
        h(
          'div',
          { className: 'dcd-grid2' },
          h(Field, { label: t('domains.prefixes') }, h(TextArea, { value: state.prefixesText, onChange: value => set('prefixesText', value) })),
          h(Field, { label: t('domains.names') }, h(TextArea, { value: state.namesText, onChange: value => set('namesText', value) })),
        ),
        h(
          'div',
          { className: 'dcd-grid2' },
          h(Field, { label: t('domains.include') }, h(TextArea, { value: state.includeText, rows: 3, onChange: value => set('includeText', value) })),
          h(Field, { label: t('domains.exclude') }, h(TextArea, { value: state.excludeText, rows: 3, onChange: value => set('excludeText', value) })),
        ),
        h(Field, { label: t('domains.sections'), hint: t('domains.sectionsHint') }, h(TextArea, {
          value: state.sectionsText,
          rows: 2,
          onChange: value => set('sectionsText', value),
        })),
        h(
          'div',
          { className: 'dcd-row' },
          h(Check, {
            checked: state.defaultOn,
            label: t('domains.defaultOn'),
            onChange: value => set('defaultOn', value),
          }),
          matched === undefined ? null : h('span', { className: 'dcd-muted' }, t('domains.match', { n: matched })),
        ),
        h(
          'div',
          { className: 'dcd-row' },
          h(Button, {
            label: busy ? t('saving') : t('save'),
            tone: 'primary',
            onClick: submit,
            disabled: busy === true || props.busy === true,
          }),
          h(Button, { label: t('cancel'), onClick: props.onCancel }),
          h('span', { className: 'dcd-muted' }, t('domains.toolsTabHint')),
        ),
      )
    }

    /** Turn a normalized domain into the editor's flat draft. */
    function draftOfDomain(domain) {
      return {
        id: domain.id,
        en: domain.name.en,
        zh: domain.name.zh,
        descEn: domain.description.en,
        descZh: domain.description.zh,
        icon: domain.icon,
        prefixesText: domain.rules.prefixes.join('\n'),
        namesText: domain.rules.names.join('\n'),
        includeText: domain.include.join('\n'),
        excludeText: domain.exclude.join('\n'),
        sectionsText: domain.sections.join('\n'),
        defaultOn: domain.defaultOn,
      }
    }

    function emptyDraft() {
      return {
        id: '',
        en: '',
        zh: '',
        descEn: '',
        descZh: '',
        icon: '',
        prefixesText: '',
        namesText: '',
        includeText: '',
        excludeText: '',
        sectionsText: '',
        defaultOn: false,
      }
    }

    function DomainsTab(props) {
      const t = props.t
      const preset = props.preset
      const [editor, setEditor] = react.useState(undefined)
      const [dropTarget, setDropTarget] = react.useState(undefined)
      const [confirming, setConfirming] = react.useState(undefined)
      const dragRef = react.useRef(undefined)
      const chinese = prefersChinese()

      if (preset === undefined) return h(Empty, { text: t('domains.noPreset') })

      const domains = preset.domains
      const tools = props.tools
      // A document rebuilt from `/presets` summaries has no rules, so writing it
      // back would erase every domain's matcher. Display only in that case.
      const readOnly = props.partial === true

      const reorder = (fromId, toId) => {
        if (fromId === undefined || toId === undefined || fromId === toId) return
        const ids = domains.map(domain => domain.id)
        const from = ids.indexOf(fromId)
        const to = ids.indexOf(toId)
        if (from < 0 || to < 0) return
        ids.splice(to, 0, ids.splice(from, 1)[0])
        props.onReorder(ids)
      }

      const moveBy = (domainId, delta) => {
        const ids = domains.map(domain => domain.id)
        const at = ids.indexOf(domainId)
        const next = at + delta
        if (at < 0 || next < 0 || next >= ids.length) return
        ids.splice(next, 0, ids.splice(at, 1)[0])
        props.onReorder(ids)
      }

      const submitEditor = (domain, warnings) => {
        const creating = editor.mode === 'create'
        setEditor(undefined)
        props.onSaveDomain(creating ? 'create' : 'update', domain, warnings)
      }

      return h(
        'div',
        { className: 'dcd-panel' },
        h('p', { className: 'dcd-intro' }, t('domains.intro')),
        readOnly ? h(Banner, { kind: 'warn', text: t('domains.partial') }) : null,
        h(
          'div',
          { className: 'dcd-row' },
          readOnly
            ? null
            : h(Button, {
                label: t('domains.new'),
                tone: 'primary',
                onClick: () => setEditor({ mode: 'create', draft: emptyDraft() }),
              }),
          h('span', { className: 'dcd-muted' }, `${domains.length} ${t('presets.domains')}`),
        ),
        editor === undefined || readOnly
          ? null
          : h(DomainEditor, {
              t,
              mode: editor.mode,
              draft: editor.draft,
              preset,
              tools,
              busy: props.busy,
              error: props.editorError,
              onSubmit: submitEditor,
              onCancel: () => setEditor(undefined),
              onNotice: props.onNotice,
            }),
        domains.length === 0
          ? h(Empty, { text: t('domains.empty') })
          : h(
              'ul',
              { className: 'dcd-list' },
              domains.map((domain, index) =>
                h(
                  'li',
                  {
                    key: domain.id,
                    className: 'dcd-domain',
                    'data-drop': dropTarget === domain.id ? 'true' : undefined,
                    draggable: readOnly !== true,
                    onDragStart: event => {
                      dragRef.current = domain.id
                      try {
                        event.dataTransfer.setData('text/plain', domain.id)
                        event.dataTransfer.effectAllowed = 'move'
                      } catch {
                        // A drag source that cannot set data still reorders by drop target.
                      }
                    },
                    onDragOver: event => {
                      event.preventDefault()
                      if (dropTarget !== domain.id) setDropTarget(domain.id)
                    },
                    onDragLeave: () => setDropTarget(undefined),
                    onDrop: event => {
                      event.preventDefault()
                      setDropTarget(undefined)
                      reorder(dragRef.current, domain.id)
                      dragRef.current = undefined
                    },
                    onDragEnd: () => {
                      setDropTarget(undefined)
                      dragRef.current = undefined
                    },
                  },
                  readOnly ? null : h('span', { className: 'dcd-handle', 'aria-hidden': 'true', title: t('domains.drag') }, '⠿'),
                  h(
                    'div',
                    { className: 'dcd-grow', style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 } },
                      h('span', { className: 'dcd-truncate' }, (domain.icon === '' ? '' : `${domain.icon} `) + localized(domain.name, chinese, domain.id)),
                      h('span', { className: 'dcd-mono dcd-muted' }, domain.id),
                      domain.defaultOn ? h(Badge, { label: t('domains.defaultOn') }) : null,
                    ),
                    h(
                      'span',
                      { className: 'dcd-muted dcd-truncate' },
                      `${tools === undefined ? '' : `${t('domains.members', { n: countClaims(domain, tools) })} · `}${domain.rules.prefixes.length} ${t('domains.prefixShort')} · ${domain.rules.names.length} ${t('domains.nameShort')}${domain.sections.length === 0 ? '' : ` · ${domain.sections.length} ${t('domains.sectionShort')}`}`,
                    ),
                  ),
                  readOnly
                    ? null
                    : h(
                        'div',
                        { className: 'dcd-row', style: { gap: '4px', flex: 'none' } },
                        h(Button, {
                          label: '↑',
                          small: true,
                          tone: 'ghost',
                          ariaLabel: t('domains.moveUp'),
                          title: t('domains.moveUp'),
                          disabled: index === 0,
                          onClick: () => moveBy(domain.id, -1),
                        }),
                        h(Button, {
                          label: '↓',
                          small: true,
                          tone: 'ghost',
                          ariaLabel: t('domains.moveDown'),
                          title: t('domains.moveDown'),
                          disabled: index === domains.length - 1,
                          onClick: () => moveBy(domain.id, 1),
                        }),
                        h(Button, {
                          label: t('edit'),
                          small: true,
                          onClick: () => setEditor({ mode: 'edit', draft: draftOfDomain(domain) }),
                        }),
                        confirming === domain.id
                          ? h(Button, {
                              label: t('confirmRemove'),
                              small: true,
                              tone: 'danger',
                              onClick: () => {
                                setConfirming(undefined)
                                props.onDeleteDomain(domain)
                              },
                            })
                          : h(Button, {
                              label: t('remove'),
                              small: true,
                              tone: 'danger',
                              onClick: () => setConfirming(domain.id),
                            }),
                      ),
                ),
              ),
            ),
      )
    }

    // ────────────────────────────────────────────────────────────────────────
    // Settings: tools (search, overrides, selection)
    // ────────────────────────────────────────────────────────────────────────

    function ToolsTab(props) {
      const t = props.t
      const catalog = props.catalog
      const preset = props.preset
      const [query, setQuery] = react.useState('')
      const [filter, setFilter] = react.useState('all')
      const [expanded, setExpanded] = react.useState(undefined)
      const [limit, setLimit] = react.useState(TOOL_PAGE)
      const debounced = useDebounced(query, SEARCH_DELAY)
      const selection = props.selection
      const chinese = prefersChinese()

      if (catalog === undefined) return h(Empty, { text: t('tools.catalogMissing') })

      const tools = catalog.tools
      const unassigned = new Set(catalog.unassigned)
      const needle = debounced.trim().toLowerCase()

      const filtered = tools.filter(tool => {
        if (filter === 'unassigned' && !unassigned.has(tool.name)) return false
        if (filter !== 'all' && filter !== 'unassigned') {
          const domain = preset === undefined ? undefined : preset.domains.find(item => item.id === filter)
          if (domain === undefined || !claimsTool(domain, tool.name)) return false
        }
        if (needle === '') return true
        return tool.name.toLowerCase().includes(needle) || tool.description.toLowerCase().includes(needle)
      })

      const shown = filtered.slice(0, limit)
      const domainOptions = [{ value: 'all', label: t('tools.filterAll') }, { value: 'unassigned', label: t('tools.filterUnassigned') }]
        .concat(preset === undefined
          ? []
          : preset.domains.map(domain => ({ value: domain.id, label: localized(domain.name, chinese, domain.id) })))

      const toggleSelection = name => {
        props.setSelection(previous =>
          previous.includes(name) ? previous.filter(item => item !== name) : previous.concat([name]),
        )
      }

      return h(
        'div',
        { className: 'dcd-panel' },
        h('p', { className: 'dcd-intro' }, t('tools.intro')),
        h(
          'div',
          { className: 'dcd-row' },
          h(
            'div',
            { className: 'dcd-grow' },
            h(TextInput, { value: query, placeholder: t('tools.search'), onChange: value => { setQuery(value); setLimit(TOOL_PAGE) } }),
          ),
          h(
            'div',
            { style: { flex: '0 0 auto', minWidth: '160px' } },
            h(Select, {
              value: filter,
              options: domainOptions,
              onChange: value => { setFilter(value); setLimit(TOOL_PAGE) },
            }),
          ),
        ),
        h(
          'div',
          { className: 'dcd-row' },
          h('span', { className: 'dcd-muted' }, t('tools.tally', { shown: shown.length, total: filtered.length })),
          catalog.unassigned.length === 0
            ? null
            : h(Badge, { label: `${catalog.unassigned.length} ${t('tools.flagged')}`, tone: 'out' }),
          selection.length === 0
            ? null
            : h(Badge, { label: t('tools.selected', { n: selection.length }), tone: 'ai' }),
          selection.length === 0
            ? null
            : h(Button, {
                label: t('tools.selectNone'),
                small: true,
                tone: 'ghost',
                onClick: () => props.setSelection([]),
              }),
          selection.length === 0
            ? null
            : h(Button, {
                label: t('tools.classify'),
                small: true,
                onClick: () => props.onClassify(selection),
              }),
        ),
        shown.length === 0
          ? h(Empty, { text: t('tools.noMatch') })
          : h(
              'div',
              { className: 'dcd-card dcd-scroll' },
              shown.map(tool => {
                const owners = toolOwners(preset, tool.name)
                const open = expanded === tool.name
                const selected = selection.includes(tool.name)
                return h(
                  'div',
                  { key: tool.name, className: 'dcd-tool', 'data-open': open ? 'true' : undefined },
                  h(
                    'div',
                    { className: 'dcd-tool-head' },
                    h(Check, {
                      checked: selected,
                      label: '',
                      ariaLabel: t('tools.select', { name: tool.name }),
                      onChange: () => toggleSelection(tool.name),
                    }),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dcd-hover dcd-grow',
                        onClick: () => setExpanded(open ? undefined : tool.name),
                        'aria-expanded': open,
                      },
                      h('span', { className: 'dcd-tool-name dcd-truncate' }, tool.name),
                    ),
                    h(
                      'div',
                      { style: { display: 'flex', gap: '4px', flex: 'none', alignItems: 'center' } },
                      owners.byInclude.map(id => h(Badge, { key: `in-${id}`, label: `+${id}`, tone: 'in' })),
                      owners.byRule.map(id => h(Badge, { key: `rule-${id}`, label: id })),
                      owners.byExclude.map(id => h(Badge, { key: `out-${id}`, label: `-${id}`, tone: 'out' })),
                      owners.claimed.length === 0 ? h(Badge, { label: t('tools.unassigned'), tone: 'out' }) : null,
                    ),
                  ),
                  tool.description === '' ? null : h('span', { className: 'dcd-tool-desc dcd-truncate' }, tool.description),
                  open
                    ? h(
                        'div',
                        { className: 'dcd-override' },
                        h('span', { className: 'dcd-muted' }, t('tools.overrideHint')),
                        preset === undefined
                          ? null
                          : preset.domains.map(domain =>
                              h(
                                'div',
                                { key: domain.id, className: 'dcd-override-row' },
                                h('span', { className: 'dcd-truncate' }, localized(domain.name, chinese, domain.id)),
                                h(Check, {
                                  checked: domain.include.includes(tool.name),
                                  label: t('tools.include'),
                                  disabled: props.busy === true,
                                  onChange: value => props.onOverride(tool.name, domain.id, 'include', value),
                                }),
                                h(Check, {
                                  checked: domain.exclude.includes(tool.name),
                                  label: t('tools.exclude'),
                                  disabled: props.busy === true,
                                  onChange: value => props.onOverride(tool.name, domain.id, 'exclude', value),
                                }),
                              ),
                            ),
                      )
                    : null,
                )
              }),
            ),
        filtered.length > shown.length
          ? h(
              'div',
              { className: 'dcd-row' },
              h(Button, { label: t('tools.more'), onClick: () => setLimit(limit + TOOL_PAGE) }),
              h('span', { className: 'dcd-muted' }, t('tools.tally', { shown: shown.length, total: filtered.length })),
            )
          : null,
      )
    }

    // ────────────────────────────────────────────────────────────────────────
    // Settings: AI
    // ────────────────────────────────────────────────────────────────────────

    function SuggestionsList(props) {
      const t = props.t
      const chinese = prefersChinese()
      const preset = props.preset
      const [chosen, setChosen] = react.useState(undefined)

      const domainOptions = preset === undefined
        ? []
        : preset.domains.map(domain => ({ value: domain.id, label: localized(domain.name, chinese, domain.id) }))

      return h(
        'div',
        { className: 'dcd-col' },
        props.suggestions.map(item => {
          const known = preset !== undefined && preset.domains.some(domain => domain.id === item.domain)
          const target = chosen !== undefined && chosen[item.tool] !== undefined ? chosen[item.tool] : item.domain
          return h(
            'div',
            { key: item.tool, className: 'dcd-domain-card' },
            h(
              'div',
              { className: 'dcd-row' },
              h('span', { className: 'dcd-tool-name dcd-grow dcd-truncate' }, item.tool),
              known
                ? h(
                    'div',
                    { style: { flex: '0 0 200px' } },
                    h(Select, {
                      value: target,
                      options: domainOptions,
                      onChange: value => setChosen({ ...(chosen === undefined ? {} : chosen), [item.tool]: value }),
                    }),
                  )
                : h(Badge, { label: t('ai.unknownDomain', { id: item.domain }), tone: 'out' }),
            ),
            item.reason === '' ? null : h('span', { className: 'dcd-muted' }, `${t('ai.reason')}: ${item.reason}`),
            known
              ? h(
                  'div',
                  { className: 'dcd-row' },
                  h(Button, {
                    label: t('apply'),
                    small: true,
                    onClick: () => props.onApply([{ tool: item.tool, domain: target }]),
                  }),
                )
              : null,
          )
        }),
      )
    }

    function AiTab(props) {
      const t = props.t
      const preset = props.preset
      const [instruction, setInstruction] = react.useState('')
      const [feedback, setFeedback] = react.useState('')
      const [phase, setPhase] = react.useState('idle')
      const [candidate, setCandidate] = react.useState(undefined)
      const [note, setNote] = react.useState('')
      const [error, setError] = react.useState('')
      // What the Host said about the candidate: its own `/ai/preset` answer
      // already carries `errors` / `warnings`, and a save re-asks `/validate`.
      const [issues, setIssues] = react.useState({ errors: [], warnings: [] })
      const [saveBusy, setSaveBusy] = react.useState(false)
      // Which candidate domains have their tool list open, and which one the
      // in-place editor is showing. Both are preview-only state: nothing here
      // reaches the Host until the candidate is saved as a preset.
      const [expanded, setExpanded] = react.useState(() => new Set())
      const [editing, setEditing] = react.useState(undefined)
      /** The candidate domain the in-place editor is showing, when editing one. */
      const editingDomain = editing === undefined || editing === 'new' || candidate === undefined
        ? undefined
        : candidate.domains.find(item => item.id === editing)
      const [classifyPhase, setClassifyPhase] = react.useState('idle')
      const [suggestions, setSuggestions] = react.useState([])
      const [classifyError, setClassifyError] = react.useState('')
      const [presetName, setPresetName] = react.useState('')
      const controller = react.useRef(undefined)
      const alive = react.useRef(true)

      react.useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
          // Closing the panel or leaving the tab stops the model immediately.
          if (controller.current !== undefined) controller.current.abort()
        }
      }, [])

      /** Run one AI request with an abortable controller. */
      const run = async (path, body) => {
        if (controller.current !== undefined) controller.current.abort()
        const next = new AbortController()
        controller.current = next
        return requestJson(path, { method: 'POST', body }, next.signal)
      }

      /** Open or close one candidate domain's tool list. */
      const toggleExpanded = id => setExpanded(previous => {
        const next = new Set(previous)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })

      /**
       * Write one domain back into the candidate.
       *
       * A candidate is a proposal, not a saved preset, so editing it must not
       * touch the Host: the change has to live in local state until the user
       * chooses "save". Appending covers the added-a-domain case.
       */
      const upsertCandidateDomain = domain => setCandidate(previous => {
        if (previous === undefined) return previous
        const exists = previous.domains.some(item => item.id === domain.id)
        return {
          ...previous,
          domains: exists
            ? previous.domains.map(item => (item.id === domain.id ? domain : item))
            : previous.domains.concat([domain]),
        }
      })

      /** Drop one candidate domain. */
      const removeCandidateDomain = id => setCandidate(previous => (
        previous === undefined
          ? previous
          : { ...previous, domains: previous.domains.filter(item => item.id !== id) }
      ))

      const generate = async (text, current) => {
        if (text.trim() === '') {
          setError(t('ai.instructionRequired'))
          return
        }
        setError('')
        setIssues({ errors: [], warnings: [] })
        setPhase('working')
        const body = { instruction: text.trim() }
        if (current !== undefined) body.currentPreset = current
        const result = await run(`${API}/ai/preset`, body)
        if (!alive.current) return
        if (result.aborted === true) {
          setPhase(current === undefined ? 'idle' : 'preview')
          return
        }
        if (!result.ok) {
          setPhase(current === undefined ? 'idle' : 'preview')
          setError(t('ai.failed', { message: messageOf(result.error) }))
          return
        }
        const value = result.value === null || typeof result.value !== 'object' ? {} : result.value
        const next = normalizePreset(value.preset === undefined ? {} : value.preset)
        setCandidate(next)
        setNote(typeof value.note === 'string' ? value.note : '')
        setIssues({ errors: issuesOf(value.errors), warnings: issuesOf(value.warnings) })
        setPresetName(next.name.en === next.id ? '' : next.name.en)
        setPhase('preview')
      }

      const classify = async tools => {
        setClassifyError('')
        setSuggestions([])
        setClassifyPhase('working')
        const result = await run(`${API}/ai/classify`, { tools })
        if (!alive.current) return
        if (result.aborted === true) {
          setClassifyPhase('idle')
          return
        }
        if (!result.ok) {
          setClassifyPhase('idle')
          setClassifyError(t('ai.failed', { message: messageOf(result.error) }))
          return
        }
        const value = result.value === null || typeof result.value !== 'object' ? {} : result.value
        const items = Array.isArray(value.suggestions) ? value.suggestions : []
        const cleaned = items
          .map(item => {
            if (item === null || typeof item !== 'object') return undefined
            const tool = typeof item.tool === 'string' ? item.tool : ''
            const domain = typeof item.domain === 'string' ? item.domain : ''
            if (tool === '' || domain === '') return undefined
            return { tool, domain, reason: typeof item.reason === 'string' ? item.reason : '' }
          })
          .filter(item => item !== undefined)
        setSuggestions(cleaned)
        setClassifyPhase('done')
      }

      const stop = () => {
        if (controller.current !== undefined) controller.current.abort()
      }

      const save = async activate => {
        if (candidate === undefined) return
        const name = pair(presetName.trim() === '' ? candidate.name.en : presetName.trim(), candidate.name.zh)
        // Re-ask the live registry: the candidate may have been generated against
        // a different tool set, and the Host rejects a conflicting preset.
        setSaveBusy(true)
        const check = await validateCandidate({ id: candidate.id, name, domains: candidate.domains })
        if (!alive.current) return
        setSaveBusy(false)
        if (check.ok === true && check.errors.length > 0) {
          setIssues({ errors: check.errors, warnings: check.warnings })
          setPhase('preview')
          return
        }
        setIssues({ errors: [], warnings: [] })
        const ids = props.presetIds === undefined ? [] : props.presetIds
        const created = await props.onPresetOp(
          { op: 'create', id: freshPresetId(name, ids), name, domains: candidate.domains },
          activate === true ? t('ai.savedActive') : t('ai.saved'),
        )
        if (created === undefined) return
        if (check.ok === true && check.warnings.length > 0) {
          props.onNotice('warn', `${t('domains.savedWithWarnings')} ${check.warnings.join(' · ')}`)
        }
        if (activate === true && created.id !== undefined) {
          await props.onPresetOp({ op: 'activate', id: created.id }, t('ai.savedActive'))
        }
        setPhase('idle')
        setCandidate(undefined)
      }

      const unmatched = (() => {
        if (candidate === undefined || props.tools === undefined) return undefined
        let total = 0
        for (const tool of props.tools) if (toolOwners(candidate, tool).claimed.length === 0) total += 1
        return total
      })()

      return h(
        'div',
        { className: 'dcd-panel' },
        h('p', { className: 'dcd-intro' }, t('ai.intro')),
        h(
          Card,
          { title: t('ai.generateTitle') },
          h(
            Field,
            { label: t('ai.instruction') },
            h(TextArea, {
              value: instruction,
              rows: 3,
              placeholder: t('ai.instructionPlaceholder'),
              onChange: setInstruction,
              disabled: phase === 'working',
            }),
          ),
          h(
            'div',
            { className: 'dcd-row' },
            phase === 'working'
              ? h(Button, { label: t('stop'), tone: 'ghost', onClick: stop })
              : h(Button, {
                  label: t('ai.generate'),
                  tone: 'primary',
                  disabled: instruction.trim() === '',
                  onClick: () => generate(instruction, undefined),
                }),
            phase === 'working' ? h('span', { className: 'dcd-muted' }, t('ai.working')) : null,
          ),
          error === '' ? null : h(Banner, { kind: 'error', text: error }),
          candidate === undefined || phase === 'idle'
            ? null
            : h(
                'div',
                { className: 'dcd-col' },
                h('div', { className: 'dcd-sep' }),
                h(
                  'div',
                  { className: 'dcd-row' },
                  h('h4', { className: 'dcd-card-title', style: { margin: 0 } }, t('ai.candidate')),
                  h('span', { className: 'dcd-domain-card-title' }, localized(candidate.name, prefersChinese(), candidate.id)),
                  h(Badge, { label: t('ai.candidateDomains', { n: candidate.domains.length }), tone: 'ai' }),
                  unmatched === undefined || unmatched === 0
                    ? null
                    : h(Badge, { label: t('ai.unmatched', { n: unmatched }), tone: 'out' }),
                ),
                note === '' ? null : h('p', { className: 'dcd-muted' }, `${t('ai.note')}: ${note}`),
                issues.errors.length === 0
                  ? null
                  : h(Banner, {
                      kind: 'error',
                      text: `${t('ai.conflicts')}\n${issues.errors.map(message => `• ${message}`).join('\n')}`,
                    }),
                issues.warnings.length === 0
                  ? null
                  : h(Banner, {
                      kind: 'warn',
                      text: `${t('ai.warnings')}\n${issues.warnings.map(message => `• ${message}`).join('\n')}`,
                    }),
                candidate.domains.length === 0
                  ? h(Banner, { kind: 'warn', text: t('ai.emptyDomains') })
                  : h(
                      'div',
                      { className: 'dcd-col' },
                      h('p', { className: 'dcd-muted', style: { margin: 0 } }, t('ai.previewEdits')),
                      props.tools === undefined
                        ? h(Banner, { kind: 'warn', text: t('ai.noToolsHint') })
                        : null,
                      candidate.domains.map(domain => {
                        // Which live tools this candidate domain would actually
                        // govern — the whole point of the preview, and the only
                        // way to see that a rule is dead before saving it.
                        const matched = props.tools === undefined
                          ? undefined
                          : props.tools.filter(tool => claimsTool(domain, tool)).sort()
                        const open = expanded.has(domain.id)
                        return h(
                          'div',
                          { key: domain.id, className: 'dcd-domain-card' },
                          h(
                            'div',
                            { className: 'dcd-row' },
                            h('span', { className: 'dcd-domain-card-title' }, localized(domain.name, prefersChinese(), domain.id)),
                            h('span', { className: 'dcd-mono dcd-muted' }, domain.id),
                            matched === undefined
                              ? null
                              : h(Button, {
                                  label: open
                                    ? t('ai.hideTools', { n: matched.length })
                                    : t('ai.toolsOf', { n: matched.length }),
                                  tone: matched.length === 0 ? 'danger' : 'ghost',
                                  small: true,
                                  onClick: () => toggleExpanded(domain.id),
                                }),
                            h(Button, {
                              label: t('edit'),
                              tone: 'ghost',
                              small: true,
                              onClick: () => setEditing(domain.id),
                            }),
                            h(Button, {
                              label: t('remove'),
                              tone: 'ghost',
                              small: true,
                              onClick: () => removeCandidateDomain(domain.id),
                            }),
                          ),
                          h('span', { className: 'dcd-muted' }, localized(domain.description, prefersChinese(), '')),
                          h(
                            'span',
                            { className: 'dcd-muted dcd-mono dcd-truncate' },
                            `${domain.rules.prefixes.join(' ') || '—'} | ${domain.rules.names.length}`,
                          ),
                          matched !== undefined && matched.length === 0
                            ? h(Banner, { kind: 'warn', text: t('ai.domainEmpty') })
                            : null,
                          open && matched !== undefined && matched.length > 0
                            ? h(
                                'div',
                                { className: 'dcd-preview-tools' },
                                matched.map(tool => h('code', { key: tool, className: 'dcd-preview-tool' }, tool)),
                              )
                            : null,
                        )
                      }),
                      h(Button, {
                        label: t('ai.addDomain'),
                        tone: 'ghost',
                        onClick: () => setEditing('new'),
                      }),
                    ),
                editing === undefined || candidate === undefined || (editing !== 'new' && editingDomain === undefined)
                  ? null
                  : h(DomainEditor, {
                      t,
                      mode: editing === 'new' ? 'create' : 'edit',
                      draft: editing === 'new' ? emptyDraft() : draftOfDomain(editingDomain),
                      // Validating against the CANDIDATE's own domains is the
                      // point: a re-drawn rule has to be checked against its
                      // siblings here, not against the saved preset.
                      preset: { id: candidate.id, name: candidate.name, domains: candidate.domains },
                      tools: props.tools,
                      busy: false,
                      error: '',
                      onSubmit: domain => {
                        // The editor feeds the candidate only; "save" is the
                        // single place that writes a preset.
                        upsertCandidateDomain(domain)
                        setEditing(undefined)
                      },
                      onCancel: () => setEditing(undefined),
                      onNotice: props.onNotice,
                    }),
                h(
                  Field,
                  { label: t('ai.feedback') },
                  h(TextArea, {
                    value: feedback,
                    rows: 2,
                    placeholder: t('ai.feedbackPlaceholder'),
                    onChange: setFeedback,
                    disabled: phase === 'working',
                  }),
                ),
                h(
                  'div',
                  { className: 'dcd-row' },
                  h(Button, {
                    label: t('ai.refine'),
                    disabled: feedback.trim() === '' || phase === 'working',
                    onClick: () => generate(feedback, candidate),
                  }),
                  phase === 'working'
                    ? h(Button, { label: t('stop'), tone: 'ghost', onClick: stop })
                    : null,
                ),
                h('div', { className: 'dcd-sep' }),
                h(
                  Field,
                  { label: t('presets.nameEn') },
                  h(TextInput, { value: presetName, onChange: setPresetName, placeholder: candidate.name.en }),
                ),
                h(
                  'div',
                  { className: 'dcd-row' },
                  h(Button, {
                    label: saveBusy ? t('saving') : t('ai.saveAs'),
                    tone: 'primary',
                    onClick: () => save(false),
                    disabled: phase === 'working' || saveBusy === true,
                  }),
                  h(Button, {
                    label: t('ai.saveActivate'),
                    onClick: () => save(true),
                    disabled: phase === 'working' || saveBusy === true,
                  }),
                ),
              ),
        ),
        h(
          Card,
          { title: t('ai.classifyTitle') },
          props.selection.length === 0
            ? h('p', { className: 'dcd-muted' }, t('ai.classifyEmpty'))
            : h(
                'div',
                { className: 'dcd-col' },
                h(
                  'div',
                  { className: 'dcd-row' },
                  h(Badge, { label: t('tools.selected', { n: props.selection.length }), tone: 'ai' }),
                  classifyPhase === 'working'
                    ? h(Button, { label: t('stop'), tone: 'ghost', onClick: stop })
                    : h(Button, { label: t('ai.classifyRun'), tone: 'primary', onClick: () => classify(props.selection) }),
                  classifyPhase === 'working' ? h('span', { className: 'dcd-muted' }, t('ai.classifyWorking')) : null,
                ),
                h(
                  'div',
                  { style: { display: 'flex', flexWrap: 'wrap', gap: '4px' } },
                  props.selection.slice(0, 40).map(toolName => h(Badge, { key: toolName, label: toolName })),
                  props.selection.length > 40 ? h(Badge, { label: `+${props.selection.length - 40}` }) : null,
                ),
              ),
          classifyError === '' ? null : h(Banner, { kind: 'error', text: classifyError }),
          suggestions.length === 0
            ? null
            : h(
                'div',
                { className: 'dcd-col' },
                h(
                  'div',
                  { className: 'dcd-row' },
                  h('h4', { className: 'dcd-card-title', style: { margin: 0 } }, t('ai.suggestion')),
                  h(Button, { label: t('ai.applyAll'), small: true, onClick: () => props.onApply(suggestions) }),
                ),
                h(SuggestionsList, {
                  t,
                  preset,
                  suggestions,
                  onApply: pairs => props.onApply(pairs),
                }),
              ),
          classifyPhase === 'done' && suggestions.length === 0 && classifyError === ''
            ? h(Empty, { text: t('ai.noSuggestion') })
            : null,
        ),
      )
    }

    // ────────────────────────────────────────────────────────────────────────
    // Settings: import / export
    // ────────────────────────────────────────────────────────────────────────

    function IoTab(props) {
      const t = props.t
      const [exported, setExported] = react.useState(undefined)
      const [exportError, setExportError] = react.useState('')
      const [importText, setImportText] = react.useState('')
      const [importError, setImportError] = react.useState('')
      const alive = react.useRef(true)
      // The read-only textarea, for the clipboard fallback: selecting it is the
      // only copy path when the async clipboard API is unavailable.
      const area = react.useRef(null)

      const loadExport = react.useCallback(async () => {
        const result = await requestJson(`${API}/export`)
        if (!alive.current) return
        if (!result.ok) {
          // The document already in memory is the same document, so fall back to
          // it rather than showing nothing.
          setExportError(messageOf(result.error))
          setExported(JSON.stringify(props.doc, null, 2))
          return
        }
        setExportError('')
        setExported(JSON.stringify(result.value, null, 2))
      }, [props.doc])

      react.useEffect(() => {
        alive.current = true
        loadExport()
        return () => {
          alive.current = false
        }
      }, [loadExport])

      const copy = async () => {
        const text = exported === undefined ? '' : exported
        try {
          await navigator.clipboard.writeText(text)
          props.onNotice('ok', t('io.copied'))
        } catch {
          const node = area.current
          if (node !== null && node !== undefined) {
            node.focus()
            node.select()
            try {
              document.execCommand('copy')
              props.onNotice('ok', t('io.copied'))
            } catch {
              props.onNotice('error', t('io.readFailed'))
            }
          }
        }
      }

      const download = () => {
        try {
          const blob = new Blob([exported === undefined ? '' : exported], { type: 'application/json' })
          const url = URL.createObjectURL(blob)
          const anchor = document.createElement('a')
          anchor.href = url
          anchor.download = 'context-domains.json'
          anchor.click()
          URL.revokeObjectURL(url)
        } catch (error) {
          props.onNotice('error', messageOf(error))
        }
      }

      const readFile = event => {
        const file = event.target.files === null || event.target.files === undefined ? undefined : event.target.files[0]
        if (file === undefined) return
        const reader = new FileReader()
        reader.onload = () => setImportText(String(reader.result === null ? '' : reader.result))
        reader.onerror = () => props.onNotice('error', t('io.readFailed'))
        reader.readAsText(file)
      }

      const runImport = async () => {
        setImportError('')
        if (!window.confirm(t('io.confirmImport'))) return
        let configuration
        try {
          configuration = JSON.parse(importText)
        } catch (error) {
          setImportError(t('io.invalidJson', { message: messageOf(error) }))
          return
        }
        props.onImport(configuration)
      }

      return h(
        'div',
        { className: 'dcd-panel' },
        h('p', { className: 'dcd-intro' }, t('io.intro')),
        h(
          Card,
          { title: t('io.export') },
          h('p', { className: 'dcd-muted' }, t('io.exportHint')),
          exportError === '' ? null : h(Banner, { kind: 'warn', text: exportError, dismissLabel: t('dismiss'), onDismiss: () => setExportError('') }),
          h('textarea', {
            ref: area,
            className: 'dcd-textarea',
            value: exported === undefined ? '' : exported,
            rows: 10,
            readOnly: true,
            spellCheck: false,
          }),
          h(
            'div',
            { className: 'dcd-row' },
            h(Button, { label: t('io.copy'), onClick: copy, disabled: exported === undefined }),
            h(Button, { label: t('io.download'), onClick: download, disabled: exported === undefined }),
            h(Button, { label: t('refresh'), tone: 'ghost', onClick: loadExport }),
          ),
        ),
        h(
          Card,
          { title: t('io.import') },
          h('p', { className: 'dcd-muted' }, t('io.importHint')),
          h('textarea', {
            className: 'dcd-textarea',
            value: importText,
            rows: 10,
            spellCheck: false,
            onChange: event => setImportText(event.target.value),
          }),
          importError === '' ? null : h(Banner, { kind: 'error', text: importError }),
          h(
            'div',
            { className: 'dcd-row' },
            h('label', { className: 'dcd-btn' }, t('io.chooseFile'), h('input', {
              type: 'file',
              accept: '.json,application/json',
              style: { display: 'none' },
              onChange: readFile,
            })),
            h(Button, { label: t('io.import'), tone: 'primary', disabled: importText.trim() === '', onClick: runImport }),
          ),
        ),
      )
    }

    // ────────────────────────────────────────────────────────────────────────
    // Settings: the section itself
    // ────────────────────────────────────────────────────────────────────────

    const TABS = ['presets', 'domains', 'tools', 'ai', 'io']

    function SettingsSection(props) {
      const t = props.t
      const [doc, setDoc] = react.useState(undefined)
      const [catalog, setCatalog] = react.useState(undefined)
      const [partial, setPartial] = react.useState(false)
      const [phase, setPhase] = react.useState('loading')
      const [error, setError] = react.useState('')
      const [notice, setNotice] = react.useState(undefined)
      const [busy, setBusy] = react.useState(false)
      const [tab, setTab] = react.useState('presets')
      const [visited, setVisited] = react.useState(['presets'])
      const [selection, setSelection] = react.useState([])
      const [editorError, setEditorError] = react.useState('')
      const alive = react.useRef(true)
      const generation = react.useRef(0)
      const hasDocument = react.useRef(false)

      const preset = doc === undefined ? undefined : presetOf(doc, doc.activePresetId)

      const onNotice = react.useCallback((kind, text) => {
        if (text === undefined || text === '') setNotice(undefined)
        else setNotice({ kind, text })
      }, [])

      const load = react.useCallback(async () => {
        const token = generation.current + 1
        generation.current = token
        const document = await readDocument()
        if (!alive.current || generation.current !== token) return
        if (document.error !== undefined) {
          // A reload that fails keeps the document already on screen and only
          // reports the failure; a first load has nothing to keep.
          if (hasDocument.current === true) onNotice('error', t('loadFailed'))
          else {
            setPhase('failed')
            setError(t('loadFailed'))
          }
          return
        }
        const catalogue = await readCatalogue(document.doc.activePresetId)
        if (!alive.current || generation.current !== token) return
        hasDocument.current = true
        setDoc(document.doc)
        setCatalog(catalogue)
        setPartial(document.partial === true)
        setError('')
        setPhase('ready')
      }, [t, onNotice])

      react.useEffect(() => {
        alive.current = true
        ensureStyles()
        load()
        return () => {
          alive.current = false
          generation.current += 1
        }
      }, [load])

      react.useEffect(() => {
        setVisited(previous => (previous.includes(tab) ? previous : previous.concat([tab])))
      }, [tab])

      /** POST one route, then resync. Reports failures through the banner. */
      const mutate = async (path, body, doneLabel) => {
        setBusy(true)
        setEditorError('')
        const result = await requestJson(path, { method: 'POST', body })
        if (!alive.current) return result
        if (!result.ok) {
          setBusy(false)
          onNotice('error', messageOf(result.error))
          return result
        }
        await load()
        if (!alive.current) return result
        setBusy(false)
        if (doneLabel !== undefined) onNotice('ok', doneLabel)
        return result
      }

      const onPresetOp = async (body, doneLabel) => {
        const ids = doc === undefined ? [] : doc.presets.map(item => item.id)
        const payload = { ...body }
        // `create` and `duplicate` must not inherit an id the Host already owns.
        if (payload.op === 'create' && (typeof payload.id !== 'string' || payload.id === '')) {
          payload.id = freshPresetId(payload.name === undefined ? { en: '', zh: '' } : payload.name, ids)
        }
        if (payload.op === 'duplicate' && (typeof payload.newId !== 'string' || payload.newId === '')) {
          payload.newId = freshPresetId(payload.name === undefined ? { en: '', zh: '' } : payload.name, ids)
        }
        const result = await mutate(`${API}/presets`, payload, doneLabel)
        if (!result.ok) return undefined
        const value = result.value === null || typeof result.value !== 'object' ? undefined : result.value
        if (value === undefined) return {}
        const presets = Array.isArray(value.presets) ? value.presets.map(normalizePreset) : []
        // The answer carries the new list; the created preset is the one that was
        // not in the document this call started from.
        const previous = new Set(ids)
        const created = presets.find(item => !previous.has(item.id))
        return created === undefined ? {} : created
      }

      const onReorder = ids => {
        if (preset === undefined) return
        mutate(`${API}/presets`, { op: 'reorderDomains', id: preset.id, ids }, t('domains.reordered'))
      }

      const onSaveDomain = (mode, domain, warnings) => {
        if (preset === undefined) return
        const body = mode === 'create'
          ? { op: 'create', presetId: preset.id, domain }
          : { op: 'update', presetId: preset.id, domainId: domain.id, domain }
        const doneLabel = mode === 'create' ? t('domains.created') : t('domains.saved')
        mutate(`${API}/domains`, body, undefined)
          .then(result => {
            if (result.ok !== true) {
              if (result.error !== undefined) setEditorError(messageOf(result.error))
              return
            }
            // The validator's warnings are advisory: the write landed, but the
            // user should still see what it said.
            if (Array.isArray(warnings) && warnings.length > 0) {
              onNotice('warn', `${t('domains.savedWithWarnings')} ${warnings.join(' · ')}`)
            } else {
              onNotice('ok', doneLabel)
            }
          })
      }

      const onDeleteDomain = domain => {
        if (preset === undefined) return
        mutate(`${API}/domains`, { op: 'delete', presetId: preset.id, domainId: domain.id }, t('domains.deleted'))
      }

      /**
       * Flip one include/exclude flag for one (tool, domain) pair.
       *
       * Force-including a tool also excludes it from every other domain that
       * would claim it, so the write cannot be rejected as a duplicate claim:
       * those carve-outs are sent first, the target domain last.
       */
      const onOverride = async (tool, domainId, kind, on) => {
        if (preset === undefined) return
        const targets = []
        const carve = []
        for (const domain of preset.domains) {
          let include = domain.include.slice()
          let exclude = domain.exclude.slice()
          let touched = false
          if (domain.id === domainId) {
            if (kind === 'include') {
              include = on ? withValue(include, tool) : withoutValue(include, tool)
              if (on) exclude = withoutValue(exclude, tool)
              touched = true
            } else {
              exclude = on ? withValue(exclude, tool) : withoutValue(exclude, tool)
              if (on) include = withoutValue(include, tool)
              touched = true
            }
          } else if (kind === 'include' && on === true && claimsTool(domain, tool)) {
            include = withoutValue(include, tool)
            exclude = withValue(exclude, tool)
            touched = true
          }
          if (!touched) continue
          const next = { ...domain, include, exclude }
          if (domain.id === domainId) targets.push(next)
          else carve.push(next)
        }
        setBusy(true)
        for (const domain of carve.concat(targets)) {
          const result = await requestJson(`${API}/domains`, {
            method: 'POST',
            body: { op: 'update', presetId: preset.id, domainId: domain.id, domain },
          })
          if (!alive.current) return
          if (!result.ok) {
            setBusy(false)
            onNotice('error', messageOf(result.error))
            await load()
            return
          }
        }
        await load()
        if (!alive.current) return
        setBusy(false)
        onNotice('ok', t('tools.saved'))
      }

      /** Apply AI classification: force-include each tool in its domain. */
      const onApplySuggestions = async pairs => {
        if (preset === undefined || pairs.length === 0) return
        setBusy(true)
        // One write for the whole preset. Applying per domain used to be a
        // partial, doomed sequence: the first write still left the tool claimed
        // by its previous domain, the Host rejected it as a conflict, and the
        // earlier domains had already been written.
        const next = {
          ...preset,
          domains: preset.domains.map(item => ({
            ...item,
            include: item.include.slice(),
            exclude: item.exclude.slice(),
          })),
        }
        for (const pairItem of pairs) {
          const target = next.domains.find(item => item.id === pairItem.domain)
          if (target === undefined) continue
          // Hand the tool over: whoever claims it now must let go, or the save
          // is a conflict. A hand-written exclusion on the target is dropped.
          for (const other of next.domains) {
            if (other.id === target.id) continue
            other.include = withoutValue(other.include, pairItem.tool)
            if (claimsTool(other, pairItem.tool)) {
              other.exclude = withValue(other.exclude, pairItem.tool)
            }
          }
          target.include = withValue(target.include, pairItem.tool)
          target.exclude = withoutValue(target.exclude, pairItem.tool)
        }
        // A domain kept alive only by hand-added tools would vanish: with its
        // last include handed to another domain it has no rule and no include,
        // and normalizeDomain drops such a domain silently — name, description,
        // icon and sections with it. Refuse the whole move instead.
        const wouldVanish = next.domains.filter(item => (
          item.rules.prefixes.length === 0
          && item.rules.names.length === 0
          && item.include.length === 0
        ))
        if (wouldVanish.length > 0) {
          setBusy(false)
          onNotice('error', t('ai.wouldDrop', { ids: wouldVanish.map(item => item.id).join(', ') }))
          return
        }
        const result = await requestJson(`${API}/presets`, {
          method: 'POST',
          body: { op: 'update', preset: next },
        })
        if (!alive.current) return
        await load()
        if (!alive.current) return
        setBusy(false)
        if (!result.ok) {
          onNotice('error', messageOf(result.error))
          return
        }
        onNotice('ok', t('ai.applied', { n: pairs.length }))
      }

      const onImport = async configuration => {
        await mutate(`${API}/import`, { document: configuration }, t('io.imported'))
      }

      const tabLabel = id => t(`tab.${id}`)

      const body = () => {
        if (phase === 'loading' && doc === undefined) {
          return h(Empty, { text: t('loading') })
        }
        if (phase === 'failed' && doc === undefined) {
          return h(
            'div',
            { className: 'dcd-col' },
            h(Banner, { kind: 'error', text: error === '' ? t('loadFailed') : error }),
            h(Button, { label: t('retry'), onClick: () => load() }),
          )
        }
        return TABS.filter(id => visited.includes(id)).map(id =>
          h(
            'div',
            { key: id, role: 'tabpanel', hidden: id !== tab, className: 'dcd-panel' },
            id === 'presets'
              ? h(PresetsTab, {
                  t,
                  doc,
                  busy,
                  onOp: onPresetOp,
                  onNotice,
                })
              : null,
            id === 'domains'
              ? h(DomainsTab, {
                  t,
                  preset,
                  busy,
                  partial,
                  tools: catalog === undefined ? undefined : catalog.tools.map(tool => tool.name),
                  editorError,
                  onReorder,
                  onSaveDomain,
                  onDeleteDomain,
                  onNotice,
                })
              : null,
            id === 'tools'
              ? h(ToolsTab, {
                  t,
                  catalog,
                  preset,
                  busy,
                  selection,
                  setSelection,
                  onOverride,
                  onClassify: () => setTab('ai'),
                })
              : null,
            id === 'ai'
              ? h(AiTab, {
                  t,
                  preset,
                  selection,
                  tools: catalog === undefined ? undefined : catalog.tools.map(tool => tool.name),
                  presetIds: doc === undefined ? [] : doc.presets.map(item => item.id),
                  onPresetOp,
                  onApply: onApplySuggestions,
                  onNotice,
                })
              : null,
            id === 'io'
              ? h(IoTab, { t, doc, onNotice, onImport })
              : null,
          ),
        )
      }

      return h(
        'div',
        { className: 'dcd-root' },
        h(
          'header',
          { className: 'dcd-head' },
          h('h2', { className: 'dcd-title' }, t('title')),
          h('p', { className: 'dcd-intro' }, t('intro')),
        ),
        notice === undefined
          ? null
          : h(Banner, {
              kind: notice.kind,
              text: notice.text,
              dismissLabel: t('dismiss'),
              onDismiss: () => setNotice(undefined),
            }),
        doc === undefined
          ? null
          : h(
              'div',
              { className: 'dcd-tabs', role: 'tablist' },
              TABS.map(id =>
                h(
                  'button',
                  {
                    key: id,
                    type: 'button',
                    role: 'tab',
                    className: 'dcd-tab',
                    'aria-selected': tab === id,
                    onClick: () => setTab(id),
                  },
                  tabLabel(id),
                ),
              ),
            ),
        body(),
        h(
          'div',
          { className: 'dcd-row', style: { justifyContent: 'flex-end' } },
          h(Button, { label: t('reload'), small: true, tone: 'ghost', disabled: busy, onClick: () => load() }),
        ),
      )
    }

    // ────────────────────────────────────────────────────────────────────────
    // Host data (settings)
    // ────────────────────────────────────────────────────────────────────────

    /**
     * The complete configuration document.
     *
     * `/export` is the only route that carries each domain's rules, so it is
     * the primary read; `/presets` is the fallback for a Host that answers one
     * route and not the other.
     * @returns `{ doc }` or `{ error }`.
     */
    async function readDocument() {
      const exported = await requestJson(`${API}/export`)
      if (exported.ok && exported.value !== null && typeof exported.value === 'object' && Array.isArray(exported.value.presets)) {
        return { doc: normalizeDocument(exported.value) }
      }
      const presets = await requestJson(`${API}/presets`)
      if (presets.ok && presets.value !== null && typeof presets.value === 'object' && Array.isArray(presets.value.presets)) {
        return {
          doc: normalizeDocument({ activePresetId: presets.value.activePresetId, presets: presets.value.presets }),
          // Summaries omit each domain's rules, so a document rebuilt from them
          // can be displayed but must never be written back.
          partial: true,
        }
      }
      return { error: exported.ok ? (presets.error ?? { code: 'unavailable', message: 'no document' }) : exported.error }
    }

    /**
     * The tool registry, as the Host sees it for one preset.
     * @param presetId - the preset to bucket.
     * @returns the normalized catalogue, or undefined.
     */
    async function readCatalogue(presetId) {
      const query = typeof presetId === 'string' && presetId !== '' ? `?preset=${encodeURIComponent(presetId)}` : ''
      const result = await requestJson(`${API}/catalog${query}`)
      if (!result.ok) return undefined
      return normalizeCatalog(result.value)
    }

    // ────────────────────────────────────────────────────────────────────────
    // apply
    // ────────────────────────────────────────────────────────────────────────

    /**
     * Bind the locale pair, falling back to the English copy if the service is
     * missing (so the UI never renders raw keys).
     * @param ctx - plugin context.
     * @returns the translate function.
     */
    function bindLocale(ctx) {
      try {
        const bound = ctx.locale.bind(NS)
        if (typeof bound === 'function') return bound
      } catch {
        // A locale service without `bind` still leaves a usable fallback below.
      }
      return (key, params) => {
        const template = COPY[key] === undefined ? key : COPY[key].en
        if (params === undefined) return template
        return String(template).replace(/\{(\w+)\}/g, (match, token) =>
          params[token] === undefined ? match : String(params[token]),
        )
      }
    }

    /** The pill row, in the composer dock. */
    function installPills(ctx, t) {
      const slots = ctx.slots
      if (slots === null || slots === undefined) return
      if (typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
      const Entry = props => h(DomainPills, { t, session: props.sessionId })
      slots.inject('conversation.composer.dock', () =>
        slots.register(
          {
            name: 'conversation.composer.dock',
            id: 'context-domains',
            order: 100,
            label: () => t('pillRowLabel'),
          },
          Entry,
        ),
      )
    }

    /**
     * The settings section.
     *
     * Registration goes through `slots.inject`: a bare register into an
     * undeclared slot throws, and a shell without `settings.section` must leave
     * the pills untouched instead of failing the plugin.
     */
    function installSettings(ctx, t) {
      const slots = ctx.slots
      if (slots === null || slots === undefined) return
      if (typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
      const SettingsEntry = () => h(SettingsSection, { t })
      try {
        slots.inject('settings.section', () => {
          try {
            return slots.register(
              {
                name: 'settings.section',
                id: 'context-domains',
                order: SECTION_ORDER,
                label: () => t('nav'),
              },
              SettingsEntry,
            )
          } catch (error) {
            // An older shell without this slot: the pills keep working and the
            // settings entry simply does not exist.
            console.warn('[context-domains] settings section unavailable:', error)
            return () => {}
          }
        })
      } catch (error) {
        console.warn('[context-domains] settings section injection failed:', error)
      }
    }

    function apply(ctx) {
      try {
        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'context-domains: dictionaries')
      } catch {
        // Without dictionaries the English fallback below still renders.
      }
      const t = bindLocale(ctx)
      installPills(ctx, t)
      installSettings(ctx, t)
    }

    return { name, inject, apply }
  },
})
