import { randomUUID } from 'node:crypto'
import { officialSource } from '../core/preferred-source.js'
import type Llm from '@deepseek-ai/dsh-llm'
import { lookup, preview, type ModelFields } from '../core/catalog.js'
import { object, type SettingsPort } from './settings.js'
import { catalogCandidates, differences, fieldKeys, type FieldKey } from '../core/diff.js'
import { MAX_DISCOVERED_MODELS, MAX_MODEL_NAME_LENGTH } from '../core/limits.js'
import {
  adapterRoutes,
  noRows,
  profileAt,
  redactedWithin,
  section as sectionOf,
  type RouteLocation,
  type RowCheck,
} from './routes.js'

type LlmPort = Pick<Llm, 'listConfigurableProviders' | 'discoverModels'>
type Selection = { id: string; catalogProvider?: string | undefined }
type Candidate = {
  model: ModelFields
  existing: boolean
  candidates: string[]
  details: ReturnType<typeof catalogCandidates>
  selected?: string
}
type Session = {
  provider: string
  /** Namespace that held the route at discovery; a route that moves invalidates the preview. */
  ns: string
  revision: number
  expires: number
  rows: Candidate[]
  catalog: unknown
  plan?: ModelFields[]
  suggestions?: ModelFields[]
}

/** Import previews are host-owned snapshots, never client-supplied configuration arrays. */
export class ModelImporter {
  private sessions = new Map<string, Session>()
  private pruneExpired() {
    for (const [key, session] of this.sessions) if (session.expires < Date.now()) this.sessions.delete(key)
  }
  constructor(
    private settings: () => SettingsPort,
    private llm: () => LlmPort,
    private ns: string,
    private catalog: () => Promise<unknown>,
    private signal: () => AbortSignal,
    private isRow: RowCheck = noRows,
  ) {}

  /** Configured routes from the adapter dictionary and, on DSH 0.3, its provider rows. */
  private located() {
    const sections = this.settings().describe({ redactSecrets: true })
    return adapterRoutes(this.llm(), this.ns, this.isRow).flatMap((location) => {
      const section = sectionOf(sections, location.ns)
      const profile = profileAt(section, location)
      return section && profile ? [{ location, section, profile }] : []
    })
  }

  routes() {
    return this.located().map(({ location, profile }) => ({
      provider: location.provider,
      name: location.displayName,
      protectedPreset: location.declared !== true,
      inherited:
        location.declared === false && (!Array.isArray(profile.models) || (profile.models as unknown[]).length === 0),
    }))
  }

  private snapshot(provider: string) {
    const found = this.located().find((row) => row.location.provider === provider)
    if (!found) throw new Error('请先在 DSH 中配置此供应商')
    const { location, section, profile } = found
    const protectedPreset = location.declared !== true
    if (profile.models !== undefined && !Array.isArray(profile.models)) throw new Error('Invalid model list')
    if ((!Array.isArray(profile.models) || profile.models.length === 0) && protectedPreset)
      throw new Error('继承内置目录请使用单模型覆盖入口，避免替换整个目录')
    return {
      location,
      section,
      profile,
      models: (profile.models ?? []) as unknown[],
      protectedPreset,
      path: [...location.base, 'models'],
    }
  }
  private static discoveryNamespace(location: RouteLocation, adapterNs: string) {
    // Discovery is registered once per adapter; its stored profile resolves provider rows as well.
    return location.kind === 'row' ? adapterNs : location.ns
  }

  async discover(provider: string) {
    const current = this.snapshot(provider)
    const request = {
      provider,
      ...(typeof current.profile.api === 'string' ? { api: current.profile.api } : {}),
      ...(typeof current.profile.baseURL === 'string' ? { baseURL: current.profile.baseURL } : {}),
    }
    // Stored secrets/headers are resolved by the official adapter, not by this plugin.
    let discovered
    try {
      discovered = await this.llm().discoverModels(
        ModelImporter.discoveryNamespace(current.location, this.ns),
        request,
        this.signal(),
      )
    } catch {
      throw new Error('获取模型失败，请检查 DSH 中的协议、地址及凭据；该协议也可能不支持模型发现')
    }
    let catalog: unknown
    let warning: string | undefined
    try {
      catalog = await this.catalog()
    } catch {
      warning = '参考目录获取失败：可仅导入上游信息，或重新获取后匹配'
    }
    const providers = catalog && typeof catalog === 'object' && !Array.isArray(catalog) ? Object.keys(catalog) : []
    const seen = new Set<string>()
    const existing = new Set(current.models.map((row) => object(row).id))
    const rows: Candidate[] = []
    if (discovered.length > MAX_DISCOVERED_MODELS)
      warning = [
        warning,
        `上游返回 ${discovered.length} 个模型，仅展示前 ${MAX_DISCOVERED_MODELS} 项；其余模型请在 DSH 中手动添加`,
      ]
        .filter(Boolean)
        .join('；')
    for (const item of discovered.slice(0, MAX_DISCOVERED_MODELS)) {
      if (!item.id.trim() || item.id.length > 512 || seen.has(item.id)) continue
      seen.add(item.id)
      const model: ModelFields = { id: item.id }
      if (item.name && item.name !== item.id && item.name.length <= MAX_MODEL_NAME_LENGTH) model.name = item.name
      for (const key of ['contextWindow', 'maxTokens'] as const)
        if (Number.isSafeInteger(item[key]) && item[key]! > 0) model[key] = item[key]!
      const input = item.inputModalities?.filter(
        (value): value is 'text' | 'image' => value === 'text' || value === 'image',
      )
      if (input?.length) model.input = [...new Set(input)]
      const candidates = providers.filter((source) => lookup(catalog, source, item.id) !== undefined)
      const selected =
        officialSource(
          item.id,
          candidates.map((provider) => ({ provider })),
        )?.provider ?? (candidates.includes(provider) ? provider : candidates.length === 1 ? candidates[0] : undefined)
      rows.push({
        model,
        existing: existing.has(item.id),
        candidates,
        details: catalogCandidates(catalog, item.id),
        ...(selected ? { selected } : {}),
      })
    }
    const ticket = randomUUID()
    // Enforce after awaited discovery, including concurrent callers and full plan caches.
    this.pruneExpired()
    while (this.sessions.size >= 20) this.sessions.delete(this.sessions.keys().next().value!)
    this.sessions.set(ticket, {
      provider,
      ns: current.section.ns,
      revision: current.section.revision,
      expires: Date.now() + 15 * 60_000,
      rows,
      catalog,
    })
    return { ticket, rows, protectedPreset: current.protectedPreset, ...(warning ? { warning } : {}) }
  }

  private session(ticket: string) {
    const session = this.sessions.get(ticket)
    if (!session || session.expires < Date.now()) throw new Error('导入预览已过期，请重新获取模型')
    const current = this.snapshot(session.provider)
    if (current.section.ns !== session.ns || current.section.revision !== session.revision)
      throw new Error('配置已变化，请重新获取模型并预览')
    return { session, current }
  }

  plan(ticket: string, selections: Selection[]) {
    this.pruneExpired()
    const { session, current } = this.session(ticket)
    if (
      !selections.length ||
      selections.length > 500 ||
      new Set(selections.map((row) => row.id)).size !== selections.length
    )
      throw new Error('请选择 1–500 个不同模型')
    const rows = selections.map((selection) => {
      const row = session.rows.find((row) => row.model.id === selection.id)
      if (!row || row.existing) throw new Error('只能导入上游列表中尚未配置的模型')
      if (selection.catalogProvider && !row.candidates.includes(selection.catalogProvider))
        throw new Error('无效的参考供应商')
      const match = selection.catalogProvider
        ? lookup(session.catalog, selection.catalogProvider, selection.id)
        : undefined
      const previewed = match ? preview(row.model, match) : undefined
      return {
        model: previewed?.proposed ?? structuredClone(row.model),
        current: structuredClone(row.model),
        suggested: match?.model ?? structuredClone(row.model),
        differences: differences(row.model, match?.model ?? row.model),
        source: selection.catalogProvider ?? 'upstream',
        changes: previewed?.changes ?? [],
      }
    })
    // A new token binds save to this exact preview even if another client revises its selection.
    const planTicket = randomUUID()
    // Retain recent immutable previews for other windows, evict the oldest plan at capacity.
    if (this.sessions.size >= 40) {
      const oldestPlan = [...this.sessions].find(([, value]) => value.plan)
      if (!oldestPlan) throw new Error('导入预览过多，请重新获取模型后重试')
      this.sessions.delete(oldestPlan[0])
    }
    this.sessions.set(planTicket, {
      ...session,
      plan: rows.map((row) => structuredClone(row.model)),
      suggestions: rows.map((row) => structuredClone(row.suggested)),
    })
    return {
      ticket: planTicket,
      rows,
      protectedPreset: current.protectedPreset,
      requiresOutputConsent: rows.some((row) => row.model.maxTokens !== undefined),
    }
  }

  async commit(
    ticket: string,
    acceptDefaultOutputCap: boolean,
    allowPresetOverride: boolean,
    choices?: { id: string; fields: FieldKey[] }[],
  ) {
    const { session, current } = this.session(ticket)
    if (!session.plan) throw new Error('请先预览导入参数')
    let final = structuredClone(session.plan)
    if (choices) {
      if (choices.length !== final.length || new Set(choices.map((row) => row.id)).size !== final.length)
        throw new Error('Invalid field selection')
      final = final.map((planned) => {
        const selection = choices.find((row) => row.id === planned.id)
        const baseline = session.rows.find((row) => row.model.id === planned.id)!.model
        const suggested = session.suggestions?.find((row) => row.id === planned.id)
        if (
          !selection ||
          !suggested ||
          selection.fields.some((key) => !fieldKeys.includes(key) || suggested[key] === undefined)
        )
          throw new Error('Invalid field selection')
        const model = structuredClone(baseline)
        for (const key of selection.fields) Object.assign(model, { [key]: structuredClone(suggested[key]) })
        return model
      })
    }
    if (!this.settings().writable) throw new Error('Settings are read-only')
    if (current.protectedPreset && !allowPresetOverride) throw new Error('请明确允许修改内置预设')
    if (final.some((row) => row.maxTokens !== undefined) && !acceptDefaultOutputCap)
      throw new Error('请确认最大输出也会设置默认请求输出上限')
    const path = current.path
    if (redactedWithin(current.section, path)) throw new Error('Model list contains redacted fields')
    const ids = new Set(current.models.map((row) => object(row).id))
    if (session.plan.some((row) => ids.has(row.id))) throw new Error('模型已存在，请重新预览')
    await this.settings().mutate(
      current.section.ns,
      [{ op: 'set', path, value: [...structuredClone(current.models), ...final] }],
      session.revision,
    )
    this.sessions.delete(ticket)
    return session.plan.length
  }
}
