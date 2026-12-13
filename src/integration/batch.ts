import { randomUUID } from 'node:crypto'
import type { SettingsDescriptor, SettingsPathOp } from '@deepseek-ai/dsh-settings'
import { editableFields, prices, requestSchema, type Reply, type Request } from '../wire.js'
import { MAX_PRICE } from '../core/limits.js'
import { readableError } from '../core/errors.js'
import { PRICE_KEYS, object, priceKey, readModel, readPrices } from './settings.js'
import type { Currency, ModelPatch, PriceRecord, PriceSource, SettingsPort } from './settings.js'
import { dictRoutes, redactedWithin, type RouteResolver } from './routes.js'
import type { ReviewResult } from './review.js'

type Review = NonNullable<Reply['batchReview']>
/** One model namespace's single mutation; DSH 0.3 provider rows each own a namespace. */
type ModelWrite = {
  ns: string
  ops: SettingsPathOp[]
  /** The namespace's complete value after this write, used to confirm what was persisted. */
  expected: unknown
  revision: number
  done: boolean
}
type Commit = Extract<Request, { action: 'batchCommit' }>
type Result = NonNullable<Reply['batchSaved']>
type Prepared = {
  signature: string
  models: ModelWrite[]
  priceOps: SettingsPathOp[]
}
type Plan = {
  review: Review
  /** Revision of every model namespace the review read, keyed by namespace. */
  modelRevisions: Record<string, number>
  currency: Currency
  priceNamespace: string
  expiresAt: number
  busy: boolean
  prepared?: Prepared
  result?: Result
}
const targetKey = (row: { provider: string; id: string }) => JSON.stringify([row.provider, row.id])
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `${JSON.stringify(key)}:${canonical(value)}`)
      .join(',')}}`
  return JSON.stringify(value) ?? 'undefined'
}
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b)

/** Bounded, host-owned plans. Commit accepts field names only; values and provenance never come from the client. */
export class BatchEditor {
  private readonly plans = new Map<string, Plan>()
  constructor(
    private readonly settings: () => SettingsPort,
    private readonly modelNamespace: string,
    private readonly priceNamespace: () => string,
    private readonly declaredProviders: () => ReadonlySet<string>,
    private readonly routes: RouteResolver = dictRoutes(modelNamespace),
  ) {}
  capture(input: Review | ReviewResult, currency: Currency): Review {
    const { modelRevisions, ...review } = input as ReviewResult
    const revisions = modelRevisions ?? { [this.modelNamespace]: review.modelRevision }
    for (const [key, plan] of this.plans) if (!plan.busy && plan.expiresAt <= Date.now()) this.plans.delete(key)
    if (this.plans.size >= 20) {
      const oldest = [...this.plans].find(([, plan]) => !plan.busy)
      if (!oldest) throw new Error('批量保存计划繁忙，请稍后重试')
      this.plans.delete(oldest[0])
    }
    const ticket = randomUUID()
    const expiresAt = Date.now() + 15 * 60_000
    const result = { ...structuredClone(review), ticket, expiresAt, writable: this.settings().writable }
    this.plans.set(ticket, {
      review: structuredClone(result),
      modelRevisions: structuredClone(revisions),
      currency,
      priceNamespace: this.priceNamespace(),
      expiresAt,
      busy: false,
    })
    return result
  }
  private sections() {
    const settings = this.settings()
    const sections = structuredClone(settings.describe({ redactSecrets: true }))
    const model = sections.find((row) => row.ns === this.modelNamespace)
    const price = sections.find((row) => row.ns === this.priceNamespace())
    if (!model || !price || model.ns === price.ns) throw new Error('批量保存的模型或价格命名空间不可用')
    const snapshot: SettingsPort = {
      describe: () => sections,
      writable: false,
      mutate: () => {
        throw new Error('预校验不写入配置')
      },
    }
    return { sections, model, price, snapshot }
  }
  /** Each model namespace must still be at the revision the plan read, or at the one its own write produced. */
  private assertRevisions(plan: Plan, sections: SettingsDescriptor[], price: SettingsDescriptor) {
    const done = new Map((plan.prepared?.models ?? []).map((write) => [write.ns, write]))
    for (const [ns, revision] of Object.entries(plan.modelRevisions)) {
      const current = sections.find((row) => row.ns === ns)
      const write = done.get(ns)
      const expected = write?.done ? write.revision : revision
      if (current?.revision !== expected) throw new Error('配置已变化，请重新获取批量预览；不会覆盖外部修改')
    }
    if (price.revision !== plan.review.priceRevision)
      throw new Error('配置已变化，请重新获取批量预览；不会覆盖外部修改')
  }
  private prepare(plan: Plan, request: Commit, signature: string): Prepared {
    const { sections, price, snapshot } = this.sections()
    this.assertRevisions(plan, sections, price)
    const declared = this.declaredProviders()
    // Keyed by the models array path within its namespace; one array replacement per route.
    const modelGroups = new Map<string, { ns: string; path: string[]; models: unknown[] }>()
    const priceOps: SettingsPathOp[] = []
    const seen = new Set<string>()
    for (const selection of request.selections) {
      const key = targetKey(selection)
      if (seen.has(key)) throw new Error('批量保存不能重复选择同一模型')
      seen.add(key)
      const row = plan.review.rows.find((row) => targetKey(row) === key)
      if (!row || row.error) throw new Error('选择的模型不在本次可用预览中')
      if (
        new Set(selection.fields).size !== selection.fields.length ||
        new Set(selection.prices).size !== selection.prices.length
      )
        throw new Error('批量保存不能重复选择字段')
      if (!selection.fields.length && !selection.prices.length && !selection.updateReference)
        throw new Error('请选择需要保存的字段')
      const location = this.routes(selection.provider)!
      if (!Object.hasOwn(plan.modelRevisions, location.ns)) throw new Error('供应商配置位置已变化，请重新获取批量预览')
      const current = readModel(snapshot, location, selection.provider, selection.id)
      if (selection.fields.length) {
        if ((!declared.has(selection.provider) || row.protectedPreset) && !request.allowPresetOverride)
          throw new Error('请明确允许本次批量覆盖预设参数')
        const patch: ModelPatch = {}
        for (const key of selection.fields) {
          const field = row.parameters.find((field) => field.key === key)
          if (!field || (request.mode === 'fill' && !field.selected)) throw new Error('字段不属于本次补全或更新建议')
          Object.assign(patch, { [key]: JSON.parse(field.after) })
        }
        editableFields.parse(patch)
        if (
          patch.maxTokens !== undefined &&
          patch.maxTokens !== current.model.maxTokens &&
          !request.acceptDefaultOutputCap
        )
          throw new Error('请确认批量最大输出变化同时更新默认请求输出上限')
        if (redactedWithin(current.section, current.path)) throw new Error('模型列表含脱敏字段，不能批量替换')
        const groupKey = JSON.stringify([current.ns, current.path])
        const group = modelGroups.get(groupKey) ?? {
          ns: current.ns,
          path: current.path,
          models: structuredClone(current.models),
        }
        group.models[current.index] = { ...object(group.models[current.index]), ...patch }
        modelGroups.set(groupKey, group)
      }
      if (selection.prices.length || selection.updateReference) {
        const key = priceKey(this.modelNamespace, selection.provider, selection.id)
        const { record } = readPrices(snapshot, this.priceNamespace(), key)
        if (record && record.currency !== plan.currency) throw new Error('报价币种与保存记录不匹配')
        const source = row.referenceSource as PriceSource | undefined
        if (!source) throw new Error('本次预览没有可保存的参考报价')
        const url = new URL(source.url)
        if (
          url.protocol !== 'https:' ||
          url.username ||
          url.password ||
          !Number.isSafeInteger(source.fetchedAt) ||
          source.fetchedAt < 0
        )
          throw new Error('无效的参考报价来源')
        let next: PriceRecord
        if (record?.mode === 'multiplier') {
          if (
            selection.prices.length ||
            !selection.updateReference ||
            request.mode !== 'update' ||
            !row.referenceUpdateAvailable
          )
            throw new Error('倍率模型只能在更新模式下确认更新整份可用参考快照')
          const reference = prices.parse(row.referencePrices)
          const multiplier = record.multiplier
          if (
            reference.input === undefined ||
            reference.output === undefined ||
            multiplier === undefined ||
            !Number.isFinite(multiplier) ||
            multiplier < 0
          )
            throw new Error('倍率参考或倍率无效')
          for (const key of PRICE_KEYS) {
            if (record.reference?.prices[key] !== undefined && reference[key] === undefined)
              throw new Error('新快照缺少已保存的倍率价格项')
            if (
              reference[key] !== undefined &&
              (reference[key]! > MAX_PRICE ||
                !Number.isFinite(reference[key]! * multiplier) ||
                reference[key]! * multiplier > MAX_PRICE)
            )
              throw new Error('倍率价格超出支持范围')
          }
          next = {
            ...record,
            reference: {
              prices: reference as NonNullable<PriceRecord['reference']>['prices'],
              source: structuredClone(source),
            },
          }
        } else {
          if (selection.updateReference) throw new Error('直接单价不能更新倍率参考快照')
          next = {
            ...record,
            currency: plan.currency,
            unit: 'per-million-tokens',
            mode: 'manual',
            rates: structuredClone(record?.rates ?? {}),
          }
          for (const key of selection.prices) {
            const field = row.priceChanges.find((field) => field.key === key)
            if (
              !field ||
              (request.mode === 'fill' && !field.selected) ||
              field.after > MAX_PRICE ||
              !Number.isFinite(field.after) ||
              field.after < 0
            )
              throw new Error('单价不属于本次有效补全或更新建议')
            next.rates[key] = {
              value: field.after,
              origin: 'catalog',
              updatedAt: Date.now(),
              source: structuredClone(source),
            }
          }
        }
        priceOps.push({ op: 'set', path: ['prices', key], value: next })
      }
    }
    const models = new Map<string, ModelWrite>()
    for (const group of modelGroups.values()) {
      const section = sections.find((row) => row.ns === group.ns)!
      const write = models.get(group.ns) ?? {
        ns: group.ns,
        ops: [],
        expected: structuredClone(section.value),
        revision: section.revision,
        done: false,
      }
      write.ops.push({ op: 'set', path: group.path, value: group.models })
      // Apply the same replacement to the expected value so the persisted result can be confirmed.
      const parent = group.path.slice(0, -1).reduce((node, key) => object(object(node)[key]), write.expected)
      object(parent)[group.path.at(-1)!] = group.models
      models.set(group.ns, write)
    }
    // The adapter dictionary first, then provider rows in a stable order.
    const ordered = [...models.values()].sort(
      (a, b) => Number(b.ns === this.modelNamespace) - Number(a.ns === this.modelNamespace) || a.ns.localeCompare(b.ns),
    )
    return { signature, models: ordered, priceOps }
  }
  async commit(input: Commit): Promise<Result> {
    const request = requestSchema.parse(input)
    if (request.action !== 'batchCommit') throw new Error('Invalid batch commit request')
    const plan = this.plans.get(request.ticket)
    if (!plan || plan.expiresAt <= Date.now()) throw new Error('批量保存计划已过期或被淘汰，请重新获取预览')
    if (plan.priceNamespace !== this.priceNamespace()) throw new Error('价格命名空间已变化，请重新获取预览')
    if (plan.busy) throw new Error('此批量计划正在保存，请等待结果')
    const signature = JSON.stringify({ mode: request.mode, selections: request.selections })
    if (plan.prepared && plan.prepared.signature !== signature)
      throw new Error('保存已开始，请保留原选择重试，或重新获取预览')
    if (plan.result?.complete) return structuredClone(plan.result)
    if (!this.settings().writable) throw new Error('Settings are read-only')
    plan.busy = true
    try {
      const prepared = plan.prepared ?? this.prepare(plan, request, signature)
      const { sections, price } = this.sections()
      this.assertRevisions(plan, sections, price)
      const pending = () => prepared.models.filter((write) => !write.done)
      if (pending().length) {
        const declared = this.declaredProviders()
        if (
          request.selections.some(
            (row) =>
              row.fields.length &&
              (!declared.has(row.provider) ||
                plan.review.rows.find((target) => targetKey(target) === targetKey(row))?.protectedPreset),
          ) &&
          !request.allowPresetOverride
        )
          throw new Error('请明确允许本次批量覆盖预设参数')
        if (request.selections.some((row) => row.fields.includes('maxTokens')) && !request.acceptDefaultOutputCap)
          throw new Error('请确认批量最大输出变化同时更新默认请求输出上限')
        for (const write of pending()) {
          const section = sections.find((row) => row.ns === write.ns)
          if (!section || write.ops.some((op) => redactedWithin(section, op.path as string[])))
            throw new Error('模型列表含脱敏字段，不能批量替换')
        }
      }
      plan.prepared = prepared
      const anyDone = () => prepared.models.some((write) => write.done)
      const modelState = (): Result['models'] =>
        !prepared.models.length ? 'skipped' : pending().length ? 'pending' : 'saved'
      let models: Result['models'] = modelState()
      let prices: Result['prices'] = prepared.priceOps.length ? 'pending' : 'skipped'
      let stage: 'models' | 'prices' = 'models'
      try {
        for (const write of pending()) {
          await this.settings().mutate(write.ns, write.ops, write.revision)
          write.done = true
          const after = this.settings()
            .describe({ redactSecrets: true })
            .find((row) => row.ns === write.ns)
          if (!after || !same(after.value, write.expected)) throw new Error('参数写入后配置再次变化，请重新获取预览')
          write.revision = after.revision
        }
        models = modelState()
        stage = 'prices'
        if (prepared.priceOps.length) {
          if (plan.expiresAt <= Date.now()) throw new Error('保存计划已过期，请重新获取预览')
          const { sections, price } = this.sections()
          this.assertRevisions(plan, sections, price)
          await this.settings().mutate(this.priceNamespace(), prepared.priceOps, plan.review.priceRevision)
          prices = 'saved'
        }
        return this.remember(plan, {
          models,
          prices,
          complete: true,
          retryable: false,
          message: '已保存本批选中参数和定价。',
        })
      } catch (error) {
        if (stage === 'models') models = pending().length ? 'failed' : 'saved'
        if (stage === 'prices') prices = 'failed'
        let retryable = false
        try {
          const { sections, price } = this.sections()
          this.assertRevisions(plan, sections, price)
          retryable =
            plan.expiresAt > Date.now() &&
            prepared.models.every(
              (write) => !write.done || same(sections.find((row) => row.ns === write.ns)?.value, write.expected),
            )
        } catch {
          /* An ambiguous or conflicting write requires a fresh preview; never adopt a newer revision. */
        }
        const partial = anyDone() && pending().length ? '部分供应商的模型参数已保存，' : ''
        return this.remember(plan, {
          models,
          prices,
          complete: false,
          retryable,
          message: `${partial || (anyDone() ? '模型参数已保存，' : '本批保存未完成，')}未完成的选择已保留。${readableError(error)}${retryable ? ' 可按原报价重试。' : ' 请重新获取预览，不会覆盖外部修改。'}`,
        })
      }
    } finally {
      plan.busy = false
    }
  }
  private remember(plan: Plan, result: Result) {
    plan.result = structuredClone(result)
    return result
  }
}
