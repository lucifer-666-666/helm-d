// Subject: the first-turn catalog filter on hosts past 0.2.3-alpha.2, where
// `tools.resolve()` is gone. A model step captures its declarations from
// `tools.getAll(agent)` instead, so the filter must wrap that seam: an
// unpromoted owner sees only the bootstrap catalog, a tool call promotes it,
// other agents and subagent children keep the full catalog, and disposal
// restores the host method even when two mounts share the service.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { hostSessionEntry, hostNodeModulesRoot, hostPackageEntry, distDir, distReady } from './artifacts.mjs'
import { createReporter, skip } from './reporter.mjs'

const entry = hostSessionEntry()
if (!entry || !distReady()) skip('host-tools-catalog', 'need built plugin and installed dsh')
const root = hostNodeModulesRoot(entry)
if (!root) skip('host-tools-catalog', `cannot derive the host node_modules root from ${entry}`)
const load = (spec, subpath) => import(pathToFileURL(hostPackageEntry(root, spec, subpath)).href)
let Context, SystemPrompt, ToolsService, pipeline
try {
  ;({ Context } = await load('@deepseek-ai/cordis'))
  ;({ SystemPrompt } = await load('@deepseek-ai/dsh-system-prompt'))
  ;({ ToolsService } = await load('@deepseek-ai/dsh-tools'))
  pipeline = await load('@deepseek-ai/dsh-tools', 'pipeline')
} catch (error) {
  skip('host-tools-catalog', `host services unavailable: ${error.message}`)
}
if (typeof ToolsService.prototype?.resolve === 'function' || typeof ToolsService.prototype?.getAll !== 'function') {
  skip('host-tools-catalog', 'installed host predates the getAll catalog; covered by host-prompt-contract')
}
const { NativeToolRegistry, ToolStep } = pipeline
if (typeof NativeToolRegistry !== 'function' || typeof ToolStep?.capture !== 'function') {
  skip('host-tools-catalog', 'host lacks the native root registry / ToolStep capture')
}

const { applyBootstrapFilter } = await import(pathToFileURL(join(distDir, 'bootstrap.js')).href)
const report = createReporter('host-tools-catalog')
const NAMES = ['pwsh', 'read', 'route_task', 'read_reference', 'glob']
const BOOTSTRAP = ['pwsh', 'read', 'route_task', 'read_reference']

function harness() {
  const ctx = new Context()
  // 0.3 reads the persona through volatile refs; a fixed empty prefix keeps the
  // fixture deterministic without inventing a second persona source.
  const emptyRef = { get: () => '' }
  const prompt = new SystemPrompt(ctx, {
    includeHarnessIdentity: false,
    personaPrefix: emptyRef,
    personaSuffix: emptyRef,
  })
  const tools = new ToolsService(ctx)
  tools.setRoot(new NativeToolRegistry())
  for (const name of NAMES) {
    tools.register({
      name,
      description: name,
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
      execute: async () => 'ok',
    })
  }
  // One fake mounting context per preset instance: they share the tools
  // service, exactly like two presets that compose this plugin.
  const makeMount = () => {
    const handlers = new Map()
    const host = {
      tools: ctx.tools,
      // 0.3 routes agent-scoped events past preset plugin listeners; ownership is
      // read from the live composition instead. The stub mirrors the shape the
      // real registry's inspectCompositions returns for one agent revision.
      get(name) {
        if (name !== 'agentPresets') return undefined
        return {
          inspectCompositions(agentCtx) {
            return [{ id: 'helmd', modules: (agentCtx?.modules ?? []).map(moduleName => ({ moduleName })) }]
          },
        }
      },
      on(event, callback) {
        const list = handlers.get(event) ?? []
        list.push(callback)
        handlers.set(event, list)
      },
    }
    return {
      mount: () => applyBootstrapFilter(host, {
        shellTools: ['pwsh'],
        commonTools: ['read', 'route_task', 'read_reference'],
        promoteOn: 'either',
      }),
      fire: (event, payload) => { for (const callback of handlers.get(event) ?? []) callback(payload) },
    }
  }
  return { ctx, prompt, tools, makeMount }
}

const namesOf = (tools) => tools.map((tool) => tool.name).sort()
const agentFor = (id, events, modules) => ({
  id,
  session: { id, header: {}, snapshotEvents: () => events },
  ...(modules === undefined ? {} : { ctx: { modules } }),
})

const h = harness()
const events = []
const owner = agentFor('catalog-owner', events)
const other = agentFor('catalog-other', [])
const main = h.makeMount()
main.mount()
main.fire('agent/created', { agent: owner })

await report.check('an unpromoted owner sees only the bootstrap catalog', () => {
  assert.deepEqual(namesOf(h.tools.getAll(owner)), [...BOOTSTRAP].sort())
})

await report.check('a preset-composed agent is owned without an agent/created event', () => {
  const g = harness()
  const composed = agentFor('no-created-event', [], ['@deepseek-ai/dsh-agent-preset', '@adwmc/helm-d/agent'])
  const foreign = agentFor('other-preset', [], ['@deepseek-ai/dsh-agent-preset'])
  g.makeMount().mount()
  // No agent/created is fired: dsh 0.3 delivers that event only along the
  // agent's own scope chain, which a preset plugin listener never receives.
  assert.deepEqual(namesOf(g.tools.getAll(composed)), [...BOOTSTRAP].sort())
  assert.deepEqual(namesOf(g.tools.getAll(foreign)), [...NAMES].sort())
})

await report.check('a session whose selected preset is helmd is owned without events', () => {
  const g = harness()
  const selection = (id) => [{ type: 'agent-preset/selected', data: { agentPreset: id } }]
  const composed = agentFor('selected-helmd', selection('helmd'))
  const foreign = agentFor('selected-standard', selection('standard'))
  g.makeMount().mount()
  assert.deepEqual(namesOf(g.tools.getAll(composed)), [...BOOTSTRAP].sort())
  assert.deepEqual(namesOf(g.tools.getAll(foreign)), [...NAMES].sort())
})

await report.check('a model step captures the narrowed declarations through the real assembly', async () => {
  const step = ToolStep.capture(h.tools, owner)
  const assembled = await h.prompt.assemble({ scope: owner, agent: owner, toolStep: step })
  assert.deepEqual(namesOf(assembled.tools), [...BOOTSTRAP].sort())
})

await report.check('other agents and the unscoped view keep the full catalog', () => {
  assert.deepEqual(namesOf(h.tools.getAll(other)), [...NAMES].sort())
  assert.deepEqual(namesOf(h.tools.getAll()), [...NAMES].sort())
})

await report.check('a subagent child keeps its full catalog from the first request', () => {
  const child = agentFor('catalog-child', [])
  child.session.header.delegationDepth = 1
  main.fire('agent/created', { agent: child })
  assert.deepEqual(namesOf(h.tools.getAll(child)), [...NAMES].sort())
})

await report.check('a tool call promotes the owner to the full catalog', async () => {
  events.push({ type: 'tool/call', data: { name: 'read_reference', arguments: '{}' } })
  assert.deepEqual(namesOf(h.tools.getAll(owner)), [...NAMES].sort())
  const step = ToolStep.capture(h.tools, owner)
  const assembled = await h.prompt.assemble({ scope: owner, agent: owner, toolStep: step })
  assert.deepEqual(namesOf(assembled.tools), [...NAMES].sort())
})

await report.check('two mounts share one wrapper and the last disposal restores getAll', () => {
  const g = harness()
  const raw = g.tools
  const original = raw.getAll
  const first = agentFor('shared-first', [])
  const second = agentFor('shared-second', [])
  const a = g.makeMount()
  const b = g.makeMount()
  a.mount()
  a.fire('agent/created', { agent: first })
  const mounted = raw.getAll
  b.mount()
  b.fire('agent/created', { agent: second })
  assert.equal(raw.getAll, mounted, 'a second mount must reuse the shared wrapper')
  a.fire('dispose')
  assert.equal(raw.getAll, mounted, 'one mount leaving must keep the other filter')
  assert.deepEqual(namesOf(g.tools.getAll(second)), [...BOOTSTRAP].sort())
  b.fire('dispose')
  assert.equal(raw.getAll, original, 'the last mount must restore the host method')
  assert.deepEqual(namesOf(g.tools.getAll(second)), [...NAMES].sort())
})
report.finish()
