const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const plugin = require('../dist/plugin')
const Client = require('../dist/ldapjs-client')

test('switching service credentials, rotating the file and logging in as a user', async t => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'hfs-ldap-'))
    t.after(() => fs.rm(dir, { recursive: true, force: true }))
    const file = join(dir, 'password')
    const config = { url: 'ldap://example.org', username: 'service', password: 'direct', syncEvery: 24 }
    const binds = []
    t.mock.method(Client.prototype, 'bind', async (dn, password) => { binds.push([dn, password]) })
    t.mock.method(Client.prototype, 'destroy', () => {})
    let checkConnection, sync, login, lastSync = new Date(), syncCount = 0
    const logs = []
    await plugin.init({
        _: { debounce: fn => fn, findKey: () => 'ldap-group' },
        openDb: async () => ({ getSync: () => lastSync, put: () => { syncCount++ } }),
        subscribeConfig(keys, cb) { assert.ok(keys.includes('passwordFile')); checkConnection = cb },
        getConfig: key => config[key],
        setConfig(key, value) { assert.equal(value, null); delete config[key] },
        getHfsConfig: () => ({}),
        getAccount: () => ({ plugin: { id: plugin.repo, dn: 'user DN' } }),
        events: { on(event, cb) { if (event === 'clearTextLogin') login = cb } },
        setInterval: cb => { sync = cb },
        log: msg => logs.push(msg),
        misc: { formatTimestamp: String }
    })

    await checkConnection()
    assert.deepEqual(binds.pop(), ['service', 'direct'])
    Object.assign(config, { passwordSource: 'file', passwordFile: file })
    await fs.writeFile(file, '  secret ü  \r\n')
    await checkConnection()
    assert.equal('password' in config, false)
    assert.deepEqual(binds.pop(), ['service', '  secret ü  '])

    await fs.writeFile(file, 'rotated')
    lastSync = undefined
    await sync()
    assert.deepEqual(binds.pop(), ['service', 'rotated'])
    assert.equal(syncCount, 1)

    for (const content of ['', '\n', null]) {
        if (content === null) await fs.unlink(file)
        else await fs.writeFile(file, content)
        await sync()
        assert.match(logs.at(-1), /Cannot use LDAP password file/)
        assert.equal(binds.length, 0)
        assert.equal(syncCount, 1)
    }
    delete config.passwordFile
    await checkConnection()
    assert.equal(binds.length, 0)
    assert.equal(await login({ ctx: {}, username: 'user', password: 'user password' }), true)
    assert.deepEqual(binds.pop(), ['user DN', 'user password'])

    Object.assign(config, { passwordSource: 'password', password: 'new direct' })
    await checkConnection()
    assert.deepEqual(binds.pop(), ['service', 'new direct'])
})
