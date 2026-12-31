# Testing on an independent tenant

The extension was developed against Cloud Foundry Integration Suite tenants. Before relying on it elsewhere, test it on a tenant you do not know yet. A free SAP BTP trial tenant is enough.

## Get a tenant (from memory, follow SAP's current trial instructions)
1. Create an SAP BTP trial account and open its subaccount.
2. Subscribe to **Integration Suite**, then open it and activate the **Cloud Integration** capability.
3. Give your user the role collections needed to design integrations (the Integration Suite documentation lists them).
4. In Design, create a package with two or three small iFlows, for example an HTTPS sender with a ProcessDirect receiver, a second iFlow with a ProcessDirect sender, and one with an SFTP or mail receiver that uses an externalized parameter. Deploy one of them.
5. Add a user credential in Monitor > Manage Security Material.

## Checklist
Install the extension, reload the tenant tab, then:

| # | Do | Expect |
|---|---|---|
| 1 | Click CPI Search, Tools > Crawl this tenant | The log ends with `DONE` and no `FAIL` lines. Note which `WARN` lines appear. |
| 2 | Search a parameter value you set | A hit labelled `parameter {{name}}` |
| 3 | Search a value typed directly into an iFlow, tick Filters > Hardcoded only | A hit labelled `typed in iFlow` |
| 4 | Search `ab*cd` style wildcard on a known value | It matches |
| 5 | Click a result title | The iFlow opens in Design |
| 6 | Click ProcessDirect map | Your two iFlows appear as provider and consumer |
| 7 | Search the user of your credential | A card for the credential, and iFlows that use its alias (if any) |
| 8 | Tools > Export packages and iFlows (.xlsx) | An Excel file with Packages and iFlows sheets that opens without a repair prompt |
| 9 | Tools > Tier, pick a tier, export again | The chosen tier column is filled |
| 10 | Tools > Clear index, then search | "The index is empty" message |
| 11 | Tools > Show tutorial, step through it, then try Skip | Each step points at the right control, and it does not come back by itself |
| 12 | On a tenant with Trading Partner Management: B2B Flow > Read B2B flows, open a flow, click a message | The diagram shows the route, with an X on a failed step |
| 13 | Drag the title bar and the edges, then maximize | The window moves and resizes, and keeps its size after a reload |

## What to report
Browser and version, the extension version, the full log (Tools > Save full log), which checklist step failed, and whether the tenant is trial or productive. Do not send the log if it contains names you do not want to share.
