import type Llm from '@deepseek-ai/dsh-llm'
import type { SettingsDescriptor } from '@deepseek-ai/dsh-settings'
import { object, type SettingsPort } from './settings.js'

/**
 * Where one provider route's profile lives in Settings.
 *
 * - `dict`: an entry of the adapter's `providers` dictionary, at
 *   `[modelNamespace] providers.<provider>`.
 * - `row`: a DSH 0.3 llm-pi-ai provider row; the row's own Loader entry is the
 *   namespace and its whole section is the profile.
 *
 * Model, override and price paths are built from `base`, so callers never
 * assume the dictionary layout.
 */
export interface RouteLocation {
  provider: string
  ns: string
  base: readonly string[]
  kind: 'dict' | 'row'
  /** Adapter-reported: true for a hand-declared route, false for a catalog route, undefined when unknown. */
  declared: boolean | undefined
  displayName: string
}
export type DirectoryPort = Pick<Llm, 'listConfigurableProviders'>
export type RouteResolver = (provider: string) => RouteLocation | undefined
/** Whether a Loader entry runs the llm-pi-ai provider-row plugin; other adapters' sections are never edited. */
export type RowCheck = (ns: string) => boolean
export const PROVIDER_ROW_PLUGIN = 'llm-pi-ai-provider'
/** No Loader means no verified rows: the 0.2.x dictionary layout only. */
export const noRows: RowCheck = () => false

/** Rows are verified against the running plugin, not inferred from the directory's path shape alone. */
export function loaderRowCheck(
  loader: () =>
    { entries(): Iterable<{ options: { id: string }; fiber?: { runtime?: { name?: string } | null } }> } | undefined,
): RowCheck {
  return (ns) => {
    const entries = loader()?.entries()
    if (!entries) return false
    for (const entry of entries) if (entry.options.id === ns) return entry.fiber?.runtime?.name === PROVIDER_ROW_PLUGIN
    return false
  }
}

/** Route locations the host directory reports for this adapter's dictionary and its provider rows. */
export function adapterRoutes(
  directory: DirectoryPort | undefined,
  modelNamespace: string,
  isRow: RowCheck = noRows,
): RouteLocation[] {
  if (!directory) return []
  const rows: RouteLocation[] = []
  for (const row of directory.listConfigurableProviders()) {
    const dict =
      row.settingsNs === modelNamespace &&
      row.settingsPath.length === 2 &&
      row.settingsPath[0] === 'providers' &&
      row.settingsPath[1] === row.provider
    // A provider row is a section of its own; any other namespace or path shape is not ours to edit.
    const providerRow = row.settingsNs !== modelNamespace && row.settingsPath.length === 0 && isRow(row.settingsNs)
    if (!dict && !providerRow) continue
    rows.push({
      provider: row.provider,
      ns: row.settingsNs,
      base: dict ? ['providers', row.provider] : [],
      kind: dict ? 'dict' : 'row',
      declared: row.declared,
      displayName: row.displayName,
    })
  }
  return rows
}

/**
 * Resolve one route. Rows are trusted only when the host directory reports
 * them; without a directory every route falls back to the dictionary, which is
 * the 0.2.x layout and what direct host callers used before rows existed.
 */
export function routeResolver(
  directory: () => DirectoryPort | undefined,
  modelNamespace: string,
  isRow: RowCheck = noRows,
): RouteResolver {
  return (provider) => {
    const reported = adapterRoutes(directory(), modelNamespace, isRow).find((row) => row.provider === provider)
    if (reported) return reported
    return {
      provider,
      ns: modelNamespace,
      base: ['providers', provider],
      kind: 'dict',
      declared: undefined,
      displayName: provider,
    }
  }
}

/** Fallback for callers that have no host directory: the 0.2.x dictionary layout. */
export const dictRoutes =
  (modelNamespace: string): RouteResolver =>
  (provider) => ({
    provider,
    ns: modelNamespace,
    base: ['providers', provider],
    kind: 'dict',
    declared: undefined,
    displayName: provider,
  })

export function section(settings: SettingsPort | SettingsDescriptor[], ns: string) {
  const rows = Array.isArray(settings) ? settings : settings.describe({ redactSecrets: true })
  return rows.find((row) => row.ns === ns)
}

/** The route's profile object, or undefined when the section or the dictionary entry is absent. */
export function profileAt(descriptor: SettingsDescriptor | undefined, route: RouteLocation) {
  if (!descriptor) return undefined
  let node: unknown = descriptor.value
  for (const key of route.base) {
    const parent = object(node ?? {})
    if (!Object.hasOwn(parent, key)) return undefined
    node = parent[key]
  }
  return object(node ?? {})
}

export const pathStartsWith = (path: readonly PropertyKey[], prefix: readonly PropertyKey[]) =>
  prefix.every((part, index) => path[index] === part)

/** Whether a redacted secret lies inside `prefix` (or at it). */
export const redactedWithin = (descriptor: SettingsDescriptor, prefix: readonly string[]) =>
  descriptor.secrets?.some((secret) => pathStartsWith(secret.path, prefix)) ?? false
