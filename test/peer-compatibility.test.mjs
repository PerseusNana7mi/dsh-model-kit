import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { evaluatePluginCompatibility } from '@deepseek-ai/dsh-app-boot'

// Use the host's own SemVer dependency, both with npm defaults and host options.
const semver = createRequire(import.meta.resolve('@deepseek-ai/dsh-app-boot'))('semver')
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const peers = Object.entries(manifest.peerDependencies).filter(([name]) => name.startsWith('@deepseek-ai/dsh-'))
const baseline = manifest.devDependencies['@deepseek-ai/dsh-app-boot']
const lock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'))

test('DSH peers admit the supported release line without a version exemption', () => {
  for (const version of ['0.2.0-rc.2', '0.2.0-rc.3', '0.2.0', '0.2.1-alpha.1', '0.2.1-rc.2', '0.2.1', '0.2.9']) {
    assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined, version)
    for (const [name, range] of peers) {
      assert.ok(semver.satisfies(version, range), `${name} must also pass npm's default rules for ${version}`)
    }
  }
  // 0.2.2 prereleases are admitted by npm from rc.1, the first verified one.
  for (const version of ['0.2.2-rc.1', '0.2.2-rc.5', '0.2.2']) {
    assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined)
    for (const [name, range] of peers) {
      assert.ok(semver.satisfies(version, range), `${name} must also pass npm's default rules for ${version}`)
    }
  }
  // 0.3.0 prereleases are admitted by npm from rc.1, the first verified one.
  for (const version of ['0.3.0-rc.1', '0.3.0-rc.4', '0.3.0', '0.3.1', '0.3.9']) {
    assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined, version)
    for (const [name, range] of peers) {
      assert.ok(semver.satisfies(version, range), `${name} must also pass npm's default rules for ${version}`)
    }
  }
  // DSH opts into other patch prereleases; npm requires each new base explicitly.
  for (const version of ['0.2.2-alpha.2', '0.2.3-alpha.1', '0.3.1-alpha.1']) {
    assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined)
    assert.equal(semver.satisfies(version, manifest.engines.dsh), false)
  }
})

test('DSH peers reject older runtimes, unverified 0.3.0 prereleases and the next minor', () => {
  for (const version of ['0.1.9', '0.2.0-alpha.1', '0.2.0-rc.1', '0.4.0-alpha.1', '0.4.0', '1.0.0']) {
    const issue = evaluatePluginCompatibility(manifest, {}, version)
    assert.ok(issue, version)
    assert.equal(issue.exempted, false)
    assert.deepEqual(issue.requirements, { 'engines.dsh': manifest.engines.dsh })
    for (const [, range] of peers) assert.equal(semver.satisfies(version, range), false, version)
  }
  // 0.3.0-alpha.1 predates the verified rc.1 baseline; both DSH and npm refuse it.
  assert.ok(evaluatePluginCompatibility(manifest, {}, '0.3.0-alpha.1'))
  for (const [, range] of peers) assert.equal(semver.satisfies('0.3.0-alpha.1', range), false)
})

test('engine precedence and peer fallback are explicit', () => {
  const incompatiblePeers = { ...manifest, peerDependencies: { '@deepseek-ai/dsh-llm': '^0.4.0' } }
  const result = evaluatePluginCompatibility(incompatiblePeers, {}, baseline)
  assert.equal(result, undefined)

  const incompatibleEngine = { ...manifest, engines: { ...manifest.engines, dsh: '^0.4.0' } }
  const rejected = evaluatePluginCompatibility(incompatibleEngine, {}, baseline)
  assert.deepEqual(rejected.requirements, { 'engines.dsh': '^0.4.0' })

  const { engines, ...noEngine } = incompatiblePeers
  const fallback = evaluatePluginCompatibility(noEngine, {}, baseline)
  assert.deepEqual(fallback.requirements, incompatiblePeers.peerDependencies)
})

test('peer ranges keep the pinned development baseline and lockfile consistent', async () => {
  assert.equal(baseline, '0.3.0-rc.1')
  assert.deepEqual(lock.packages[''].peerDependencies, manifest.peerDependencies)
  assert.deepEqual(lock.packages[''].devDependencies, manifest.devDependencies)
  assert.deepEqual(lock.packages[''].dependencies, manifest.dependencies)
  for (const [name, range] of Object.entries(manifest.peerDependencies)) {
    assert.ok(semver.satisfies(manifest.devDependencies[name], range), name)
  }
  for (const name of Object.keys(manifest.devDependencies).filter((name) => name.startsWith('@deepseek-ai/dsh-'))) {
    assert.equal(manifest.devDependencies[name], baseline, name)
    assert.equal(lock.packages[`node_modules/${name}`].version, baseline, name)
    const installed = JSON.parse(
      await readFile(new URL(`../node_modules/${name}/package.json`, import.meta.url), 'utf8'),
    )
    assert.equal(installed.version, baseline, name)
  }
  // Cordis and Loader accept any later minor within the current major; npm default rules apply.
  for (const [name, allowed, rejected] of [
    [
      '@deepseek-ai/cordis',
      ['4.0.4', '4.0.5', '4.1.0', '4.2.0', '4.3.0', '4.9.1'],
      ['4.0.3', '4.2.0-alpha.4', '5.0.0'],
    ],
    [
      '@deepseek-ai/cordis-plugin-loader',
      ['1.0.5', '1.0.6', '1.1.0', '1.2.0', '1.3.0', '1.9.1'],
      ['1.0.4', '1.2.0-alpha.4', '2.0.0'],
    ],
  ]) {
    for (const version of allowed) {
      assert.ok(semver.satisfies(version, manifest.peerDependencies[name]), `${name}@${version}`)
    }
    for (const version of rejected) {
      assert.equal(semver.satisfies(version, manifest.peerDependencies[name]), false, `${name}@${version}`)
    }
  }
})

test('the lockfile resolves dependencies from the npm registry', () => {
  for (const [name, entry] of Object.entries(lock.packages)) {
    if (entry.resolved) assert.ok(entry.resolved.startsWith('https://registry.npmjs.org/'), name)
  }
})

test('Schemastery range shares one copy with the installed host', () => {
  const range = manifest.dependencies['@deepseek-ai/schemastery']
  for (const version of ['3.18.5', '3.18.9', '3.19.0', '3.19.4', '3.20.0', '3.20.3'])
    assert.ok(semver.satisfies(version, range), version)
  for (const version of ['3.18.4', '3.21.0', '4.0.0']) assert.equal(semver.satisfies(version, range), false, version)
  const copies = Object.keys(lock.packages).filter((path) => path.endsWith('node_modules/@deepseek-ai/schemastery'))
  assert.deepEqual(copies, ['node_modules/@deepseek-ai/schemastery'])
  const host = lock.packages['node_modules/@deepseek-ai/dsh-settings']
  const hostRange =
    host.dependencies?.['@deepseek-ai/schemastery'] ?? host.peerDependencies?.['@deepseek-ai/schemastery']
  assert.ok(semver.satisfies(lock.packages[copies[0]].version, hostRange))
})
