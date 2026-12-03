# LDAP for HFS

HFS plugin to allow login with an LDAP server.

Requires HFS 0.57.0 or later. In HFS Admin, open **Plugins → Get more**, search for **LDAP authentication** and install it. Return to the installed plugins list and click **Options** on the LDAP plugin's row.

Under **Service account credential**, choose how HFS obtains the password for importing users and groups.

- **Password** stores the password in the HFS configuration. This is the default.
- **Password file** stores the file path in the configuration and removes any previously configured password. Choose a UTF-8 file containing only the password, readable by the HFS service account. HFS reads it at each service account connection, so you can rotate the password without restarting HFS. A single trailing line ending is ignored.

For example, a Docker secret mounted at `/run/secrets/ldap_password` can be selected as the password file. Use an explicit `ldaps://` URL for an encrypted LDAP connection.

**Check certificate** is enabled by default for LDAPS. If your LDAP server uses a private CA, set `NODE_EXTRA_CA_CERTS` to the path of its PEM CA bundle in the HFS service environment and restart HFS. The plugin logs the transport and certificate verification status after each successful bind.

### Local accounts with the same name

If HFS already has an account with the same name as an LDAP user or group (ignoring case), the plugin leaves that account untouched and does not import the LDAP entry. The account keeps its local password and permissions, the LDAP password does not work for it, and the members of a same-named LDAP group inherit nothing from it. After each sync, the plugin log lists the names that were not imported.

To let LDAP manage such a name, delete or rename the local account: the LDAP entry is imported at the next sync.

<img width="1159" alt="image" src="https://github.com/user-attachments/assets/e27c2708-74e5-48c3-b9c9-13526acd9179" />

HFS ~ HTTP File Server https://github.com/rejetto/hfs
