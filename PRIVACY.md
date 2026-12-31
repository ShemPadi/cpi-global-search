# Privacy

CPI Global Search does not collect, transmit or share any data. It has no server, no analytics and no account.

**What it reads.** Only the SAP Integration Suite tenant page you have open, through read requests (GET) made by the page itself with your existing login: package and iFlow lists, iFlow files, security material names and metadata, and runtime status. If you use B2B Flow, it also reads Partner Directory settings of your B2B flows and the status, times and IDs of recent messages, never message content. If you switch on Agreement details, it also reads agreements, partners, systems and communication channels from Trading Partner Management. It cannot read passwords or secrets, because the tenant does not return them.

**What it stores.** An index of that content (iFlow names, parameters, adapter settings, scripts, credential alias names and users, certificate subjects and expiry dates) and, if you use B2B Flow, the flows it found (partner, system and agreement names, identifiers and addresses), in your browser's local storage for that tenant. Message data is only shown, never stored. Switching off Agreement details removes what was read for it. Nothing is sent from your computer. Excel exports are files you create yourself, so check them before you share them. Treat your browser profile as confidential, because scripts can contain values nobody meant to keep there.

**How to delete it.** **Tools > Clear index** in the extension, or clear the site data of the tenant in your browser. Uninstalling the extension does not remove the index, because it lives with the tenant site's data, so clear it first.

**Third parties.** None. The extension makes no request to any address except the tenant you are on, and it loads no remote code.

**Permissions.** Access to `*.hana.ondemand.com` and `*.platform.sapcloud.cn` pages whose host contains `integrationsuite`, to read your tenant. Nothing else.

**Changes.** If this ever changes, the new version will say so in its release notes.

Contact: https://github.com/ShemPadi/cpi-global-search/issues
