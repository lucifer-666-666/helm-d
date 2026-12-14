import type { Context } from '@deepseek-ai/cordis'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { ASSISTANT_MESSAGE, TOOL_CALL, hasEventType, sessionEvents, type AgentLike, type SessionLike } from './session-log.js'
import { registerAssemblyListener, type AssemblyLike } from './prompt-assembly.js'

export const name = 'helmd-tool-bootstrap'

/** Prompt assembly must exist before this request filter can register. */
export const inject = ['systemPrompt']

type PromoteMode = 'tool-call' | 'assistant-message' | 'either'

export interface BootstrapConfig {
  shellTools?: string[]
  commonTools?: string[]
  promoteOn?: PromoteMode
}

const PROMOTE_EVENTS: Record<PromoteMode, string[]> = {
  'tool-call': [TOOL_CALL],
  'assistant-message': [ASSISTANT_MESSAGE],
  either: [TOOL_CALL, ASSISTANT_MESSAGE],
}

interface ToolSelection {
  view(scope: unknown): ReadonlyMap<string, unknown>
  dispose(): void
}
interface Resolver {
  resolve(context: { agent: AgentLike }): Promise<ToolSelection>
}
type SelectionFilter = (context: { agent: AgentLike }, selection: ToolSelection) => ToolSelection
const resolvers = new WeakMap<Resolver, { original: Resolver['resolve']; wrapped: Resolver['resolve']; filters: Set<SelectionFilter> }>()

/** One visible entry of the host catalog; only the name is needed here. */
interface CatalogEntry { name?: string }

/**
 * dsh >= 0.2.3-alpha.3 dropped `tools.resolve()`: a model step captures its
 * declarations from `tools.getAll(agent)` instead. The catalog filter therefore
 * wraps `getAll` — the same moment the old resolver filter ran — and narrows the
 * returned entries for an unpromoted owner. Scope arguments that are not one of
 * this plugin's agents (a preset scope, the unscoped view) pass through.
 */
interface CatalogService {
  getAll(scope?: unknown): readonly CatalogEntry[]
}
type CatalogFilter = (scope: unknown, entries: readonly CatalogEntry[]) => readonly CatalogEntry[]
const catalogs = new WeakMap<
  CatalogService,
  { original: CatalogService['getAll']; wrapped: CatalogService['getAll']; filters: Set<CatalogFilter> }
>()

/** Normalize a traced Cordis facade to the shared service instance. */
function shared<T extends object>(target: T): T {
  return (target as T & { [key: symbol]: T })[Symbol.for('cordis.original')] ?? target
}

/** One shared wrapper with removable listeners avoids stacking stale wrappers as
 * agent-scoped plugin instances are loaded and disposed in different orders. */
function filterResolvedTools(target: Resolver, filter: SelectionFilter): () => void {
  // Cordis exposes a new traced facade at each use site. Mutating the facade
  // writes to its shadow, so normalize to the shared service before wrapping.
  target = shared(target)
  let entry = resolvers.get(target)
  if (!entry) {
    const original = target.resolve
    const filters = new Set<SelectionFilter>()
    const wrapped: Resolver['resolve'] = async function (this: Resolver, context) {
      let selected = await original.call(this, context)
      for (const apply of filters) selected = apply(context, selected)
      return selected
    }
    entry = { original, wrapped, filters }
    resolvers.set(target, entry)
    target.resolve = wrapped
  }
  entry.filters.add(filter)
  const registration = entry
  return () => {
    registration.filters.delete(filter)
    if (registration.filters.size === 0 && target.resolve === registration.wrapped) {
      target.resolve = registration.original
      resolvers.delete(target)
    }
  }
}

/** One shared `getAll` wrapper with removable filters, for hosts past `resolve()`. */
function filterCatalogTools(target: CatalogService, filter: CatalogFilter): () => void {
  target = shared(target)
  let entry = catalogs.get(target)
  if (!entry) {
    const original = target.getAll
    const filters = new Set<CatalogFilter>()
    const wrapped: CatalogService['getAll'] = function (this: CatalogService, scope?: unknown) {
      let entries = original.call(this, scope)
      for (const apply of filters) entries = apply(scope, entries)
      return entries
    }
    entry = { original, wrapped, filters }
    catalogs.set(target, entry)
    target.getAll = wrapped
  }
  entry.filters.add(filter)
  const registration = entry
  return () => {
    registration.filters.delete(filter)
    if (registration.filters.size === 0 && target.getAll === registration.wrapped) {
      target.getAll = registration.original
      catalogs.delete(target)
    }
  }
}

function stringList(value: unknown, field: string): string[] {
  if (
    !Array.isArray(value)
    || value.length === 0
    || value.some((item) => typeof item !== 'string' || item.length === 0)
  ) {
    throw new TypeError(`${name}: ${field} must be a non-empty array of non-empty strings`)
  }
  return [...new Set(value as string[])]
}

function parsePromoteOn(value: unknown): string[] {
  if (value === undefined || value === 'either') return PROMOTE_EVENTS.either
  if (value === 'tool-call' || value === 'assistant-message') return PROMOTE_EVENTS[value]
  throw new TypeError(`${name}: promoteOn must be one of "tool-call", "assistant-message", "either"; got ${JSON.stringify(value)}`)
}

export function applyBootstrapFilter(ctx: Context, config: BootstrapConfig = {}): void {
  // Escape hatch for profiles where the plugin mounts at HOST scope (headless,
  // automation rigs): the promotion listener is scope-keyed to the mounting
  // context, so at host scope the first-turn filter never promotes and the
  // session stays pinned to [shell, read]. `HELMD_BOOTSTRAP=off` skips the
  // filter entirely — the full catalog is exposed from turn one.
  if ((process.env.HELMD_BOOTSTRAP ?? '').trim().toLowerCase() === 'off') return
  const commonTools = stringList(config.commonTools, 'commonTools')
  const shellTools = stringList(config.shellTools, 'shellTools')
  const promoteEvents = parsePromoteOn(config.promoteOn)

  const promoted = new Set<string>()
  let catalogGuardWarned = false
  const warnCatalogGuard = (message: string): void => {
    if (catalogGuardWarned) return
    catalogGuardWarned = true
    try {
      ;(ctx as { logger?: { warn(message: string): void } }).logger?.warn(message)
    } catch {
      // Logger unavailable — the guard exists only to avoid spamming.
    }
  }

  /**
   * Whether this agent has earned the full catalog: a subagent child, or a session that
   * already produced a promotion event. The memo needs a session identity — an
   * identity-less session must not promote every later session through one shared key.
   */
  const isPromoted = (agent: AgentLike | undefined): boolean => {
    if (agent === undefined || agent === null) return true
    const session: SessionLike | undefined = agent.session
    if (session === undefined || session === null) return true
    // Subagents keep their full catalog from their very first request.
    if ((session.header?.delegationDepth ?? 0) > 0) return true
    const id = session.id ?? agent.id
    if (id !== undefined && promoted.has(id)) return true
    const hit = hasEventType(sessionEvents(agent, name), promoteEvents)
    if (hit && id !== undefined) promoted.add(id)
    return hit
  }

  const applyBootstrap = (assembled: AssemblyLike): AssemblyLike => {
    const tools = Array.isArray(assembled.tools) ? assembled.tools : []
    const available = new Set(tools.map((tool) => tool.name))
    const selectedShells = shellTools.filter((toolName) => available.has(toolName))
    const missingCommon = commonTools.filter((toolName) => !available.has(toolName))
    if (selectedShells.length !== 1 || missingCommon.length > 0) {
      warnCatalogGuard(
        `${name}: expected exactly one bootstrap shell and every common tool; `
        + `shells=${JSON.stringify(selectedShells)}, missing=${JSON.stringify(missingCommon)} — `
        + 'bootstrap disabled, full catalog exposed',
      )
      return assembled
    }
    const bootstrap = new Set([...selectedShells, ...commonTools])
    return {
      ...assembled,
      tools: tools.filter((tool) => bootstrap.has(tool.name ?? '')),
    }
  }

  const ownedAgents = new WeakSet<AgentLike>()
  /**
   * dsh 0.3 routes Cordis events by scope: a preset plugin's `ctx.on('agent/created')`
   * never receives the event (only the agent's own scope chain and untagged root
   * listeners do). Ownership is therefore also read from the live preset
   * composition: the agent's retained revision names the module rows it mounts.
   */
  const presetOwnsAgent = (agent: AgentLike): boolean => {
    try {
      const ctxHost = ctx as unknown as {
        get?: (name: string) => unknown
        agentPresets?: unknown
      }
      const presets = (ctxHost.get?.('agentPresets') ?? ctxHost.agentPresets) as
        | { inspectCompositions?: (ctx: unknown) => readonly { modules?: readonly { moduleName?: string }[] }[] }
        | undefined
      if (presets === undefined || typeof presets.inspectCompositions !== 'function') return false
      const agentCtx = (agent as unknown as { ctx?: unknown }).ctx
      if (agentCtx === undefined) return false
      for (const inspection of presets.inspectCompositions(agentCtx) ?? []) {
        for (const module of inspection.modules ?? []) {
          const name = module?.moduleName
          if (name === '@adwmc/helm-d' || name === '@adwmc/helm-d/agent') return true
        }
      }
      return false
    } catch {
      return false
    }
  }
  /** An agent belongs to this plugin when creation was observed OR its preset composes this row. */
  const ownPresetId = (() => {
    try {
      const patch = readFileSync(fileURLToPath(new URL('../preset.generated.patch.yml', import.meta.url)), 'utf8')
      return /^\s*-\s+id:\s+preset-([\w-]+)\s*$/m.exec(patch)?.[1]
    } catch {
      return undefined
    }
  })()
  /**
   * 0.3 records the session's preset selection in the session log
   * (`agent-preset/selected`). Reading it needs no host event delivery and no
   * agentPresets service visibility — just the session accessor helm-d already uses.
   */
  const sessionPresetId = (agent: AgentLike): string | undefined => {
    try {
      const events = sessionEvents(agent, name) as Array<{ type?: unknown; data?: { agentPreset?: unknown } }>
      for (let i = events.length - 1; i >= 0; i--) {
        const event = events[i]
        if (event?.type === 'agent-preset/selected' && typeof event.data?.agentPreset === 'string') {
          return event.data.agentPreset
        }
      }
    } catch {
      // Unreadable session log — fall through to the other ownership channels.
    }
    return undefined
  }
  /** An agent belongs to this plugin when creation was observed OR its preset composes this row. */
  const isOwnedAgent = (agent: AgentLike): boolean => {
    if (ownedAgents.has(agent)) return true
    if (ownPresetId !== undefined && sessionPresetId(agent) === ownPresetId) {
      ownedAgents.add(agent)
      return true
    }
    if (!presetOwnsAgent(agent)) return false
    ownedAgents.add(agent)
    return true
  }
  const host = ctx as unknown as {
    tools?: Resolver & Partial<CatalogService>
    on(name: string, callback: (payload: { agent?: AgentLike }) => void): void
  }
  host.on('agent/created', ({ agent }) => { if (agent) ownedAgents.add(agent) })
  const resolver = host.tools
  if (typeof resolver?.resolve === 'function') {
    const cleanup = filterResolvedTools(resolver, ({ agent }, selection) => {
      if (!ownedAgents.has(agent) || isPromoted(agent)) return selection
      const visible = selection.view(agent)
      const selected = applyBootstrap({ tools: [...visible.keys()].map(name => ({ name })) })
      const allowed = new Set(selected.tools?.map(tool => tool.name))
      return Object.freeze({
        ...selection,
        view: (scope: unknown) => new Map([...selection.view(scope)].filter(([name]) => allowed.has(name))),
      })
    })
    host.on('dispose', cleanup)
  } else if (typeof resolver?.getAll === 'function') {
    const service = resolver as CatalogService
    const cleanup = filterCatalogTools(service, (scope, entries) => {
      const agent = scope as AgentLike | undefined
      // Preset/unscoped views are not this plugin's agent; leave them alone.
      if (agent === null || agent === undefined || !isOwnedAgent(agent) || isPromoted(agent)) return entries
      try {
        const selected = applyBootstrap({ tools: entries.map((entry) => ({ name: String(entry?.name ?? '') })) })
        const allowed = new Set(selected.tools?.map((tool) => tool.name))
        return entries.filter((entry) => allowed.has(String(entry?.name ?? '')))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        warnCatalogGuard(`${name}: catalog filter failed, exposing the full catalog: ${message}`)
        return entries
      }
    })
    host.on('dispose', cleanup)
  }

  registerAssemblyListener(ctx, {
    before(context) {
      if (context.agent) ownedAgents.add(context.agent)
    },
    // Downstream errors propagate untouched; only this filter's own logic is guarded.
    after(assembled, context) {
      try {
        if (
          context.agent === undefined
          || !isOwnedAgent(context.agent)
          || isPromoted(context.agent)
          || !Array.isArray(assembled.tools)
        ) return assembled
        return applyBootstrap(assembled)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        warnCatalogGuard(`${name}: bootstrap filter failed, exposing the full catalog: ${message}`)
        return assembled
      }
    },
  })
}
