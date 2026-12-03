const test = require('node:test')
const assert = require('node:assert/strict')
const plugin = require('../dist/plugin')
const Client = require('../dist/ldapjs-client')

test('a local account sharing an LDAP name stays untouched and lends nothing to LDAP members', async t => {
    const { accounts, logs } = await sync(t, {
        local: { admin: { admin: true }, bob: {} },
        groups: [
            { dn: 'cn=admin,ou=groups', cn: 'admin', member: 'uid=ann,ou=people' },
            { dn: 'cn=staff,ou=groups', cn: 'staff', member: ['uid=ann,ou=people', 'uid=bob,ou=people'] },
        ],
        users: [{ dn: 'uid=ann,ou=people', uid: 'ann' }, { dn: 'uid=bob,ou=people', uid: 'bob' }],
    })
    assert.deepEqual(accounts.admin, { admin: true })
    assert.deepEqual(accounts.bob, {})
    assert.deepEqual(accounts.ann.belongs, ['staff'])
    assert.ok(logs.includes("not imported, because a local account has the same name: admin, bob"))
})

test('multi-valued and empty name attributes are passed over without stopping the import', async t => {
    const { accounts } = await sync(t, {
        users: [
            { dn: 'cn=ann,ou=people', uid: [], cn: ['ann', 'Ann Smith'] },
            { dn: 'uid=bob,ou=people', uid: ['bob', 'robert'], cn: 'bob' },
            { dn: 'uid=carl,ou=people', uid: 'carl' },
        ],
    })
    assert.deepEqual(Object.keys(accounts), ['ldap-group', 'bob', 'carl'])
    assert.equal(accounts.bob.plugin.dn, 'uid=bob,ou=people')
    assert.equal(accounts.carl.plugin.auth, true)
})

async function sync(t, { local = {}, groups = [], users = [] }) {
    const config = { url: 'ldap://example.org', groupBaseDN: 'ou=groups', userBaseDN: 'ou=people' }
    const accounts = structuredClone(local)
    const logs = []
    t.mock.method(Client.prototype, 'bind', async () => {})
    t.mock.method(Client.prototype, 'destroy', () => {})
    t.mock.method(Client.prototype, 'search', async base => base === 'ou=groups' ? groups : users)
    await new Promise(done => plugin.init({
        _: {
            debounce: fn => fn,
            findKey: (obj, pred) => Object.keys(obj).find(k => pred(obj[k])),
            uniq: arr => [...new Set(arr)],
        },
        // the sync is over when it records its time, or logs why it failed
        openDb: async () => ({ getSync() {}, put: done }),
        getConfig: key => config[key] ?? plugin.config[key]?.defaultValue,
        getHfsConfig: () => accounts,
        subscribeConfig() {},
        events: { on() {} },
        setInterval() {},
        // like HFS, fail on a name that is not a string
        getAccount: name => accounts[name.toLocaleLowerCase()] && { username: name, ...accounts[name] },
        addAccount(username, props) {
            accounts[username] = props
            return { username, ...props }
        },
        updateAccount: (account, props) => Object.assign(accounts[account.username], props),
        delAccount: name => delete accounts[name],
        log(msg) {
            logs.push(msg)
            if (/Error/.test(msg)) done()
        },
        misc: { formatTimestamp: String, wantArray: x => x == null ? [] : Array.isArray(x) ? x : [x] },
    }))
    return { accounts, logs }
}
