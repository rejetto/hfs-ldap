exports.name = "LDAP authentication"
exports.description = "Imports users and groups from, and authenticate against an LDAP server"
exports.version = 0.61
exports.apiRequired = 13.5 // finalizingLogin can deny a login and knows how it was made
exports.repo = "rejetto/hfs-ldap"
exports.preview = ["https://github.com/user-attachments/assets/e27c2708-74e5-48c3-b9c9-13526acd9179"]
exports.changelog = [
    { "version": 0.61, "message": "Fix: one LDAP entry with a name that HFS does not accept stopped the whole import" },
    { "version": 0.6, "message": "New option to link local accounts with the same name as an LDAP entry (requires HFS 3.3.2). Fix: members of an LDAP group inherited the permissions of a same-named local account, a multi-valued name attribute stopped the import, LDAP entries with the same name took turns on one account" },
    { "version": 0.51, "message": "Fix: Check certificate is now respected for LDAPS (on by default)" },
    { "version": 0.5, "message": "Read the LDAP service account password from a separate file" },
    { "version": 0.42, "message": "Fix: nested LDAP group imports" },
    { "version": 0.41, "message": "Updated LDAP component" },
    { "version": 0.4, "message": "Added Limit-users option (before it was a hard limit=1000) and improved error message when the limit is reached" }
]

exports.config = {
    url: { sm: 9, label: "LDAP server URL" },
    checkCert: { sm: 3, type: 'boolean', label: "Check certificate", defaultValue: true },
    username: { sm: 6, label: "Username", helperText: "Bind DN" },
    passwordSource: { sm: 6, type: 'select', label: "Service account credential", defaultValue: 'password',
        options: { "Password": 'password', "Password file": 'file' } },
    password: { inputProps: { type: 'password' }, showIf: v => v.passwordSource !== 'file' },
    passwordFile: { type: 'real_path', label: "Password file", required: true, showIf: v => v.passwordSource === 'file',
        helperText: "Choose a file containing the service account password. Saving this mode removes the password stored in HFS configuration." },
    userBaseDN: { sm: 6, label: "Base DN users", defaultValue: 'dc=example,dc=com' },
    userFilter: { sm: 6, defaultValue: '(objectClass=user)' },
    loginField: { xs: 4, placeholder: "automatic" },
    memberField: { xs: 4, defaultValue: 'member' },
    groupField: { xs: 4, defaultValue: 'memberOf' },
    groupBaseDN: { sm: 6, label: "Base DN groups", defaultValue: 'dc=example,dc=com', helperText: "Leave empty to skip groups" },
    groupFilter: { sm: 6, defaultValue: '(objectClass=group)' },
    scope: { xs: 3, type: 'select', defaultValue: 'sub', options: ['base', 'one', 'sub'] },
    syncEvery: { xs: 3, type: 'number', unit: 'hours', min: 0.01, step: 0.01, defaultValue: 0.1, required: true },
    fieldsToStore: { xs: 3, type: 'select', defaultValue: 'dn', options: ['dn', 'all'] },
    limitUsers: { xs: 3, type: 'number', defaultValue: 1000, min: 1, required: true },
    sameName: { type: 'select', label: "Local account with the same name as an LDAP entry", defaultValue: 'skip',
        options: { "Keep it local and don't import the entry": 'skip', "Link it to LDAP": 'link' },
        helperText: "A linked account keeps its permissions and local groups, but loses its local password: only the LDAP password works. Members of a linked group get its permissions. If the entry disappears from LDAP, the account stays, without the groups LDAP gave it and without a password." },
}
exports.configDialog = {
    maxWidth: 'sm'
}

exports.init = async api => {
    const { _ } = api
    const db = await api.openDb('data.kv')
    const id = exports.repo
    // per request, the account whose LDAP password was just verified
    const ldapVerified = new WeakMap()
    api.subscribeConfig(['url', 'checkCert', 'username', 'passwordSource', 'passwordFile', 'password'], _.debounce(checkConnection))
    api.events.on('clearTextLogin', async req => {
        // HFS can process more than one login on the same request
        ldapVerified.delete(req.ctx)
        const a = api.getAccount(req.username)
        if (a?.plugin?.id !== id) return
        const client = await connect(a.plugin.dn, req.password)
        if (!client) return false
        client.destroy()
        ldapVerified.set(req.ctx, a.username)
        return true
    })
    api.events.on('finalizingLogin', ({ ctx, username, via }) => {
        const a = api.getAccount(username)
        // after a failed bind HFS tries the local password, and a user can set one between two syncs
        if (a?.plugin?.id === id && a.plugin.linked && ['body', 'url', 'header', 'srp'].includes(via) && ldapVerified.get(ctx) !== a.username)
            return "This account can only log in with its LDAP password"
    })
    api.events.on('accountRenamed', ({ from, to }) => {
        // HFS updates `belongs` by itself, and the record of the groups given by the plugin must follow
        for (const [username, a] of Object.entries(api.getHfsConfig('accounts')))
            if (a.plugin?.id === id && a.plugin.groups?.includes(from))
                api.updateAccount(api.getAccount(username), { plugin: { ...a.plugin, groups: a.plugin.groups.map(name => name === from ? to : name) } })
    })
    api.setInterval(checkSync, 60_000)
    checkSync()

    async function checkConnection() {
        // HFS retains hidden field values when the admin switches credential sources
        if (api.getConfig('passwordSource') === 'file' && api.getConfig('password') != null)
            api.setConfig('password', null)
        void (await connectServiceAccount())?.destroy()
    }

    async function connectServiceAccount() {
        const username = api.getConfig('username')
        if (api.getConfig('passwordSource') !== 'file')
            return connect(username, api.getConfig('password'))
        let password
        try {
            const path = api.getConfig('passwordFile')
            if (!path) throw Error("No password file selected")
            // secret files often end in a newline, but spaces can be part of the password
            password = (await require('fs/promises').readFile(path, 'utf8')).replace(/\r?\n$/, '')
            if (!password) throw Error("Password file is empty")
        }
        catch (err) {
            api.log("Cannot use LDAP password file: " + err.message)
            return
        }
        return connect(username, password)
    }

    async function connect(u, p) {
        let url = api.getConfig('url')
        if (!url) return
        if (!url.includes('//'))
            url = 'ldap://' + url
        const Client = require('./ldapjs-client')
        const checkCert = api.getConfig('checkCert')
        const client = new Client({ url, timeout: 5000, tlsOptions: { rejectUnauthorized: checkCert } })
        const next = getNext()
        api.log(`next sync: ${next < Date.now() ? "now" : api.misc.formatTimestamp(next)} (roughly)`)
        return client.bind(u, p).then(() => {
            if (client.secure)
                api.log(checkCert ? "Connected via LDAPS (certificate verified)" : "Connected via LDAPS (certificate verification disabled)")
            else
                api.log("Connected via LDAP without TLS")
            return client
        }, e => {
            client.destroy()
            api.log("connection failed: " + String(e)) // after getting 'null' as e.message, it's better to print whole e
        })
    }

    function getNext() {
        const last = db.getSync('lastSync')
        return last ? new Date(last.getTime() + api.getConfig('syncEvery') * 3600_000) : 0
    }

    async function checkSync() {
        if (getNext() > Date.now()) return
        const client = await connectServiceAccount()
        if (!client) return
        const storeAll = api.getConfig('fieldsToStore') === 'all'
        try {
            const groupField = api.getConfig('groupField')
            const groupName = 'ldap-group'
            const pluginGroup = _.findKey(api.getHfsConfig('accounts'), x => x.plugin?.id === id && !x.plugin.dn) // group is the only one without dn
                || api.addAccount(groupName, { plugin: { id } }) && groupName

            const gdn = api.getConfig('groupBaseDN')
            const groupEntries = !gdn ? [] : await client.search(gdn, {
                scope: api.getConfig('scope'),
                filter: api.getConfig('groupFilter'),
                sizeLimit: 1000,
            })

            const udn = api.getConfig('userBaseDN')
            const userEntries = !udn ? [] : await client.search(udn, {
                scope: api.getConfig('scope'),
                filter: api.getConfig('userFilter'),
                sizeLimit: api.getConfig('limitUsers'),
            })

            const loginFields = [api.getConfig('loginField'), 'sAMAccountName', 'uid', 'ou', 'cn'] // best to worst

            const added = []
            const conflicts = []
            // HFS reserves a few names, and one such entry must not stop the import of all the others
            const refused = []
            const removed = []
            const unlinked = []
            const duplicates = []
            const updated = []
            const dn2name = {}
            const group2members = {}
            const groupAccounts = []
            // resolve all names before the first write, which can change the entry an account is bound to
            const groupNames = resolveNames(groupEntries, plugin => plugin.groupDn || plugin.dn)
            // apart from the groups, so that a user and a group with the same name keep sharing one account
            const userNames = resolveNames(userEntries, plugin => plugin.dn)
            // import groups
            for (const e of groupEntries) {
                const {dn} = e
                let u = groupNames.get(e)
                if (!u) continue
                const account = api.getAccount(u)
                if (!account) {
                    const a = await api.addAccount(u, { belongs: [pluginGroup], plugin: { id, dn } })
                    if (!a) {
                        refused.push(u)
                        continue
                    }
                    added.push(u = a.username)
                    groupAccounts.push({ account: a, entry: e })
                }
                else if (account.plugin?.id !== id && !canLink(account)) {
                    // unless linked, a local account with the same name is not this LDAP group, so its members must not inherit from it
                    conflicts.push(account.username)
                    continue
                }
                else {
                    updated.push(u = account.username)
                    groupAccounts.push({ account, entry: e })
                }
                dn2name[dn] = u
                group2members[u] = e[api.getConfig('memberField')]
            }

            // update group inheritance after all groups exist, because HFS drops missing `belongs` references
            for (const { account, entry } of groupAccounts) {
                await api.updateAccount(account, accountProps(account, entry, [pluginGroup]))
            }

            // import users
            for (const e of userEntries) {
                let u = userNames.get(e)
                if (!u) continue
                const account = api.getAccount(u)
                const props = accountProps(account, e, [], true)
                if (!account) {
                    const a = await api.addAccount(u, props)
                    if (!a) {
                        refused.push(u)
                        continue
                    }
                    added.push(u = a.username)
                }
                else if (account.plugin?.id !== id && !canLink(account))
                    conflicts.push(u = account.username)
                else {
                    updated.push(u = account.username)
                    await api.updateAccount(account, props)
                }
            }

            const ours = Object.entries(api.getHfsConfig('accounts')).filter(([u, a]) => u !== pluginGroup && a.plugin?.id === id)
            for (const [u, a] of ours) {
                if (updated.includes(u) || added.includes(u)) continue
                if (a.plugin.linked) {
                    // it was a local account before LDAP: keep what the admin gave it, but not a password set while it was linked
                    await api.updateAccount(api.getAccount(u), {
                        plugin: undefined,
                        srp: undefined,
                        password: undefined,
                        belongs: api.misc.wantArray(a.belongs).filter(name => !a.plugin.groups?.includes(name)),
                    })
                    unlinked.push(u)
                }
                else if (api.delAccount(u))
                    removed.push(u)
            }
            api.log(`records updated: ${updated.length}`)
            if (added.length) api.log(`accounts added: ${added.join(', ')}`)
            if (removed.length) api.log(`accounts removed: ${removed.join(', ')}`)
            if (unlinked.length) api.log(`accounts no longer in LDAP, kept without a password: ${unlinked.join(', ')}`)
            if (conflicts.length) api.log(`not imported, because a local account has the same name: ${conflicts.join(', ')}`)
            if (refused.length) api.log(`not imported, because HFS does not accept the name: ${_.uniq(refused).join(', ')}`)
            if (duplicates.length) api.log(`several LDAP entries share a name, so only the one already imported is kept: ${duplicates.join(', ')}`)
            db.put('lastSync', new Date) // human-readable

            function getLoginName(entry) {
                // a multi-valued attribute comes as an array in an order LDAP does not guarantee, so it cannot name an account
                return loginFields.map(field => entry[field]).find(value => value && typeof value === 'string')
            }

            function resolveNames(entries, getBoundDn) {
                const claims = new Map()
                for (const entry of entries) {
                    const name = entry.dn && getLoginName(entry)
                    if (!name) continue
                    const key = name.toLocaleLowerCase()
                    claims.set(key, [...claims.get(key) || [], entry])
                }
                // entries sharing a name would take turns on one account, which would then authenticate a different person at each sync
                const ret = new Map()
                for (const [key, claimants] of claims) {
                    const incumbent = api.getAccount(key)?.plugin
                    const owner = claimants.length === 1 ? claimants[0]
                        : incumbent?.id === id && claimants.find(entry => entry.dn === getBoundDn(incumbent))
                    if (owner) ret.set(owner, getLoginName(owner))
                    if (claimants.length > 1) duplicates.push(key)
                }
                return ret
            }

            function canLink(account) {
                // an account owned by another plugin stays a conflict
                return api.getConfig('sameName') === 'link' && !account.plugin
            }

            function accountProps(account, entry, baseBelongs, auth) {
                const linked = Boolean(account && (account.plugin?.linked || canLink(account)))
                const groups = getLdapBelongs(entry, baseBelongs)
                // a linked account keeps the groups the admin gave it, so the plugin must remember which ones it added itself
                const adminGroups = linked ? api.misc.wantArray(account.belongs).filter(name => !account.plugin?.groups?.includes(name)) : []
                return {
                    belongs: _.uniq(adminGroups.concat(groups)),
                    // the plugin's own fields come last, so that a stored LDAP attribute with the same name cannot replace them
                    plugin: { ...storeAll && entry, id, auth, dn: entry.dn, linked: linked || undefined,
                        // a user sharing its account with a same-named group takes over `dn`, but that group must stay recognizable among its namesakes
                        groupDn: auth && account ? _.findKey(dn2name, name => name === account.username) : undefined,
                        // a group the admin had already assigned stays the admin's, even while LDAP agrees
                        groups: linked ? groups.filter(name => !adminGroups.includes(name)) : undefined },
                    // HFS falls back to the local password when the LDAP bind fails, so a linked account must not have one
                    ...linked && { srp: undefined, password: undefined },
                }
            }

            function getLdapBelongs(entry, baseBelongs=[]) {
                // LDAP servers may expose membership on the entry or only on the containing group
                return _.uniq(baseBelongs
                    .concat(api.misc.wantArray(entry[groupField]).map(dn => dn2name[dn]))
                    .concat(Object.entries(group2members).map(([g, members]) => api.misc.wantArray(members).includes(entry.dn) && g))
                    .filter(Boolean))
            }
        }
        catch(e) {
            api.log(e.name === 'SizeLimitExceededError' ? "The import got many accounts" : String(e))
        }
        finally {
            client.destroy()
        }
    }
}
