# CPI Global Search

Search inside every iFlow of your SAP Integration Suite tenant, from your browser.

SAP's search finds artifacts by name. CPI Global Search finds a value anywhere inside them: a user name, a host, a bucket, a credential alias, a parameter, a line in a Groovy script.

![Search results](docs/screenshots/01-search.png)

## What it does

- **Full-text search** across all iFlows and value mappings of a tenant: parameters, adapter settings, scripts, mappings and XML. Case-insensitive, with a `*` wildcard (`acme-*-prod`, `sftp*example`).
- **Every hit is labelled**: typed in the iFlow, from a parameter `{{name}}`, script, mapping or security material. Chips narrow the results by adapter, direction and kind.
- **Channels as data**: adapter, direction and settings, with externalized `{{parameters}}` replaced by their values. Filters for adapter, sender or receiver, and "hardcoded only" (values typed straight into an iFlow instead of a parameter).
- **Credential lookup**: search a user name and also find the iFlows that use it through a credential alias ("via credential alias").
- **ProcessDirect map**: who provides and who calls each address, with problems flagged (no provider, several providers, dynamic address).
- **B2B Flow**: see each live partner flow from Trading Partner Management as a diagram, from partner to receiver iFlow, with the latest messages. Click a message to see where it ran and where it failed. An optional switch adds agreement details.
- **Security material overview**: user credentials, OAuth2 credentials, secure parameters and keystore entries with expiry dates. Names and metadata only. Secrets are never read, because the tenant does not return them.
- **Open in Design**: click a result title to open the iFlow.
- **Excel export** of packages and iFlows (one file per tenant, with deployment status when the tenant provides its runtime list).
- **Resizable window**: move it by the title bar, drag the edges or maximize it.
- **Four themes**: Windows 98, Classic blue, Green phosphor, Amber CRT.
- **Fast**: the first crawl builds an index in your browser, later crawls only fetch what changed, and searches run in memory.

![B2B Flow with a failed message](docs/screenshots/10-b2b-failed.png)

| | |
|---|---|
| ![B2B Flow](docs/screenshots/09-b2b-flow.png) | ![B2B flow list](docs/screenshots/11-b2b-list.png) |
| ![Filters](docs/screenshots/02-filters.png) | ![ProcessDirect map](docs/screenshots/03-processdirect-map.png) |
| ![Tools](docs/screenshots/04-tools-export.png) | ![Green phosphor](docs/screenshots/06-theme-green-phosphor.png) |

## Install

- **Firefox:** [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/cpi-global-search/)
- **Edge:** [Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/cpi-global-search/ggkkicelfehbbffbmoldlbhkkjhinjem)
- **Chrome:** not available yet.

After installing, **reload your Integration Suite tab**. A button "CPI Search" appears at the bottom right of the page. If it does not, open the add-on's permissions in your browser and allow access to the site.

## Quick start

A short tutorial starts the first time you open the panel. You can skip it, and open it again with **Tools > Show tutorial** or from the extension's icon in the browser toolbar.

![Tutorial](docs/screenshots/08-tutorial.png)

1. Open your Integration Suite tenant (Design).
2. Click **CPI Search**, then **Tools > Crawl this tenant**. The first crawl reads every package and can take a few minutes on a large tenant. Later crawls only fetch what changed.
3. Type a value in the search box and press Enter. Use **Filters** for adapter and direction.
4. Try `ProcessDirect map` for the provider and consumer view, and **Tools > Export packages and iFlows (.xlsx)** for an Excel file.

## What it works with

- SAP Integration Suite, Cloud Integration, on **Cloud Foundry**, on `hana.ondemand.com` hosts (including trial tenants).
- **Not supported yet:** Neo tenants (the extension tells you), tenants behind a custom domain, other SAP domains.

## Privacy

Nothing leaves your browser. There is no server, no analytics and no account. The extension only sends read requests (GET) to the tenant page you are on, using your existing login. The index is stored in your browser, for that tenant only, and you can delete it with **Tools > Clear index**. Details: [PRIVACY.md](PRIVACY.md).

## Permissions

The extension runs on `*.hana.ondemand.com` (and the China equivalent) pages whose address contains `integrationsuite`. It needs this to read the tenant you are using. It does not ask for any other permission.

## Known limits

- It shows the **design** version of artifacts, not necessarily what is deployed.
- It uses the tenant's internal web API (the one the Integration Suite UI itself uses). SAP can change it without notice.
- B2B Flow uses SAP's published APIs (Partner Directory and message logs). Its **Agreement details** switch is off by default, because it reads Trading Partner Management pages that are not a published API.
- B2B Flow finds messages through a partner's own custom iFlow, for the last 30 days. Without one, no messages are shown.
- Some information comes from endpoints that not every tenant offers (security material list, runtime status). When one is missing, that part is skipped and the log says so.
- The index is per browser and per tenant.

## Credits

Inspired by the excellent [CPI Helper](https://github.com/dbeck121/CPI-Helper-Chrome-Extension) by Dominic Beckbauer (GPLv3). No CPI Helper code is used. Uses [JSZip](https://stuk.github.io/jszip/) (MIT).

This project is not affiliated with, endorsed by or sponsored by SAP SE. SAP and SAP Integration Suite are trademarks of SAP SE.

## License

Free to use. All rights reserved. See [LICENSE](LICENSE).

## Support

Questions and bug reports: https://github.com/ShemPadi/cpi-global-search/issues. When something does not work, please say which browser and version, whether the tenant is trial or productive, and whether it is Cloud Foundry or Neo. The log under **Tools** (Copy summary) helps.
