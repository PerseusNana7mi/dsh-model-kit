import { createRoot } from 'react-dom/client'
import { Panel } from '../src/client/Panel.js'
import { SettingsPage } from '../src/client/SettingsPage.js'
import css from '../src/client/style.css'
import type { Request, Reply, PriceState } from '../src/wire.js'
import { recommendCatalog } from '../src/core/recommend.js'

// Only transport and Settings are simulated. The production React components run unchanged.
interface Harness {
  calls: Request[]
  holdCandidates: boolean
  holdQuote: boolean
  holdRead: boolean
  release: undefined | (() => void)
  reject: undefined | (() => void)
  modelProviders: Record<string, string>
  routes: NonNullable<Reply['routes']>
  saved: Record<string, PriceState>
  changePrice: () => void
  addProvider: () => void
  removeProvider: () => void
  removeModel: (id: string) => void
}
const harness: Harness = ((window as any).harness = {
  calls: [],
  holdCandidates: false,
  holdQuote: false,
  holdRead: false,
  release: undefined,
  reject: undefined,
  modelProviders: {},
  routes: [],
  saved: {},
  changePrice() {},
  addProvider() {},
  removeProvider() {},
  removeModel() {},
})
const scenario = new URLSearchParams(location.search).get('scenario')
let modelRevision = 0
if (scenario === 'save-layout' || scenario === 'mappings' || new URLSearchParams(location.search).has('styled')) {
  const style = document.createElement('style')
  style.textContent = css + 'html,body{margin:0}#root{height:100vh}'
  document.head.append(style)
}
const models = new Map(
  ['gpt-a', 'gpt-b'].map((id) => [
    id,
    {
      id,
      name: id,
      ...(scenario === 'official' ? { reasoningEfforts: false } : {}),
      ...(scenario === 'conflict' ? { contextWindow: 64000 } : {}),
    } as NonNullable<Reply['model']>,
  ]),
)
const listeners = new Set<() => void>()
if (scenario === 'image-only') models.get('gpt-a')!.input = ['image']
if (scenario === 'off-only') models.get('gpt-a')!.reasoningEfforts = { off: 'none' }
harness.removeModel = (id) => {
  models.delete(id)
  for (const listener of listeners) listener()
}
const subscribeChanges = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
harness.modelProviders = {}
harness.routes = [{ provider: 'gateway', name: 'Gateway', protectedPreset: false }]
harness.addProvider = () => {
  harness.routes.push({ provider: 'new-route', name: 'New Route', protectedPreset: false })
  for (let i = 0; i < 350; i++) {
    const id = `new-${i}`
    models.set(id, { id, name: `New ${i}` })
    harness.modelProviders[id] = 'new-route'
  }
  for (const listener of listeners) listener()
}
harness.removeProvider = () => {
  harness.routes = harness.routes.filter((row: { provider: string }) => row.provider !== 'new-route')
  for (const [id] of models) if (harness.modelProviders[id] === 'new-route') models.delete(id)
  for (const listener of listeners) listener()
}
const states = new Map<string, PriceState>()
if (scenario === 'old-reference' || scenario === 'multiplier')
  states.set('gpt-a', {
    revision: 0,
    effective: scenario === 'multiplier' ? { input: 2, output: 4 } : {},
    record: {
      currency: 'USD',
      unit: 'per-million-tokens',
      rates: {},
      mode: scenario === 'multiplier' ? 'multiplier' : 'manual',
      multiplier: 2,
      reference: {
        prices: { input: 1, output: 2 },
        source: { url: 'https://models.dev/api.json', provider: 'openai', model: 'gpt-a', fetchedAt: 0 },
      },
    },
  })
if (scenario === 'prices')
  states.set('gpt-a', {
    revision: 0,
    effective: { input: 10, output: 20 },
    record: {
      currency: 'USD',
      unit: 'per-million-tokens',
      mode: 'manual',
      rates: {
        input: { value: 10, origin: 'manual', updatedAt: 1 },
        output: { value: 20, origin: 'manual', updatedAt: 1 },
      },
    },
  })
harness.changePrice = () => {
  const record = {
    currency: 'USD' as const,
    unit: 'per-million-tokens' as const,
    mode: 'manual' as const,
    rates: { input: { value: 99, origin: 'manual' as const, updatedAt: 2 } },
  }
  states.set('gpt-a', { revision: (states.get('gpt-a')?.revision ?? 0) + 1, effective: { input: 99 }, record })
  harness.saved = Object.fromEntries(states)
  for (const listener of listeners) listener()
}
const quote = (id: string) => ({
  ticket: `quote-${id}`,
  prices: { input: 3, output: 15 },
  source: { url: 'https://models.dev/api.json', provider: 'openai', model: id, fetchedAt: 1 },
})
const mappingEntries = new Map<string, NonNullable<Reply['sourceMappings']>['entries']>()
let latestReference = 'canonical'
const mappingStateOf = (id: string): NonNullable<Reply['sourceMappings']> => ({
  revision: states.get(id)?.revision ?? 0,
  modelRevision,
  writable: true,
  entries: mappingEntries.get(id) ?? [],
})
const call = async (r: Request): Promise<Reply> => {
  harness.calls.push(structuredClone(r))
  if (r.action === 'mappingSave' || r.action === 'mappingClear') {
    const previous = states.get(r.id) ?? { revision: 0, effective: {} }
    if (r.revision !== previous.revision) throw new Error('Mapping configuration changed')
    const entries = (mappingEntries.get(r.id) ?? []).filter(
      (row) => row.currency !== r.currency || row.pricingSource !== r.pricingSource,
    )
    if (r.action === 'mappingSave')
      entries.push({
        pricingSource: r.pricingSource ?? 'models.dev',
        currency: r.currency ?? 'USD',
        referenceProvider: 'openai',
        referenceModel: latestReference,
        confirmedAt: 1,
        status: 'ready',
      })
    mappingEntries.set(r.id, entries)
    states.set(r.id, { ...previous, revision: previous.revision + 1 })
    for (const listener of listeners) listener()
    return { sourceMappings: { ...mappingStateOf(r.id), priceRevisionFrom: previous.revision } }
  }
  if (r.action === 'mappingUse') {
    const entry = mappingEntries
      .get(r.id)
      ?.find((row) => row.currency === r.currency && row.pricingSource === r.pricingSource)
    if (!entry) throw new Error('Mapping unavailable')
    if (harness.holdQuote)
      await new Promise<void>((resolve) => {
        harness.release = resolve
      })
    latestReference = entry.referenceModel
    return { priceQuote: quote(entry.referenceModel) }
  }
  if (r.action === 'read' && harness.holdRead) {
    harness.holdRead = false
    const model = structuredClone(models.get(r.id)!)
    await new Promise<void>((resolve, reject) => {
      harness.release = resolve
      harness.reject = () => reject(new Error('stale read failure'))
    })
    return {
      model,
      revision: modelRevision,
      prices: structuredClone(states.get(r.id) ?? { revision: 0, effective: {} }),
    }
  }
  if (scenario === 'save-layout' && ['list', 'routes'].includes(r.action) && modelRevision)
    await new Promise((resolve) => setTimeout(resolve, 120))
  if (r.action === 'list')
    return {
      models: [...models.values()].map((model) => ({
        provider: harness.modelProviders[model.id] ?? 'gateway',
        id: model.id,
        name: model.name!,
      })),
    }
  if (r.action === 'routes') return { routes: harness.routes }
  if (r.action === 'recommend') {
    if (harness.holdCandidates || harness.holdQuote)
      await new Promise<void>((resolve) => {
        harness.release = resolve
      })
    if (scenario === 'metadata-failure')
      return {
        recommendation: {
          model: { id: r.id },
          method: 'none',
          matches: 0,
          candidates: [],
          metadataMessage: '模型参数未获取：Models.dev 暂不可用',
          priceQuote: quote(r.id),
          priceMessage: '已获取独立参考价格',
        },
      }
    if (scenario === 'official' || scenario === 'unknown-efforts') {
      const reasoning_options =
        scenario === 'official' ? [{ type: 'effort', values: ['low', 'high', 'max'] }] : [{ type: 'toggle' }]
      const recommendation = recommendCatalog(
        {
          openai: {
            models: { [r.id]: { reasoning: true, reasoning_options, modalities: { input: ['text', 'image'] } } },
          },
        },
        r.id,
        { provider: 'gateway' },
      )
      return { recommendation: { ...recommendation, priceMessage: '没有参考价格' } }
    }
    return {
      recommendation: {
        model: { id: r.id, contextWindow: 128000 },
        method: 'base-url',
        matches: 1,
        candidates: [{ provider: 'openai', name: 'OpenAI', model: { id: r.id, contextWindow: 128000 } }],
        ...(scenario === 'unpriced' ? {} : { priceQuote: quote(r.id) }),
        priceMessage: scenario === 'unpriced' ? '参考价格存在分歧，未自动填价' : '参考价：openai（API 地址匹配）',
      },
    }
  }
  if (r.action === 'candidates') {
    if (harness.holdCandidates)
      await new Promise<void>((resolve) => {
        harness.release = resolve
      })
    return { candidates: [{ provider: 'openai', name: 'OpenAI', model: { id: r.id, contextWindow: 128000 } }] }
  }
  if (r.action === 'pricePreview') {
    latestReference = r.id
    if (harness.holdQuote)
      await new Promise<void>((resolve) => {
        harness.release = resolve
      })
    return { priceQuote: quote(r.id) }
  }
  if (!('id' in r)) throw new Error('Unexpected request')
  let state = states.get(r.id) ?? { revision: 0, effective: {} }
  if (['priceDraft', 'multiplier', 'manualMode'].includes(r.action) && 'revision' in r && r.revision !== state.revision)
    throw new Error('Configuration changed; reload before saving')
  if (r.action === 'model') {
    models.set(r.id, { ...models.get(r.id)!, ...r.patch })
    modelRevision++
  }
  if (r.action === 'priceDraft') {
    const rates = structuredClone(
      state.record && state.record.currency === (r.currency ?? 'USD') ? state.record.rates : {},
    )
    for (const [key, value] of Object.entries(r.values))
      Object.assign(rates, { [key]: { value, origin: 'manual', updatedAt: 2 } })
    for (const key of Object.keys(r.quotes))
      Object.assign(rates, {
        [key]: {
          value: quote(r.id).prices[key as 'input' | 'output'],
          origin: 'catalog',
          updatedAt: 2,
          source: quote(r.id).source,
        },
      })
    state = {
      revision: state.revision + 1,
      effective: Object.fromEntries(Object.entries(rates).map(([key, rate]) => [key, rate!.value])),
      record: {
        ...(state.record?.currency === (r.currency ?? 'USD') ? state.record : {}),
        currency: r.currency ?? 'USD',
        unit: 'per-million-tokens',
        mode: 'manual',
        rates,
      },
    }
  }
  if (r.action === 'multiplier') {
    const reference = r.reuseSavedReference ? state.record?.reference : quote(r.id)
    if (!reference) throw new Error('No saved reference')
    state = {
      revision: state.revision + 1,
      effective: Object.fromEntries(
        Object.entries(reference.prices)
          .filter(([, price]) => price !== undefined)
          .map(([key, price]) => [key, price! * r.multiplier]),
      ),
      record: {
        currency: r.currency ?? 'USD',
        unit: 'per-million-tokens',
        mode: 'multiplier',
        multiplier: r.multiplier,
        reference: { prices: reference.prices, source: reference.source },
        rates: state.record?.rates ?? {},
      },
    }
  }
  if (r.action === 'manualMode' && state.record)
    state = {
      revision: state.revision + 1,
      record: { ...state.record, mode: 'manual' },
      effective: Object.fromEntries(Object.entries(state.record.rates).map(([key, rate]) => [key, rate!.value])),
    }
  if (scenario === 'save-layout' && ['model', 'priceDraft'].includes(r.action)) {
    for (const listener of listeners) listener()
    await new Promise((resolve) => setTimeout(resolve, 80))
  }
  states.set(r.id, state)
  harness.saved = Object.fromEntries(states)
  return {
    model: models.get(r.id)!,
    revision: modelRevision,
    prices: structuredClone(state),
    protectedPreset: false,
    ...(scenario === 'mappings' ? { sourceMappings: mappingStateOf(r.id) } : {}),
  }
}
createRoot(document.getElementById('root')!).render(
  scenario === 'save-layout' ? (
    <SettingsPage call={call} subscribeChanges={subscribeChanges} />
  ) : (
    <Panel call={call} subscribeChanges={subscribeChanges} />
  ),
)
