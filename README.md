# LDAP for HFS

HFS plugin to allow login with an LDAP server.

Requires HFS 3.3.2 or later. In HFS Admin, open **Plugins → Get more**, search for **LDAP authentication** and install it. Return to the installed plugins list and click **Options** on the LDAP plugin's row.

Under **Service account credential**, choose how HFS obtains the password for importing users and groups.

- **Password** stores the password in the HFS configuration. This is the default.
- **Password file** stores the file path in the configuration and removes any previously configured password. Choose a UTF-8 file containing only the password, readable by the HFS service account. HFS reads it at each service account connection, so you can rotate the password without restarting HFS. A single trailing line ending is ignored.

For example, a Docker secret mounted at `/run/secrets/ldap_password` can be selected as the password file. Use an explicit `ldaps://` URL for an encrypted LDAP connection.

**Check certificate** is enabled by default for LDAPS. If your LDAP server uses a private CA, set `NODE_EXTRA_CA_CERTS` to the path of its PEM CA bundle in the HFS service environment and restart HFS. The plugin logs the transport and certificate verification status after each successful bind.

### Local accounts with the same name

HFS may already have an account with the same name as an LDAP user or group (ignoring case). **Local account with the same name as an LDAP entry** decides what happens.

**Keep it local and don't import the entry** is the default. The plugin leaves the account untouched: it keeps its local password and permissions, the LDAP password does not work for it, and the members of a same-named LDAP group inherit nothing from it. After each sync, the plugin log lists the names that were not imported. To let LDAP manage one of them, delete or rename the local account.

When several LDAP users, or several LDAP groups, have the same name, only the one already imported under that name is kept, and none is imported if the name is new. The plugin log lists these names.

**Link it to LDAP** hands the account over at the next sync. Use it only if every LDAP entry with the name of a local account is the same person or group, because whoever owns that entry gets the account's permissions.

- The account keeps its permissions and its local groups, and also joins its LDAP groups.
- Its local password is removed, and only the LDAP password works, even if a password is set again later.
- Members of a linked group get the permissions of that group. Its local members, in turn, get the permissions of the LDAP groups it belongs to.
- If the entry later disappears from LDAP, the account is not deleted. It loses the groups that came from LDAP and has no password, so nobody can log in with a password until you set one. Other login methods you configured for it, such as automatic login by network address, keep working.
- An account stays linked if you switch the option back.

<img width="1159" alt="image" src="https://github.com/user-attachments/assets/e27c2708-74e5-48c3-b9c9-13526acd9179" />

HFS ~ HTTP File Server https://github.com/rejetto/hfs
