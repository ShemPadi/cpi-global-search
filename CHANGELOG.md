# Changelog

## 1.0.0
- B2B Flow: each live partner flow as a diagram, from partner to receiver iFlow, with missing parts marked. Search by partner, message type, agreement or iFlow name.
- Latest messages per flow, with their correlation ID. Click one to see where it ran, and an X where it failed or was escalated.
- Optional Agreement details (off by default): drafts, agreement status and the exact connection type. It reads pages that are not a published SAP API.
- Move, resize and maximize the window.
- Tutorial: new step for B2B Flow.
- Every package is crawled now, including read-only ones from SAP. The first crawl after the update takes longer.
- Removed: Probe API and "Skip configure-only packages".

## 0.9.3
- Tutorial: five short steps with Next, Back and Skip, shown the first time you open the panel on a tenant. Open it again with Tools > Show tutorial.
- Toolbar icon: opens a small window that can open the search panel or the tutorial, or tells you to open your tenant first. No new permissions.

## 0.9.2
First public version.
- Full-text search of iFlows, parameters, channels, scripts and security material, with `*` wildcard.
- Hit labels, filter chips, credential alias lookup, ProcessDirect map, open in Design.
- Packages and iFlows export to Excel, with a Tier setting.
- Four themes.
- Cloud Foundry tenants only. Neo shows a notice.
