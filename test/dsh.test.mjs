/**
 * Run in a dedicated Node process with DSH_HOST_ENTRY set to the installed
 * @deepseek-ai/dsh/lib/bin.js. No model calls or access to a real DSH home.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import * as plugin from '../index.js'
import manifest from '../package.json' with { type: 'json' }

assert.ok(process.env.DSH_HOST_ENTRY, 'Set DSH_HOST_ENTRY to an installed DSH Host entry')
const installAnchor = realpathSync(process.env.DSH_HOST_ENTRY)
const host = createRequire(installAnchor)
const fromHost = name => import(pathToFileURL(host.resolve(name)).href)
const connectionName = '@deepseek-ai/dsh-client-connection'
const proxyName = '@deepseek-ai/dsh-http-proxy'
const { Context } = await import(pathToFileURL(createRequire(host.resolve(connectionName)).resolve('@deepseek-ai/cordis')).href)
const { HostConnectionService, ConnectionAuthentication } = await fromHost(connectionName)
const { evaluatePluginCompatibility, getDshRuntimeVersion } = await fromHost('@deepseek-ai/dsh-app-boot')
const { installProxyFromEnvironment, proxyRouteFor } = await fromHost(proxyName)
const { scrubbedParentEnv } = await fromHost('@deepseek-ai/dsh-subprocess')
const undici = await import(pathToFileURL(createRequire(host.resolve(proxyName)).resolve('undici')).href)
const remote = new URL('https://probe.invalid/')
const version = getDshRuntimeVersion()

test(`DSH ${version} accepts this bundle and rejects an unsupported runtime`, () => {
  assert.equal(evaluatePluginCompatibility(manifest), undefined)
  assert.equal(evaluatePluginCompatibility(manifest, {}, '0.2.1')?.requirements['engines.dsh'], manifest.engines.dsh)
  assert.equal(manifest.dsh.manifestVersion, 1)
})

/** Clear any ambient CI settings so only the synthetic launcher drives routing. */
async function withLauncher(t, launch) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-proxy-test-'))
  const names = ['http_proxy', 'https_proxy', 'no_proxy', 'all_proxy']
    .flatMap(name => [name, name.toUpperCase()]).concat('NODE_USE_ENV_PROXY', 'DSH_HOME')
  const saved = names.map(name => [name, process.env[name]])
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(home, { recursive: true, force: true })
  })
  for (const name of names) delete process.env[name]
  process.env.DSH_HOME = join(home, 'unused')
  if (launch) process.env.HTTPS_PROXY = launch
  const undo = await installProxyFromEnvironment({
    get: name => process.env[name] ? { value: process.env[name] } : undefined,
  }, assert.fail)
  const dispatcher = undici.getGlobalDispatcher()
  const file = join(home, 'network-proxy.json')
  writeFileSync(file, JSON.stringify({ mode: 'direct', custom: '' }))
  const ctx = new Context()
  t.after(async () => {
    try { await ctx.fiber.dispose() } finally { await undo() }
  })
  ctx.provide('profileContext', { home, installAnchor })
  const hostFiber = ctx.plugin(c => {
    // 0.3 moved authentication into a separate service. Drive the same
    // in-process owner Peer and exact Fetch route on both release lines.
    if (ConnectionAuthentication) new ConnectionAuthentication(c)
    new HostConnectionService(c, [], {})
  })
  await hostFiber.await()
  const connection = ctx.get('connection')
  const shared = connection.createSharedFetchHandler('/api')
  const post = body => shared.fetch(new Request('http://127.0.0.1/api/network-proxy', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }), connection.browserPeer)
  const action = async body => {
    const response = await post(body)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return response.json()
  }
  const mount = async () => {
    const fiber = ctx.plugin(plugin)
    await fiber.await()
    return fiber
  }
  return { mount, action, post, file, home, dispatcher }
}

for (const launch of [undefined, 'http://127.0.0.1:40114']) {
  test(`DSH ${version}: hot switch and unload ${launch ? 'over a conflicting proxy' : 'from direct'}`, async t => {
    const { mount, action, post, file, dispatcher } = await withLauncher(t, launch)
    let stream
    const server = createServer((_, response) => {
      stream = response
      response.write('before')
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => { stream?.end(); server.close() })
    const custom = 'http://127.0.0.1:' + server.address().port
    const fiber = await mount()
    assert.equal((await action({ action: 'get' })).settings.mode, 'direct')
    assert.equal(scrubbedParentEnv().HTTPS_PROXY, undefined)
    assert.equal(proxyRouteFor(remote).proxied, false)
    const result = await action({ action: 'set', mode: 'custom', custom })
    assert.equal(result.status.source, 'custom')
    assert.equal(result.status.reachable, true)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).custom, custom)
    assert.equal(scrubbedParentEnv().HTTPS_PROXY, custom)
    assert.equal(scrubbedParentEnv().http_proxy, custom)
    assert.equal(scrubbedParentEnv().NODE_USE_ENV_PROXY, '1')
    assert.equal(proxyRouteFor(new URL('http://localhost/')).proxied, false)
    if (!launch) assert.equal(proxyRouteFor(remote).proxy, custom)
    const live = undici.getGlobalDispatcher()
    assert.notEqual(live, dispatcher)
    await action({ action: 'set', mode: 'custom', custom })
    assert.equal(undici.getGlobalDispatcher(), live)
    await fiber.dispose()
    assert.equal((await post({ action: 'get' })).status, 404)
    assert.equal(undici.getGlobalDispatcher(), dispatcher)
    assert.equal(proxyRouteFor(remote).proxy, launch)
    assert.equal(scrubbedParentEnv().HTTPS_PROXY, launch)
    const reloaded = await mount()
    assert.equal((await action({ action: 'get' })).settings.custom, custom)
    assert.equal(scrubbedParentEnv().HTTPS_PROXY, custom)
    // A loopback response held on the active Agent must drain after the switch,
    // not abort the stream or block the settings request on the old pool.
    const pending = await fetch(custom + '/stream', { signal: AbortSignal.timeout(3_000) })
    await action({ action: 'set', mode: 'direct' })
    assert.equal(scrubbedParentEnv().HTTPS_PROXY, undefined)
    stream.end(' after')
    assert.equal(await pending.text(), 'before after')
    await reloaded.dispose()
    assert.equal(undici.getGlobalDispatcher(), dispatcher)
    assert.equal(proxyRouteFor(remote).proxy, launch)
  })
}

test('a stale request cannot reinstall a proxy, even if route teardown fails', async t => {
  const { home, file, dispatcher } = await withLauncher(t, 'http://127.0.0.1:40222')
  let route, dispose
  plugin.apply({
    get: () => ({ home, installAnchor }),
    connection: { fetch: { register(definition) {
      route = definition
      return async () => { throw new Error('test disposal error') }
    } } },
    effect(fn) { dispose = fn() },
  })
  await route.fetch({ json: async () => ({ action: 'get' }) })
  const { promise, resolve } = Promise.withResolvers()
  const pending = route.fetch({ json: () => promise })
  await assert.rejects(dispose(), /test disposal error/)
  assert.equal(undici.getGlobalDispatcher(), dispatcher)
  resolve({ action: 'set', mode: 'custom', custom: 'http://127.0.0.1:40223' })
  assert.equal((await pending).status, 503)
  assert.equal(undici.getGlobalDispatcher(), dispatcher)
  assert.equal(scrubbedParentEnv().HTTPS_PROXY, 'http://127.0.0.1:40222')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).mode, 'direct')
})
