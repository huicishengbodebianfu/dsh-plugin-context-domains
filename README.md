# dsh-context-domains

Per-conversation **tool domain pills** for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), plus a settings page that owns the domain definitions themselves.

A *domain* is a named group of tools. Each domain is one pill under the composer: click it to hide or show that whole group in the current conversation. Hiding a domain removes its tool schemas from the model context **without unloading the plugin or MCP server that owns them** — so nothing restarts, and nothing has to reconnect.

```text
┌──────────────────────────────────────────────────────────┐
│  ● 办公(250)  ○ 逆向(207)  ○ 浏览器(48)  ○ 安卓(21) …  │   ← click to toggle
└──────────────────────────────────────────────────────────┘
```

## Why

An MCP server can contribute 250 tool schemas that are irrelevant to the conversation in front of you. Loading them costs context on every request. Uninstalling the plugin to avoid that costs the setup time. This plugin makes the trade per conversation and live.

## Features

- **Pills per conversation** — the on/off state is remembered per session.
- **Subagents get their own scope** — a child never inherits the parent's pill positions; the main agent can declare what it starts with (see below).
- **Settings page** — *Settings → Tool domains*: create, edit, reorder and delete domains; edit rules; override single tools; toggle each domain's default; browse unassigned tools; import/export.
- **Presets** — a preset is one complete set of domains. Keep several (e.g. "coding", "reverse engineering", "office work") and switch the whole set in one click. Exactly one preset is active.
- **Rules + manual overrides** — a domain claims tools by prefix or exact name, and you can still force one tool in or out by hand. **An override always beats a rule**, in both directions.
- **Conflict validation** — if two domains would claim the same tool, the save is refused and every conflicting tool is listed. A tool therefore never belongs to two pills, where it would only disappear when *both* were off.
- **AI assistance** (optional) — describe the grouping you want in natural language and get a whole preset to review, revise and save; or select some tools and ask which domain they belong to. Uses the model already configured in DSH.
- **Hover cards** — what a domain is for, how many tools it governs, and its current state.

## Install

The plugin is a DSH profile package. Add it to a profile's `package.json`:

```json
{
  "dependencies": {
    "dsh-context-domains": "file:E:/path/to/dsh-context-domains"
  },
  "dsh": {
    "profile": {
      "bundles": ["…", "dsh-context-domains"]
    }
  }
}
```

Then install and restart DSH. The bundle inserts its own host row (`cordis.patch.yml`), so no manual row is required.

Requirements: DSH `0.2.3-alpha.4` or a build that still exposes `ctx.tools.names(scope).restrictable`. On an older host the plugin logs a warning and renders the pills without hiding anything — see *Compatibility*.

## Configuration

The row is configurable in the profile's patch layer. The most useful keys:

```yaml
- id: context-domains
  config:
    defaultEnabled: true      # default for domains that do not state their own
    domains:                  # SEED ONLY — see below
      - id: office
        en: Office
        zh: 办公
        default: false
        prefixes: ['mcp__wps-office__']
        sections: ['mcp:wps-office']
```

`domains` here is a **seed**, used only when the plugin has never run. On first start it is migrated into the plugin's own config file and from then on the settings page is authoritative. Editing this list later has no effect. (This is deliberate: two writers to one setting is how configurations get lost.)

Per-domain fields: `id`, `en`/`zh`, `desc`/`descEn`, `prefixes`, `names`, `except`, `sections`, `default`.

## Usage

- **Pills** — click to toggle for the current conversation. Green dot = visible, grey = hidden.
- **Slash command** — `/domains`, `/domains off office`, `/domains on cua`, `/domains toggle android`, `/domains status`.
- **Settings page** — *Settings → Tool domains*.

## Subagents

A subagent does **not** inherit the parent conversation's pill positions. Those positions describe the parent's own conversation, and a child that silently loses a domain it needs fails in a way nothing on screen explains.

By default a child starts from the preset defaults (each domain's `defaultOn`). The main agent can declare something narrower with the `subagent_domains` tool before delegating:

| Call | Effect |
|---|---|
| `subagent_domains()` | List the domain ids and any rule already pending |
| `subagent_domains({ visible: ['rea','frida'] })` | The next subagent sees only those domains; everything else is hidden |
| `subagent_domains({ visible: [...], scope: 'all' })` | Every subagent created afterwards, until cleared |
| `subagent_domains({ clear: true })` | Back to the preset defaults |

A rule belongs to the agent that declared it, so a sibling conversation is unaffected. Toggling pills in the parent never rewrites a child that has already started, and a rule declared for one child does not leak into the next unless `scope: 'all'` is given.

### Data files

| Path | Contents |
|---|---|
| `$DSH_HOME/context-domains/config.json` | Presets, domains, rules. Written only when you edit configuration. |
| `$DSH_HOME/context-domains.json` | Per-conversation pill positions. Written on every click. |

Kept separate on purpose: pill clicks are frequent, configuration edits are not.

## How it works

Two independent mechanisms, because the two travel different paths:

1. **Tools.** `agent.ctx.tools.restrict({ deny })` filters what that agent scope inherits from the global layer. The model-facing schema list is rebuilt from that view on every assembly. Disposing the restriction restores the exact previous state.
2. **Prompt sections.** A domain may name sections (`mcp:<server>`). Registering a same-named scoped section whose text is `''` shadows the global one for that agent only; empty sections are dropped at render.

Both go through the **agent's** context, not the plugin's — a restriction made on the plugin's context is rejected by the tools service, and a section made there would be global.

### Notes from building it

- `ctx.tools.view(scope).restrictableNames` was **removed** in DSH `0.2.3-alpha.4`; the current enumeration is `ctx.tools.names(scope).restrictable`. Reading the old property and swallowing the exception made the plugin silently hide nothing, which looked exactly like "the plugin stopped loading". It now reports that case instead of failing quietly.
- The hover card is portaled to `document.body`. The composer dock sits inside `.composerSeat`, which carries `will-change: transform`; that makes the seat the containing block for `position: fixed` descendants, so an in-place card lands off-screen and grows the transcript scroller — which makes the virtualised message list repaint. This is the same constraint DSH documents for its own tooltip.
- `agent/disposed` drops the plugin's bookkeeping but does not dispose the restriction: the disposers live on the agent's own fiber and go away with it. Plugins unload is the case that has to lift them explicitly.

## Compatibility

| DSH | Behaviour |
|---|---|
| `0.2.3-alpha.4` and newer (has `tools.names`) | Full functionality. |
| Earlier builds (has `tools.view(...).restrictableNames`) | Works, via a fallback path. |
| Neither enumeration | Pills render, nothing is hidden, and a warning is logged once. |

## Development

Source layout:

| File | Role |
|---|---|
| `lib/model.js` | Pure domain model: presets, rules, overrides, conflict validation. No Cordis, no filesystem. |
| `lib/store.js` | Config file persistence, atomic writes, migration from the row config. |
| `lib/ai.js` | The two AI entry points, prompt construction and reply parsing. |
| `lib/index.js` | Host half: Cordis wiring, deny recomputation, HTTP API. |
| `client/client.js` | Client half: the pill row and the settings page. |
| `lib/CONTRACT.md` | The HTTP contract shared by both halves. |

The plugin was developed against a local verification harness covering 480 assertions across six suites (model, store, AI parsing, client statics, route/contract, and an integration suite that drives the real host half through a fake Cordis context). That harness lives outside this repo because it reads a live DSH installation.

Serving the client half is content-hashed by DSH: after editing `client/client.js`, reload the page. The host half is cached by module URL, so changing `lib/index.js` requires a DSH restart.

## License

MIT — see [LICENSE](LICENSE).
