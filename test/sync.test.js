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

test('an entry with a name that HFS does not accept is passed over without stopping the import', async t => {
    const { accounts, logs } = await sync(t, {
        groups: [{ dn: 'cn=constructor,ou=groups', cn: 'constructor' }],
        users: [{ dn: 'uid=constructor,ou=people', uid: 'constructor' }, { dn: 'uid=ann,ou=people', uid: 'ann' }],
    })
    assert.deepEqual(Object.keys(accounts), ['ldap-group', 'ann'])
    assert.ok(logs.includes("not imported, because HFS does not accept the name: constructor"))
})

test('LDAP entries sharing a name cannot take an account from the entry already imported', async t => {
    const alex = { dn: 'uid=alex,ou=people', uid: 'alex' }
    const other = { dn: 'uid=bob,ou=people', uid: ['bob', 'robert'], cn: 'Alex' }
    // a group with the same name shares the account, and is written before the users
    const groups = [{ dn: 'cn=alex,ou=groups', cn: 'alex' }]
    const local = {}
    await sync(t, { local, groups, users: [other, alex] })
    assert.equal(local.alex.plugin.auth, undefined)
    await sync(t, { local, groups, users: [alex] })
    const { accounts, logs } = await sync(t, { local, groups, users: [other, alex] })
    assert.equal(accounts.alex.plugin.auth, true)
    assert.equal(accounts.alex.plugin.dn, alex.dn)
    assert.ok(logs.includes("several LDAP entries share a name, so only the one already imported is kept: alex"))

    // the shared account is bound to the user, yet its group keeps the name against a second group, and its members with it
    const lee = { dn: 'uid=lee,ou=people', uid: 'lee', memberOf: groups[0].dn }
    const intruder = { dn: 'cn=alex,ou=other', cn: 'alex' }
    await sync(t, { local, groups: [intruder, ...groups], users: [alex, lee] })
    assert.deepEqual(accounts.lee.belongs, ['alex'])
    assert.equal(accounts.alex.plugin.dn, alex.dn)
})

test('linking gives a same-named local account to LDAP without its password, and never deletes it', async t => {
    const local = {
        locals: {},
        staff: { belongs: ['locals'] },
        ann: { srp: 'local password', belongs: ['locals'], admin: true },
        // a local membership between two accounts that both get linked
        carl: { belongs: ['staff'] },
    }
    // LDAP agrees with the membership the admin already gave to carl
    const groups = [{ dn: 'cn=staff,ou=groups', cn: 'staff', member: ['uid=ann,ou=people', 'uid=bob,ou=people', 'uid=carl,ou=people'] }]
    const [ann, bob, carl] = ['ann', 'bob', 'carl'].map(uid => ({ dn: `uid=${uid},ou=people`, uid, id: 'spoofed', linked: true }))
    const { accounts } = await sync(t, { local, groups, users: [ann, bob, carl], sameName: 'link', fieldsToStore: 'all' })
    assert.deepEqual(_.omit(accounts.ann, 'plugin'), { belongs: ['locals', 'staff'], admin: true })
    assert.deepEqual(_.pick(accounts.ann.plugin, 'id', 'auth', 'dn', 'linked'), { id: plugin.repo, auth: true, dn: ann.dn, linked: true })
    assert.deepEqual(accounts.staff.belongs, ['locals', 'ldap-group'])
    assert.equal(accounts.staff.plugin.linked, true)
    assert.deepEqual(accounts.carl.belongs, ['staff'])
    assert.deepEqual(accounts.bob.belongs, ['staff'])
    assert.equal(accounts.bob.plugin.linked, undefined)

    // the link survives a later change of the option, until the entry leaves LDAP
    const { events } = await sync(t, { local, groups, users: [ann, bob, carl] })
    assert.equal(accounts.ann.plugin.linked, true)

    // a local password set between two syncs cannot log in, only a successful LDAP bind can
    const ctx = {}
    assert.equal(typeof events.finalizingLogin({ ctx, username: 'ann', via: 'srp' }), 'string')
    assert.equal(events.finalizingLogin({ ctx, username: 'ann', via: 'net' }), undefined)
    assert.equal(events.finalizingLogin({ ctx, username: 'bob', via: 'srp' }), undefined)
    assert.equal(await events.clearTextLogin({ ctx, username: 'ann', password: 'ldap password' }), true)
    assert.equal(events.finalizingLogin({ ctx, username: 'ann', via: 'body' }), undefined)
    assert.equal(typeof events.finalizingLogin({ ctx, username: 'carl', via: 'body' }), 'string')

    // renaming a group in HFS must not turn it into one the admin assigned
    assert.deepEqual(accounts.staff.plugin.groups, ['ldap-group'])
    events.accountRenamed({ from: 'ldap-group', to: 'directory' })
    assert.deepEqual(accounts.staff.plugin.groups, ['directory'])
    events.accountRenamed({ from: 'directory', to: 'ldap-group' })

    accounts.ann.srp = 'set while linked'
    const { logs } = await sync(t, { local, users: [] })
    assert.deepEqual(accounts.ann, { belongs: ['locals'], admin: true })
    assert.deepEqual(accounts.staff, { belongs: ['locals'] })
    assert.deepEqual(accounts.carl, { belongs: ['staff'] })
    assert.equal('bob' in accounts, false)
    assert.ok(logs.includes("accounts no longer in LDAP, kept without a password: staff, ann, carl"))
})

const _ = {
    omit: (obj, key) => Object.fromEntries(Object.entries(obj).filter(([k]) => k !== key)),
    pick: (obj, ...keys) => Object.fromEntries(keys.map(k => [k, obj[k]])),
}

async function sync(t, { local = {}, groups = [], users = [], ...options }) {
    const config = { url: 'ldap://example.org', groupBaseDN: 'ou=groups', userBaseDN: 'ou=people', ...options }
    // repeated syncs of one test work on the same accounts
    const accounts = local
    const logs = []
    const events = {}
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
        events: { on(name, cb) { events[name] = cb } },
        setInterval() {},
        // like HFS, fail on a name that is not a string
        getAccount(name) {
            const username = name.toLocaleLowerCase()
            return Object.hasOwn(accounts, username) && { username, ...accounts[username] }
        },
        addAccount(username, props) {
            // like HFS, which reserves these names
            if (['constructor', '__proto__'].includes(username.toLocaleLowerCase())) return
            accounts[username] = props
            return { username, ...props }
        },
        updateAccount(account, props) {
            const stored = Object.assign(accounts[account.username], props)
            // like HFS, a falsy property is a missing one
            for (const [k, v] of Object.entries(stored))
                if (!v) delete stored[k]
        },
        delAccount: name => delete accounts[name],
        log(msg) {
            logs.push(msg)
            if (/Error/.test(msg)) done()
        },
        misc: { formatTimestamp: String, wantArray: x => x == null ? [] : Array.isArray(x) ? x : [x] },
    }))
    return { accounts, logs, events }
}
