import { fetchJson } from './core/fetch-json.js'
import { recommendCatalog } from './core/recommend.js'
import { randomUUID } from 'node:crypto'
import { nativePrices } from './core/native-prices.js'
import { BASELLM_CATALOG_URL, basellmProviderUrl } from './core/sources.js'
import { readableError } from './core/errors.js'
import { ModelImporter } from './integration/import.js'
import { ModelOverrides } from './integration/overrides.js'
import { reviewModels, type ReviewCatalogs, type ReviewOptions } from './integration/review.js'
import { requestSchema } from './wire.js'
import { BatchEditor } from './integration/batch.js'
import type { Request } from './wire.js'
import { catalogCandidates } from './core/diff.js'
import type {} from '@deepseek-ai/dsh-llm'
import type { Currency, PriceRecord } from './integration/settings.js'
import { Service, type Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-settings'
import { lookup, preview, type ModelFields } from './core/catalog.js'
import {
  modelSnapshot,
  saveModel,
  readPrices,
  savePrices,
  saveMultiplier,
  useManualPrices as persistManualPrices,
  priceKey,
  type ModelPatch,
  type PriceSource,
} from './integration/settings.js'
import type { Prices } from './core/catalog.js'
import { pricesSchema, sourceMappingsSchema } from './pricing-schema.js'
import { SourceMappings } from './integration/source-mappings.js'
import type { MappingSource, SourceMapping } from './source-mapping.js'
import MetadataController from './controller.js'
import {
  adapterRoutes,
  loaderRowCheck,
  profileAt,
  routeResolver,
  section as sectionOf,
  type RouteResolver,
  type RowCheck,
} from './integration/routes.js'
export interface Config {
  catalogUrl: string
  timeoutMs: number
  cacheTtlMs: number
  modelNamespace: string
  prices: Record<string, PriceRecord>
  sourceMappings: Record<string, SourceMapping>
}
export const Config = Schema.object({
  catalogUrl: Schema.string().default('https://models.dev/api.json'),
  timeoutMs: Schema.number().min(1).max(2147483647).step(1).default(15000),
  cacheTtlMs: Schema.number().min(0).max(2147483647).step(1).default(86400000),
  modelNamespace: Schema.string().default('llm-pi-ai'),
  prices: pricesSchema,
  sourceMappings: sourceMappingsSchema,
})
declare module '@deepseek-ai/cordis' {
  interface Context {
    modelMetadata: ModelMetadataService
  }
}
/** Host-only foundation. Network access is explicit; startup performs no sync. */
export default class ModelMetadataService extends Service {
  static Config = Config
  private readonly quotes = new Map<
    string,
    {
      prices: Prices
      source: PriceSource
      currency: Currency
      targetId: string
      expires: number
      targetProvider?: string | undefined
      modelRevision?: number | undefined
      pricingSource?: string | undefined
    }
  >()
  private nativeCatalog: { data: unknown; fetchedAt: number } | undefined
  private nativePending: Promise<{ data: unknown; fetchedAt: number }> | undefined
  private catalog: unknown
  private refreshPending: Promise<{ fetchedAt: number; source: string }> | undefined
  private fetchedAt = 0
  private readonly lifetime = new AbortController()
  readonly importer: ModelImporter
  readonly overrides: ModelOverrides
  private readonly batchEditor: BatchEditor
  readonly sourceMappings: SourceMappings
  /** Dictionary routes and DSH 0.3 provider rows, as the host directory reports them. */
  readonly routes: RouteResolver
  private readonly isRow: RowCheck
  constructor(
    private readonly owner: Context,
    private readonly config: Config,
  ) {
    const ctx = owner
    super(ctx, 'modelMetadata')
    this.isRow = loaderRowCheck(() => this.owner.get('loader'))
    this.routes = routeResolver(() => this.owner.get('llm'), config.modelNamespace, this.isRow)
    this.sourceMappings = new SourceMappings(
      () => this.settings(),
      config.modelNamespace,
      () => this.priceNamespace(),
      () => config.catalogUrl,
      this.routes,
    )
    this.batchEditor = new BatchEditor(
      () => this.settings(),
      config.modelNamespace,
      () => this.priceNamespace(),
      () => this.declaredProviders(),
      this.routes,
    )
    this.overrides = new ModelOverrides(
      () => this.settings(),
      () => {
        const llm = this.owner.get('llm')
        if (!llm) throw new Error('DSH LLM service is unavailable')
        return llm
      },
      config.modelNamespace,
      () => AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(config.timeoutMs)]),
      this.isRow,
    )
    this.importer = new ModelImporter(
      () => this.settings(),
      () => {
        const llm = this.owner.get('llm')
        if (!llm) throw new Error('DSH LLM service is unavailable')
        return llm
      },
      config.modelNamespace,
      async () => {
        if (!this.catalog || Date.now() - this.fetchedAt >= config.cacheTtlMs) await this.refresh()
        return this.catalog
      },
      () => AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(config.timeoutMs)]),
      this.isRow,
    )
    const url = new URL(config.catalogUrl)
    if (url.protocol !== 'https:' || url.username || url.password) {
      throw new Error('catalogUrl must be an HTTPS URL without credentials')
    }
    ctx.effect(() => () => this.lifetime.abort(), 'model-metadata requests')
    ctx.plugin(MetadataController)
  }
  private settings() {
    const settings = this.owner.get('settings')
    if (!settings) throw new Error('DSH Settings service is unavailable')
    return settings
  }
  private priceNamespace() {
    const id = this.owner.fiber.entry?.options.id
    if (!id) throw new Error('Price persistence requires a Loader profile entry')
    return id
  }
  readModel(provider: string, id: string) {
    const route = this.routes(provider)!
    const { model, revision } = modelSnapshot(this.settings(), route, provider, id)
    return { model, revision, protectedPreset: route.declared !== true }
  }
  async candidates(id: string) {
    if (!this.catalog || Date.now() - this.fetchedAt >= this.config.cacheTtlMs) await this.refresh()
    return catalogCandidates(this.catalog, id)
  }
  listModels() {
    const sections = this.settings().describe({ redactSecrets: true })
    const section = sectionOf(sections, this.config.modelNamespace)
    if (!section) throw new Error('Model settings namespace is unavailable')
    const providers = (section.value as { providers?: Record<string, { models?: ModelFields[] }> }).providers ?? {}
    const listed = new Map<string, { provider: string; id: string; name: string }[]>()
    const add = (provider: string, models: unknown) => {
      if (!Array.isArray(models)) return
      listed.set(
        provider,
        (models as ModelFields[]).map((model) => ({ provider, id: model.id, name: model.name?.trim() || model.id })),
      )
    }
    for (const [provider, route] of Object.entries(providers)) add(provider, route.models)
    // A provider row that serves a route replaces the dictionary entry of the same route.
    for (const route of adapterRoutes(this.owner.get('llm'), this.config.modelNamespace, this.isRow)) {
      if (route.kind !== 'row') continue
      const profile = profileAt(sectionOf(sections, route.ns), route)
      if (profile) add(route.provider, profile.models)
    }
    return [...listed.values()].flat()
  }
  async batchReview(targets: ReviewOptions['targets'], currency: Currency = 'USD', pricingSource = 'models.dev') {
    const request = requestSchema.parse({ action: 'batchReview', targets, currency, pricingSource })
    if (request.action !== 'batchReview') throw new Error('Invalid batch review request')
    if (request.pricingSource === 'models.dev' && request.currency !== 'USD')
      throw new Error('Models.dev 仅提供 USD；人民币请选 basellm')
    const review = await reviewModels(
      this.settings(),
      this.config.modelNamespace,
      this.priceNamespace(),
      this.declaredProviders(),
      request,
      async () => {
        // Explicit batch checks fetch each selected catalog once, including cacheTtlMs: 0.
        const [metadata, native] = await Promise.allSettled([
          this.refresh().then((result) => ({ data: this.catalog, url: result.source, fetchedAt: result.fetchedAt })),
          request.pricingSource === 'basellm'
            ? this.refreshNative().then((result) => {
                this.nativeCatalog = result
                return { ...result, url: BASELLM_CATALOG_URL }
              })
            : Promise.resolve(undefined),
        ])
        const catalogs: ReviewCatalogs = { warnings: [] }
        if (metadata.status === 'fulfilled') {
          catalogs.metadata = metadata.value
          if (request.pricingSource === 'models.dev') catalogs.pricing = metadata.value
        } else catalogs.warnings.push(`Models.dev 未获取：${readableError(metadata.reason)}`)
        if (native.status === 'fulfilled') {
          if (native.value) catalogs.pricing = native.value
        } else catalogs.warnings.push(`basellm 未获取：${readableError(native.reason)}`)
        return catalogs
      },
      this.routes,
    )
    return this.batchEditor.capture(review, request.currency)
  }
  batchCommit(request: Extract<Request, { action: 'batchCommit' }>) {
    return this.batchEditor.commit(request)
  }
  private declaredProviders() {
    return new Set(
      adapterRoutes(this.owner.get('llm'), this.config.modelNamespace, this.isRow)
        .filter((row) => row.declared === true)
        .map((row) => row.provider),
    )
  }
  async previewConfigured(provider: string, id: string, catalogProvider = provider) {
    const snapshot = this.readModel(provider, id)
    return { ...(await this.preview(catalogProvider, snapshot.model)), revision: snapshot.revision }
  }
  async saveModel(
    provider: string,
    id: string,
    patch: ModelPatch,
    expectedRevision: number,
    acceptDefaultOutputCap = false,
    allowPresetOverride = false,
  ) {
    if (this.readModel(provider, id).protectedPreset && !allowPresetOverride) throw new Error('请明确开启覆盖预设参数')
    return saveModel(
      this.settings(),
      this.routes(provider)!,
      provider,
      id,
      patch,
      expectedRevision,
      acceptDefaultOutputCap,
      allowPresetOverride,
    )
  }
  readPrices(provider: string, id: string) {
    return readPrices(this.settings(), this.priceNamespace(), priceKey(this.config.modelNamespace, provider, id))
  }
  /** Explicit reference provider/model: never assume a reseller's catalog is the official rate. */
  async setPriceMultiplier(
    provider: string,
    id: string,
    referenceProvider: string,
    referenceModel: string,
    multiplier: number,
    expectedRevision: number,
    currency: Currency = 'USD',
    pricingSource = 'models.dev',
    quoteTicket?: string,
    reuseSavedReference = false,
  ) {
    this.readModel(provider, id)
    const saved = this.readPrices(provider, id).record
    const prior = saved?.currency === currency ? saved.reference : undefined
    const url = pricingSource === 'models.dev' ? this.config.catalogUrl : basellmProviderUrl(referenceProvider)
    const reference = quoteTicket
      ? this.readQuote(quoteTicket, currency, id)
      : reuseSavedReference
        ? prior
        : await this.priceReference(referenceProvider, referenceModel, currency, pricingSource)
    if (!reference) throw new Error('没有已保存的参考报价，请重新获取参考单价')
    if (
      reference.source.provider !== referenceProvider ||
      reference.source.model !== referenceModel ||
      (reference.source.url !== url && !(pricingSource === 'basellm' && reference.source.url === BASELLM_CATALOG_URL))
    )
      throw new Error('报价来源已变化，请重新获取参考单价')
    return saveMultiplier(
      this.settings(),
      this.priceNamespace(),
      priceKey(this.config.modelNamespace, provider, id),
      reference,
      multiplier,
      expectedRevision,
      currency,
    )
  }
  async useManualPrices(provider: string, id: string, expectedRevision: number) {
    this.readModel(provider, id)
    return persistManualPrices(
      this.settings(),
      this.priceNamespace(),
      priceKey(this.config.modelNamespace, provider, id),
      expectedRevision,
    )
  }
  /** Manual edits replace only specified rates; omitted rates remain intact. */
  async savePrices(provider: string, id: string, values: Prices, expectedRevision: number, currency: Currency = 'USD') {
    this.readModel(provider, id)
    return savePrices(
      this.settings(),
      this.priceNamespace(),
      priceKey(this.config.modelNamespace, provider, id),
      values,
      expectedRevision,
      undefined,
      currency,
    )
  }
  /** Catalog fill never overwrites existing rates, including manually configured zero. */
  async fillPrices(
    provider: string,
    id: string,
    expectedRevision: number,
    catalogProvider = provider,
    currency: Currency = 'USD',
    pricingSource = 'models.dev',
  ) {
    this.readModel(provider, id)
    const reference = await this.priceReference(catalogProvider, id, currency, pricingSource)
    return savePrices(
      this.settings(),
      this.priceNamespace(),
      priceKey(this.config.modelNamespace, provider, id),
      reference.prices,
      expectedRevision,
      reference.source,
      currency,
    )
  }
  private readQuote(ticket: string, currency: Currency, targetId?: string) {
    const quote = this.quotes.get(ticket)
    if (!quote || quote.expires < Date.now()) throw new Error('参考报价已过期，请重新获取参考单价')
    if (targetId !== undefined && quote.targetId !== targetId) throw new Error('报价模型不匹配，请重新获取参考单价')
    if (quote.currency !== currency) throw new Error('报价币种不匹配，请重新获取参考单价')
    return { prices: structuredClone(quote.prices), source: structuredClone(quote.source) }
  }
  private storeQuote(
    reference: { prices: Prices; source: PriceSource },
    currency: Currency,
    targetId: string,
    targetProvider?: string,
    modelRevision?: number,
    pricingSource?: string,
  ) {
    for (const [ticket, quote] of this.quotes) if (quote.expires < Date.now()) this.quotes.delete(ticket)
    if (this.quotes.size >= 128) this.quotes.delete(this.quotes.keys().next().value!)
    const ticket = randomUUID()
    this.quotes.set(ticket, {
      ...structuredClone(reference),
      currency,
      targetId,
      targetProvider,
      modelRevision,
      pricingSource,
      expires: Date.now() + 30 * 60_000,
    })
    return { ...reference, ticket }
  }
  async quotePrices(
    provider: string,
    id: string,
    currency: Currency,
    pricingSource: string,
    targetId = id,
    targetProvider?: string,
    forceRefresh = false,
  ) {
    const modelRevision = targetProvider ? this.readModel(targetProvider, targetId).revision : undefined
    return this.storeQuote(
      await this.priceReference(provider, id, currency, pricingSource, forceRefresh),
      currency,
      targetId,
      targetProvider,
      modelRevision,
      pricingSource,
    )
  }
  async rememberSource(request: Extract<Request, { action: 'mappingSave' }>) {
    const parsed = requestSchema.parse(request)
    if (parsed.action !== 'mappingSave') throw new Error('Invalid mapping request')
    const quote = this.quotes.get(parsed.quoteTicket)
    this.readQuote(parsed.quoteTicket, parsed.currency, parsed.id)
    if (
      !quote ||
      quote.targetProvider !== parsed.provider ||
      quote.modelRevision !== parsed.modelRevision ||
      quote.pricingSource !== parsed.pricingSource ||
      quote.source.provider === 'consensus' ||
      quote.source.method === 'consensus'
    )
      throw new Error('请为当前目标明确选择一个参考来源并重新获取报价')
    return this.sourceMappings.save(
      parsed.provider,
      parsed.id,
      {
        pricingSource: parsed.pricingSource,
        currency: parsed.currency,
        referenceProvider: quote.source.provider,
        referenceModel: quote.source.model,
      },
      parsed.revision,
      parsed.modelRevision,
    )
  }
  async useSourceMapping(
    provider: string,
    id: string,
    source: MappingSource,
    currency: Currency,
    revision: number,
    modelRevision: number,
  ) {
    const entry = this.sourceMappings.reference(provider, id, source, currency, revision, modelRevision)
    // User explicitly requests a fresh quotation; saved prices and matching policy are untouched.
    const quote = await this.quotePrices(
      entry.referenceProvider,
      entry.referenceModel,
      currency,
      source,
      id,
      provider,
      true,
    )
    this.sourceMappings.check(provider, id, revision, modelRevision)
    return quote
  }
  async recommend(provider: string, id: string, currency: Currency, pricingSource: string, forceRefresh = false) {
    const location = this.routes(provider)!
    const section = sectionOf(this.settings(), location.ns)
    const profile = profileAt(section, location) as { displayName?: string; baseURL?: string } | undefined
    if (!section || !profile) throw new Error('请先配置供应商')
    const modelRevision = section.revision
    const route = profile
    const hints = {
      provider,
      ...(route.displayName ? { name: route.displayName } : {}),
      ...(route.baseURL ? { baseURL: route.baseURL } : {}),
    }
    let metadataCatalog = this.catalog
    let metadataMessage: string | undefined
    try {
      if (forceRefresh || !this.catalog || Date.now() - this.fetchedAt >= this.config.cacheTtlMs) await this.refresh()
      metadataCatalog = this.catalog
    } catch (error) {
      if (pricingSource !== 'basellm') throw error
      // A failed refresh must not silently adopt stale metadata, nor block the
      // independent native-currency price source.
      metadataCatalog = undefined
      metadataMessage = `模型参数未获取：${readableError(error)}`
    }
    const metadata = recommendCatalog(metadataCatalog, id, hints)
    const result = {
      model: metadata.model,
      method: metadata.method,
      matches: metadata.matches,
      candidates: metadata.candidates,
      ...(metadataMessage ? { metadataMessage } : {}),
      ...(metadata.officialProviders
        ? { officialProviders: metadata.officialProviders, officialWeight: metadata.officialWeight }
        : {}),
      ...(metadata.reasoningProvider ? { reasoningProvider: metadata.reasoningProvider } : {}),
      ...(metadata.reasoningSupported === undefined ? {} : { reasoningSupported: metadata.reasoningSupported }),
    }
    try {
      let catalog = this.catalog,
        fetchedAt = this.fetchedAt,
        url = this.config.catalogUrl
      if (pricingSource === 'basellm') {
        url = BASELLM_CATALOG_URL
        if (
          forceRefresh ||
          !this.nativeCatalog ||
          Date.now() - this.nativeCatalog.fetchedAt >= this.config.cacheTtlMs
        ) {
          this.nativeCatalog = await this.refreshNative()
        }
        catalog = this.nativeCatalog.data
        fetchedAt = this.nativeCatalog.fetchedAt
      } else if (pricingSource !== 'models.dev' || currency !== 'USD')
        throw new Error('Models.dev 仅提供 USD；人民币请选 basellm')
      const { price, priceCandidates } =
        pricingSource === 'models.dev' && currency === 'USD' ? metadata : recommendCatalog(catalog, id, hints, currency)
      if (price.status !== 'reliable' || !price.prices) {
        const messages = {
          'no-exact-match': '没有匹配的参考价格',
          'no-valid-price': '没有可用的固定单价（可能缺失、分层或订阅计费）',
          'insufficient-support': '价格来源不足，未自动填价',
          conflict: '参考价格存在分歧，未自动填价',
        }
        return {
          ...result,
          priceCandidates,
          priceMessage:
            price.reason === 'insufficient-support'
              ? '仅 1 个价格来源，未自动填价'
              : messages[price.reason ?? 'no-valid-price'],
        }
      }
      const source: PriceSource = {
        url,
        provider: price.provider!,
        model: price.model!,
        fetchedAt,
        method: price.method as NonNullable<PriceSource['method']>,
        support: price.support,
        total: price.total,
        contributors: price.contributors,
      }
      return {
        ...result,
        priceCandidates,
        priceQuote: this.storeQuote(
          { prices: price.prices, source },
          currency,
          id,
          provider,
          modelRevision,
          pricingSource,
        ),
        priceMessage:
          price.method === 'single-source'
            ? `参考价：${price.provider}（CNY 单一来源参考价）`
            : price.method === 'consensus'
              ? `参考价：${price.support}/${price.total} 个来源一致`
              : `参考价：${price.provider}（${price.method === 'provider' ? '供应商匹配' : 'API 地址匹配'}）`,
      }
    } catch (error) {
      return {
        ...result,
        priceMessage: `参考价格未获取：${readableError(error)}`,
      }
    }
  }
  async savePriceDraft(
    provider: string,
    id: string,
    manual: Prices,
    quotes: Partial<Record<keyof Prices, string>>,
    expectedRevision: number,
    currency: Currency,
  ) {
    this.readModel(provider, id)
    const values = { ...manual }
    const origins: Partial<Record<keyof Prices, PriceSource>> = {}
    for (const key of Object.keys(quotes) as (keyof Prices)[]) {
      if (Object.hasOwn(manual, key)) throw new Error('同一单价不能同时来自手动输入和参考报价')
      const quote = this.readQuote(quotes[key]!, currency, id)
      const value = quote.prices[key]
      if (value === undefined) throw new Error('参考报价不包含此单价')
      values[key] = value
      origins[key] = quote.source
    }
    return savePrices(
      this.settings(),
      this.priceNamespace(),
      priceKey(this.config.modelNamespace, provider, id),
      values,
      expectedRevision,
      undefined,
      currency,
      origins,
    )
  }
  async priceReference(provider: string, id: string, currency: Currency, pricingSource: string, forceRefresh = false) {
    if (pricingSource === 'basellm') {
      const url = basellmProviderUrl(provider)
      const data = await fetchJson(url, this.requestSignal(), 'basellm')
      return { prices: nativePrices(data, id, currency), source: { url, provider, model: id, fetchedAt: Date.now() } }
    }
    if (pricingSource !== 'models.dev' || currency !== 'USD')
      throw new Error('Models.dev 仅提供 USD；人民币请选 basellm 或手动填写')
    if (forceRefresh || !this.catalog || Date.now() - this.fetchedAt >= this.config.cacheTtlMs) await this.refresh()
    const match = lookup(this.catalog, provider, id)
    if (!match) throw new Error('No exact reference price match')
    // Apply the same complexity guard to Models.dev prices.
    const data = (this.catalog as Record<string, unknown>)[provider]
    return {
      prices: nativePrices(data, id, currency),
      source: { url: this.config.catalogUrl, provider, model: id, fetchedAt: this.fetchedAt },
    }
  }
  private requestSignal() {
    return AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(this.config.timeoutMs)])
  }
  private async refreshNative() {
    if (this.nativePending) return this.nativePending
    const pending = (async () => {
      const data = await fetchJson(BASELLM_CATALOG_URL, this.requestSignal(), 'basellm')
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid basellm catalog')
      return { data, fetchedAt: Date.now() }
    })()
    this.nativePending = pending
    try {
      return await pending
    } finally {
      if (this.nativePending === pending) this.nativePending = undefined
    }
  }
  async refresh() {
    if (this.refreshPending) return this.refreshPending
    const pending = this.fetchCatalog()
    this.refreshPending = pending
    try {
      return await pending
    } finally {
      if (this.refreshPending === pending) this.refreshPending = undefined
    }
  }
  private async fetchCatalog() {
    const catalog = await fetchJson(this.config.catalogUrl, this.requestSignal())
    if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) {
      throw new Error('Model catalog must be a provider-keyed object')
    }
    this.catalog = catalog
    this.fetchedAt = Date.now()
    return { fetchedAt: this.fetchedAt, source: this.config.catalogUrl }
  }
  async preview(provider: string, current: ModelFields) {
    if (!this.catalog || Date.now() - this.fetchedAt >= this.config.cacheTtlMs) await this.refresh()
    const match = lookup(this.catalog, provider, current.id)
    if (!match) return { matched: false as const, provider, id: current.id }
    return {
      matched: true as const,
      ...preview(current, match),
      source: this.config.catalogUrl,
      fetchedAt: this.fetchedAt,
    }
  }
}
