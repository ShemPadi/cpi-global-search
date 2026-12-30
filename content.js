/*
 * CPI Global Search - content script
 *
 * Runs inside the logged-in CPI tenant page, so fetch() carries the user's
 * session cookies (same approach as CPI Helper). No service key needed.
 *
 * Crawl:   packages -> iFlows + value mappings (artifact zip, unzipped to text)
 *          + parameters.prop split into one doc per externalized parameter.
 * API:     /api/1.0/workspace/ (session cookies). /api/v1 returns 404 on the
 *          Design origin. Zip = GET .../artifacts/<id>/entities/<entityID>
 * Store:   IndexedDB in the browser (per tenant origin, never leaves the browser)
 * Search:  case-insensitive substring over all stored text
 * Channels: one doc per iFlow channel, {{parameters}} resolved, adapter + direction filterable
 * Alias:   security material (names/users only) links a username to channels that use its alias.
 *          Not every tenant offers these endpoints: "Probe API" shows which ones answer.
 * All tenant requests are GET. Shows the DESIGN version, not what is deployed.
 */
(() => {
  if (window.top !== window || document.getElementById("cpisx-root")) return;

  const TENANT = location.hostname;
  const DB_NAME = "cpisx";
  const CONCURRENCY = 3;
  const TEXT_EXT = /\.(iflw|prop|propdef|xml|xsl|xslt|xsd|wsdl|edmx|groovy|gsh|js|json|mmap|xmi|properties|project|mf|txt|csv|md|vm|vmap)$/i;
  const INDEX_VERSION = 3; // bump when the indexed content changes, forces a full re-crawl
  const P = globalThis.CPISX;
  let stopFlag = false;

  // ---------- IndexedDB ----------
  const dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      const db = r.result;
      const docs = db.createObjectStore("docs", { keyPath: "key" });
      docs.createIndex("artifact", "artifactKey");
      db.createObjectStore("meta", { keyPath: "key" });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  const tx = async (store, mode, fn) => {
    const db = await dbp;
    return new Promise((res, rej) => {
      const t = db.transaction(store, mode);
      const out = fn(t.objectStore(store));
      t.oncomplete = () => res(out.result);
      t.onerror = () => rej(t.error);
    });
  };
  // Replace all docs of one artifact (and its version) in a single transaction, so a failure keeps the old data.
  const replaceDocs = async (artifactKey, docs, version) => {
    const db = await dbp;
    return new Promise((res, rej) => {
      const t = db.transaction(["docs", "meta"], "readwrite");
      const store = t.objectStore("docs"), meta = t.objectStore("meta");
      store.index("artifact").getAllKeys(artifactKey).onsuccess = (e) => {
        e.target.result.forEach((k) => store.delete(k));
        docs.forEach((d) => store.put(d));
        if (version === null) meta.delete(artifactKey); else meta.put({ key: artifactKey, version });
      };
      t.oncomplete = () => res();
      t.onerror = t.onabort = () => rej(t.error);
    });
  };
  const getMeta = (key) => tx("meta", "readonly", (s) => s.get(key));
  const setMeta = (key, value) => tx("meta", "readwrite", (s) => s.put({ key, ...value }));
  const clearAll = async () => {
    await tx("docs", "readwrite", (s) => s.clear());
    await tx("meta", "readwrite", (s) => s.clear());
  };

  // ---------- API helpers (session-based workspace API, confirmed by probe) ----------
  const WS = location.origin + "/api/1.0/workspace/";
  const tfetch = (url, opts = {}, ms = 60000) => {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), ms);
    return fetch(url, { ...opts, credentials: "include", signal: ac.signal }).finally(() => clearTimeout(t));
  };
  // An expired session answers 401/403 or an HTML login page. Stop instead of failing 900 times.
  async function getOk(url, opts) {
    const r = await tfetch(url, opts);
    const path = url.replace(location.origin, "");
    if (r.status === 401 || (r.ok && /text\/html/i.test(r.headers.get("content-type") || ""))) {
      throw Object.assign(new Error(`session expired? HTTP ${r.status} for ${path}. Reload the page, log in, crawl again`), { session: true });
    }
    if (!r.ok) throw new Error(`HTTP ${r.status} for ${path}`);
    return r;
  }
  const getJson = async (url) => (await getOk(url, { headers: { Accept: "application/json" } })).json();
  async function getZip(url) {
    const r = await getOk(url);
    // Firefox content scripts get cross-compartment buffers that fail JSZip's instanceof check.
    // Copy the bytes into a Uint8Array created in this sandbox first.
    const src = new Uint8Array(await r.arrayBuffer());
    const bytes = new Uint8Array(src.length);
    bytes.set(src);
    return JSZip.loadAsync(bytes);
  }

  async function pool(items, worker) {
    let i = 0;
    const runners = Array.from({ length: CONCURRENCY }, async () => {
      while (i < items.length && !stopFlag) await worker(items[i++]);
    });
    await Promise.all(runners);
  }

  // ---------- security material (alias -> user). Names and users only; these responses carry no secrets. ----------
  // UserCredentials / OAuth2ClientCredentials can return 404 on the Design origin. The Monitor > Security Material
  // list (Operations command) works and carries the user in a tag. KeystoreEntries works under /odata/api/v1/.
  const ODATA = location.origin + "/odata/api/v1/";
  const SECLIST = location.origin + "/Operations/com.sap.it.km.api.commands.SecurityMaterialsListCommand";
  const KEEP_TAGS = ["user", "client_id", "token_url", "sec:server.url", "scope", "provider", "audience", "sec:credential.kind", "sec:grant.type"];
  async function odataAll(url) {
    const rows = [];
    for (let next = url, n = 0; next && n < 50; n++) {
      const d = (await getJson(next)).d;
      const page = Array.isArray(d) ? d : d && d.results;
      if (!Array.isArray(page)) throw new Error("unexpected response shape");
      rows.push(...page);
      next = d.__next ? ODATA + d.__next.split("/").pop() : null; // stay on this origin
    }
    return rows;
  }
  const odataDate = (v) => { const m = /^\/Date\((-?\d+)/.exec(v); return m ? new Date(+m[1]).toISOString().slice(0, 10) : v; };
  const secDoc = (ak, id, type, name, user, text) => ({
    key: `${ak}|${id}`, artifactKey: ak, groupKey: `${ak}|${id}`, tenant: TENANT, type, pkg: "", pkgName: "Security Material",
    artifact: name, artifactName: name, alias: name, user, location: type, text,
  });
  async function crawlSecurity(log) {
    try {
      const j = await getJson(SECLIST);
      const rows = j && j.artifactInformations;
      if (!Array.isArray(rows)) throw new Error("unexpected response shape");
      const counts = {};
      rows.forEach((r) => { counts[r.type] = (counts[r.type] || 0) + 1; });
      log(`security material: ${rows.length} rows, types ${JSON.stringify(counts)}`);
      const kinds = {};
      rows.forEach((r) => { const t = (r.tags || []).find((x) => x && x.name === "sec:credential.kind"); const v = t ? String(t.value) : "-"; kinds[v] = (kinds[v] || 0) + 1; });
      log(`credential kinds (tag sec:credential.kind): ${JSON.stringify(kinds)}`);
      const sample = rows.find((r) => Array.isArray(r.tags) && r.tags.length);
      if (sample) log(`tag object keys: ${Object.keys(sample.tags[0]).join(", ")}`);
      const byKind = { usercredential: [], oauth2: [], secureparam: [], security: [] };
      let withUser = 0;
      for (const r of rows) {
        if (!r.name) continue;
        const tags = {};
        for (const t of r.tags || []) if (t && t.name && t.value != null) tags[t.name] = String(t.value);
        // Classify by the credential kind tag: "default" (user credential), "oauth2:..." or "secure_param".
        const kt = tags["sec:credential.kind"] || "";
        const kind = /^secure_param/i.test(kt) ? "secureparam"
          : (/^oauth2/i.test(kt) || tags.client_id || r.type === "TOKEN_CREDENTIAL") ? "oauth2"
          : (tags.user || /^default$/i.test(kt) || r.type === "CREDENTIALS") ? "usercredential" : "security";
        const user = kind === "secureparam" ? "" : (tags.user || tags.client_id || ""); // a secure parameter has no user to look up
        if (user) withUser++;
        const text = [`alias = ${r.name}`, `type = ${r.type || ""}`, `state = ${r.deployState || ""}`,
          ...(r.description ? [`description = ${r.description}`] : []),
          ...KEEP_TAGS.filter((k) => tags[k] && !(kind === "secureparam" && (k === "user" || k === "client_id"))).map((k) => `${k} = ${tags[k]}`)].join("\n");
        byKind[kind].push(secDoc(`${TENANT}|${kind}|security|all`, `${r.name}|${r.id || ""}`, kind, r.name, user, text));
      }
      if (rows.length && !withUser) log("WARN security: no user/client_id tag values were read, alias lookup will not work (tag value key differs?)");
      for (const [kind, docs] of Object.entries(byKind)) await replaceDocs(`${TENANT}|${kind}|security|all`, docs, null);
      log(`security indexed: ${byKind.usercredential.length} user credentials, ${byKind.oauth2.length} oauth2, ${byKind.secureparam.length} secure parameters, ${byKind.security.length} other, ${withUser} with a user`);
    } catch (e) { log(`WARN security material list not updated: ${e.message}`); }
    try {
      const rows = (await odataAll(ODATA + "KeystoreEntries")).filter((r) => r.Alias);
      const ak = `${TENANT}|keystore|security|all`;
      await replaceDocs(ak, rows.map((r) => secDoc(ak, r.Alias, "keystore", r.Alias, "",
        [`Alias = ${r.Alias}`, ...["Type", "SubjectDN", "IssuerDN", "ValidNotAfter"].filter((f) => r[f]).map((f) => `${f} = ${odataDate(String(r[f]))}`)].join("\n"))), null);
      log(`security keystore: ${rows.length}`);
    } catch (e) { log(`WARN keystore not updated: ${e.message}`); }
  }

  // ---------- catalog capture: package and iFlow metadata, rewritten on every unfiltered crawl (no re-download) ----------
  async function writeCatalog(log, packages, catArts, listedPkgs, filtered) {
    if (filtered) return log("catalog data not updated: a package filter is set");
    if (stopFlag || listedPkgs.size !== packages.length) return log(`catalog data not updated: ${packages.length - listedPkgs.size} package(s) not listed`);
    const mk = (type, id, name, pkg, meta) => ({ key: `${TENANT}|catalog|${type}|${pkg}|${id}`, artifactKey: `${TENANT}|catalog|${type}`, tenant: TENANT, type, pkg, pkgName: "", artifact: id, artifactName: name, location: type, text: "", meta });
    const pkgDocs = packages.map((p) => mk("pkgmeta", p.technicalName, p.title || p.technicalName, p.technicalName, {
      technicalName: p.technicalName, title: p.title || "", description: p.description || "", shortDescription: p.shortDescription || "", keywords: p.keywords || [],
      createdBy: p.createdBy || "", modifiedBy: p.modifiedBy || "", privilegeState: String(p.privilegeState || ""), vendor: p.vendor || "", partnerContent: p.partnerContent }));
    const artDocs = catArts.map((a) => mk("artmeta", a.id, a.name, a.pkg, a));
    await replaceDocs(`${TENANT}|catalog|pkgmeta`, pkgDocs, null);
    await replaceDocs(`${TENANT}|catalog|artmeta`, artDocs, null);
    log(`catalog data: ${pkgDocs.length} packages, ${artDocs.length} iFlows`);
    const tally = (items, f) => { const o = {}; items.forEach((x) => { const k = f(x); o[k] = (o[k] || 0) + 1; }); return JSON.stringify(o); };
    const who = (u) => (!u ? "empty" : P.isPerson(u) ? "person" : "technical");
    log(`catalog diag: package createdBy ${tally(packages, (p) => who(p.createdBy))}; vendor ${tally(packages, (p) => String(p.vendor || "-"))}; partnerContent ${tally(packages, (p) => String(p.partnerContent))}`);
    log(`catalog diag: iFlow createdBy ${tally(catArts, (a) => who(a.createdBy))}; resourceState ${tally(catArts, (a) => a.resourceState || "-")}`);
  }
  // Runtime status per iFlow from the documented Integration Content API (IntegrationRuntimeArtifacts). Optional: skipped with a warning when missing.
  async function crawlRuntime(log) {
    try {
      const rows = (await odataAll(ODATA + "IntegrationRuntimeArtifacts?$format=json")).filter((r) => r.Id && /INTEGRATION_FLOW/i.test(r.Type || ""));
      const ak = `${TENANT}|catalog|runtime`;
      await replaceDocs(ak, rows.map((r) => ({ key: `${ak}|${r.Id}`, artifactKey: ak, tenant: TENANT, type: "runtime", pkg: "", pkgName: "", artifact: r.Id, artifactName: r.Name || r.Id, location: "runtime", text: "",
        meta: { id: r.Id, name: r.Name || "", status: String(r.Status || ""), version: r.Version || "", deployedOn: r.DeployedOn || "" } })), null);
      const by = {};
      rows.forEach((r) => { by[r.Status] = (by[r.Status] || 0) + 1; });
      log(`runtime artifacts: ${rows.length} iFlows ${JSON.stringify(by)}`);
    } catch (e) { log(`WARN runtime status not read: ${e.message}`); }
  }

  // ---------- crawl ----------
  async function crawl(log) {
    stopFlag = false;
    const t0 = performance.now();
    const secs = (t) => Math.round((performance.now() - t) / 1000);
    log(`Tenant: ${TENANT}`);
    if (/^\/itspaces/.test(location.pathname) || /-tmn\.hci\./.test(location.hostname)) return log("This looks like a Neo tenant. CPI Global Search supports SAP Integration Suite on Cloud Foundry only for now.");
    let packages = await getJson(WS);
    if (!Array.isArray(packages) || !packages.length) throw new Error("package list is empty or not an array");
    log(`Packages: ${packages.length}`);
    const allPkgs = new Set(packages.map((p) => p.technicalName));
    const kindOf = (art) => (art.type === "IFlow" ? "iflow" : "valuemapping");
    const keyOf = (pkg, art) => `${TENANT}|${kindOf(art)}|${pkg.technicalName}|${art.tooltip}`;
    const states = {};
    packages.forEach((p) => { const k = String(p.privilegeState); states[k] = (states[k] || 0) + 1; });
    log(`privilegeState values: ${JSON.stringify(states)}`);
    const skipCo = $("skipco").checked;
    const fv = $("pkgfilter").value.trim();
    let re = null;
    try { re = fv ? new RegExp(fv, "i") : null; } catch (e) { log("ERROR bad regex: " + e.message); return; }
    if (skipCo) packages = packages.filter((p) => !/config|read_only/i.test(String(p.privilegeState)));
    if (re) packages = packages.filter((p) => re.test(p.technicalName) || re.test(p.title || ""));
    log(`Packages after filters (skip configure-only=${skipCo}, filter="${fv}"): ${packages.length}`);

    await crawlSecurity(log);
    await crawlRuntime(log);

    const jobs = [];
    const catArts = [];
    const listedPkgs = new Set();
    let listed = 0;
    await pool(packages, async (p) => {
      try {
        const arts = await getJson(`${WS}${p.id}/artifacts/`);
        if (!Array.isArray(arts)) throw new Error("artifact list is not an array");
        listedPkgs.add(p.technicalName);
        arts.filter((a) => a.type === "IFlow" || a.type === "ValueMapping").forEach((a) => jobs.push({ pkg: p, art: a }));
        arts.filter((a) => a.type === "IFlow").forEach((a) => catArts.push({ pkg: p.technicalName, id: a.tooltip, name: a.name || "", createdBy: a.createdBy || "", modifiedBy: a.modifiedBy || "", resourceState: String(a.resourceState == null ? "" : a.resourceState) }));
      } catch (e) { if (e.session) stopFlag = true; log(`WARN ${p.technicalName}: ${e.message}`); }
      listed++;
      if (listed % 10 === 0 || listed === packages.length) log(`listed ${listed}/${packages.length} packages, ${jobs.length} artifacts so far`);
    });
    log(`iFlows + value mappings to check: ${jobs.length} (setup and listing took ${secs(t0)}s)`);
    await writeCatalog(log, packages, catArts, listedPkgs, !!re);
    const tDl = performance.now();

    // Drop artifacts that are gone from the tenant. Only judge packages listed successfully, or gone altogether.
    const live = new Set(jobs.map(({ pkg, art }) => keyOf(pkg, art)));
    let removed = 0;
    for (const k of await tx("meta", "readonly", (s) => s.getAllKeys())) {
      const [host, kind, pkg] = k.split("|");
      if (stopFlag || host !== TENANT || !/^(iflow|valuemapping)$/.test(kind) || live.has(k)) continue;
      if (listedPkgs.has(pkg) || !allPkgs.has(pkg)) { await replaceDocs(k, [], null); removed++; }
    }
    if (removed) log(`removed ${removed} artifact(s) that no longer exist`);

    let channels = 0, done = 0, skipped = 0, failed = 0, finished = 0, consecutive = 0;
    const tick = () => { finished++; if (finished % 10 === 0 || finished === jobs.length) log(`progress ${finished}/${jobs.length} (new ${done}, unchanged ${skipped}, failed ${failed})`); };
    await pool(jobs, async ({ pkg, art }) => {
      const kind = kindOf(art);
      const artifactKey = keyOf(pkg, art);
      const version = `${INDEX_VERSION}|${art.semanticVersion || ""}|${art.modifiedAt || ""}`;
      try {
        const meta = await getMeta(artifactKey);
        if (meta && meta.version === version) { skipped++; consecutive = 0; tick(); return; }
        const base = { tenant: TENANT, type: kind, pkg: pkg.technicalName, pkgName: pkg.title, artifact: art.tooltip, artifactName: art.name, version, artifactKey,
                       wsId: pkg.id, artId: art.id };
        const docs = [{ ...base, type: "name", key: `${artifactKey}|name`, location: "name/description", text: `${art.name} | ${art.tooltip} | ${art.description || ""} | modifiedBy ${art.modifiedBy || ""}` }];
        const zip = await getZip(`${WS}${pkg.id}/artifacts/${art.id}/entities/${art.entityID}`);
        const files = [];
        for (const [name, f] of Object.entries(zip.files)) {
          if (!f.dir && TEXT_EXT.test(name)) files.push([name, await f.async("string")]);
        }
        const params = new Map();
        for (const [name, raw] of files) {
          let text = raw;
          if (/parameters\.prop$/i.test(name)) {
            const props = P.parseProps(raw);
            text = props.map(([k, v]) => `${k}=${v}`).join("\n");
            props.forEach(([k, v]) => {
              params.set(k, v);
              docs.push({ ...base, type: "param", key: `${artifactKey}|param|${k}`, location: `param ${k}`, text: `${k}=${v}`, value: v });
            });
          } else if (/\.iflw$/i.test(name)) text = P.decodeEntities(raw);
          docs.push({ ...base, key: `${artifactKey}|file|${name}`, location: name, text });
        }
        for (const [name, raw] of files.filter(([n]) => /\.iflw$/i.test(n))) {
          try {
            P.parseChannels(raw, params).forEach((c, i) => {
              channels++;
              docs.push({ ...base, type: "channel", key: `${artifactKey}|channel|${name}|${c.id || i}`, location: `channel ${c.adapter} ${c.direction} "${c.name}"`,
                          adapter: c.adapter, direction: c.direction, values: Object.values(c.props),
                          hard: Object.entries(c.props).filter(([k, v]) => v && c.raw[k] === v).map(([, v]) => v), text: P.channelText(c) });
            });
          } catch (e) { log(`WARN ${art.tooltip}: channels not parsed: ${e.message}`); }
        }
        await replaceDocs(artifactKey, docs, version);
        done++; consecutive = 0;
      } catch (e) {
        if (e.session) stopFlag = true;
        failed++; log(`FAIL ${art.tooltip}: ${e.message}`);
        if (++consecutive >= 15 && !stopFlag) { stopFlag = true; log("ABORT: 15 artifacts failed in a row. Session expired or network down? Reload the page, log in, crawl again (unchanged artifacts are skipped)."); }
      }
      tick();
    });

    if (!stopFlag) await setMeta(`${TENANT}|lastCrawl`, { at: new Date().toISOString(), secs: secs(t0), nNew: done, nSame: skipped, nFail: failed });
    log(`DONE. channels ${channels}, new ${done}, unchanged ${skipped}, failed ${failed}${stopFlag ? " (stopped early)" : ""}`);
    log(`TIMING total ${secs(t0)}s, artifact phase ${secs(tDl)}s${done ? `, ${Math.round(((performance.now() - tDl) / done))} ms per new artifact` : ""}`);
  }

  // ---------- probe: checks which endpoints this tenant offers. Logs status and field NAMES only, never values. ----------
  async function probe(log) {
    const urls = [ODATA + "IntegrationRuntimeArtifacts?$top=2&$format=json", location.origin + "/Operations/com.sap.it.op.tmn.commands.dashboard.webui.IntegrationComponentsListCommand?artifactKinds=INTEGRATION_FLOW", ODATA + "UserCredentials", ODATA + "OAuth2ClientCredentials", ODATA + "KeystoreEntries", SECLIST, ODATA + "IntegrationPackages?$top=1",
      location.origin + "/odata/1.0/workspace.svc/ContentEntities.ContentPackages?$top=1&$expand=Artifacts&$format=json"];
    for (const url of urls) {
      const path = url.replace(location.origin, "");
      try {
        const r = await tfetch(url, { headers: { Accept: "application/json" } });
        const t = await r.text();
        let info = `not JSON (${r.headers.get("content-type") || "no type"})`;
        try {
          const j = JSON.parse(t);
          const rows = (j.d && j.d.results) || j.artifactInformations || j.d || j;
          const list = Array.isArray(rows) ? rows : [rows];
          info = `${list.length} row(s), fields: ${[...new Set(list.flatMap((x) => Object.keys(x || {})))].join(", ")}`;
          const tags = new Set(list.flatMap((x) => (Array.isArray(x && x.tags) ? x.tags.map((g) => g.name) : [])));
          if (tags.size) info += ` | tag names: ${[...tags].join(", ")}`;
        } catch (e) {}
        log(`${r.status} ${path}\n    ${info}`);
      } catch (e) { log(`ERROR ${path}: ${e.message}`); }
    }
    log("probe done");
  }

  // ---------- search ----------
  // Snippets are {pre, hit, post} so highlighting never touches escaped HTML.
  const snip = (text, i, len) => {
    const ws = (s) => s.replace(/\s+/g, " ");
    const ls = text.lastIndexOf("\n", i - 1) + 1;
    let le = text.indexOf("\n", i + len);
    if (le < 0) le = text.length;
    if (ls > 0 || le < text.length) { // multi-line doc: show the matching line only, if it is short enough
      if (le - ls <= 300) return { pre: ws(text.slice(ls, i)), hit: ws(text.slice(i, i + len)), post: ws(text.slice(i + len, le)) };
    }
    return { pre: ws(text.slice(Math.max(0, i - 50), i)), hit: ws(text.slice(i, i + len)), post: ws(text.slice(i + len, i + len + 80)) };
  };
  // All docs are read from IndexedDB once (~0.3 s for 80 MB) and searched in memory.
  // Measured on a synthetic 83 MB index: IndexedDB cursor scan ~800 ms per search, in-memory ~30 to 90 ms.
  // The stamp (last crawl time + doc count) is checked on every use, so a crawl or clear in another tab reloads it.
  let corpus = null; // { stamp, docs, aliasDocs }
  let corpusLoading = null;
  async function corpusStamp() {
    const m = await getMeta(`${TENANT}|lastCrawl`);
    const n = await tx("docs", "readonly", (st) => st.count());
    return `${m ? m.at : ""}|${n}`;
  }
  function loadCorpus() {
    if (!corpusLoading) {
      corpusLoading = (async () => {
        const stamp = await corpusStamp();
        if (!(corpus && corpus.stamp === stamp)) {
          const docs = await tx("docs", "readonly", (st) => st.getAll());
          corpus = { stamp, docs, aliasDocs: docs.filter((d) => d.alias && d.user) };
        }
        return corpus;
      })().finally(() => { corpusLoading = null; });
    }
    return corpusLoading;
  }
  async function scan(visit) {
    const c = await loadCorpus();
    for (const d of c.docs) visit(d);
  }
  async function search(term, filter) {
    const q = P.compileQuery(term);
    const hasQ = q.lits.length > 0;
    const aliases = new Map(); // credential alias -> user, for credentials whose user matches
    if (hasQ) for (const d of (await loadCorpus()).aliasDocs) if (q.test(d.user)) aliases.set(d.alias, d.user);
    const hits = [];
    await scan((d) => {
      if (filter.type && d.type !== filter.type) return;
      if (filter.adapter && !(d.adapter || "").toLowerCase().includes(filter.adapter.toLowerCase())) return;
      if (filter.direction && d.direction !== filter.direction) return;
      if (filter.hardcoded && (d.type !== "channel" || !hasQ || !(d.hard || []).some((v) => q.test(v)))) return;
      if (!hasQ) { hits.push({ d, snippet: { pre: d.text.slice(0, 300), hit: "", post: "" } }); return; }
      const m = q.find(d.text);
      if (m) hits.push({ d, snippet: snip(d.text, m.i, m.len) });
      for (const [alias, user] of aliases) {
        let at = -1;
        if (d.type === "channel" && d.values.includes(alias)) { const x = d.text.indexOf(` = ${alias}`); at = x >= 0 ? x + 3 : -1; }
        else if (/\.(groovy|gsh|js)$/i.test(d.location)) at = Math.max(d.text.indexOf(`"${alias}"`), d.text.indexOf(`'${alias}'`)) + 1 || -1;
        if (at >= 0) hits.push({ d, via: `via credential alias ${alias} (user ${user})`, snippet: snip(d.text, at, alias.length) });
      }
    });
    return hits;
  }

  // ---------- provider / consumer map (ProcessDirect). Add entries to PAIRS for other adapters. ----------
  const PAIRS = [{ adapter: /^processdirect$/i, key: "address", label: "ProcessDirect" }];
  let pairCache = null; // dropped after a crawl or clear
  const pairOf = (d) => (d.type === "channel" ? PAIRS.find((p) => p.adapter.test(d.adapter || "")) : null);
  async function pairMap() {
    if (pairCache) return pairCache;
    const map = new Map();
    await scan((d) => {
      const pr = pairOf(d);
      if (!pr) return;
      const address = P.keyedValue(d.text, pr.key);
      const k = `${pr.label}|${address}`;
      const e = map.get(k) || { label: pr.label, address, providers: [], consumers: [] };
      const ref = { name: d.artifactName, pkg: d.pkg, artifact: d.artifact, tenant: d.tenant, kind: d.artifactKey.split("|")[1], channel: d.location };
      if (d.direction === "Sender") e.providers.push(ref); else if (d.direction === "Receiver") e.consumers.push(ref);
      map.set(k, e);
    });
    return (pairCache = map);
  }

  // ---------- UI ----------
  const root = document.createElement("div");
  root.id = "cpisx-root";
  const shadow = root.attachShadow({ mode: "open" });
  const BASE_CSS = `* { box-sizing: border-box; }
      #fab { position: fixed; right: 20px; bottom: 20px; z-index: 2147483647; display: flex; align-items: center; cursor: pointer; }
      #panel { display: none; position: fixed; top: 28px; right: 20px; width: min(920px, calc(100vw - 40px)); height: min(86vh, 900px); z-index: 2147483647; flex-direction: column; overflow: hidden; }
      #panel.open { display: flex; }
      #panel.min { height: auto; width: 340px; }
      #panel.min > :not(.titlebar) { display: none !important; }
      .titlebar { display: flex; align-items: center; user-select: none; }
      .titlebar .name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .tb { cursor: pointer; padding: 0; }
      .menubar { display: flex; align-items: center; }
      .menubar .sp { flex: 1; }
      .mb { cursor: pointer; }
      .themepick { display: flex; align-items: center; gap: 6px; }
      .search { display: flex; align-items: center; }
      #term { flex: 1; min-width: 0; outline: none; }
      .btn { cursor: pointer; white-space: nowrap; }
      .btn:disabled { cursor: default; }
      #bar { position: relative; overflow: hidden; visibility: hidden; }
      #bar.prog, #bar.busy { visibility: visible; }
      #bar i { position: absolute; left: 0; top: 0; bottom: 0; width: 0; transition: width .25s; }
      #bar.busy i { width: 30% !important; animation: slide 1.1s steps(22) infinite; transition: none; }
      @keyframes slide { 0% { left: -30%; } 100% { left: 100%; } }
      .drawer { display: grid; }
      .drawer[hidden] { display: none; }
      .drawer.cols { grid-template-columns: 1fr 1fr 1fr auto; align-items: end; }
      .drawer label { display: flex; flex-direction: column; gap: 3px; }
      .drawer label.check { flex-direction: row; align-items: center; gap: 6px; }
      .btns { display: flex; flex-wrap: wrap; gap: 6px; }
      #log { display: none; overflow: auto; user-select: text; white-space: pre-wrap; max-height: 200px; }
      #facets { display: flex; flex-direction: column; }
      .facet { display: flex; flex-wrap: wrap; align-items: center; }
      .chip { cursor: pointer; }
      #out { flex: 1 1 auto; min-height: 80px; overflow: auto; transition: opacity .15s; }
      .mhead { display: flex; align-items: center; }
      .loc { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .via { white-space: nowrap; }
      .code { white-space: pre-wrap; word-break: break-word; }
      details.more > summary { cursor: pointer; }
      .tag { flex: none; }
      .foot { display: flex; }
      .cell { white-space: nowrap; }
      #status { flex: 1; overflow: hidden; text-overflow: ellipsis; }
      @keyframes blink { 50% { opacity: 0; } }
      .cur { animation: blink 1s steps(1) infinite; }
      #tourbox[hidden] { display: none; }
      #tourring { position: absolute; z-index: 10; pointer-events: none; border: 2px solid var(--t-ac); border-radius: 3px; box-shadow: 0 0 0 2000px rgba(0,0,0,.5); transition: all .18s; }
      #tourcard { position: absolute; z-index: 11; width: min(400px, calc(100% - 24px)); padding: 14px 16px; background: var(--t-bg); color: var(--t-fg); border: 2px solid var(--t-ac); box-shadow: 0 8px 28px rgba(0,0,0,.45); text-shadow: none; line-height: 1.55; font-size: 13px; }
      #tourcard h2 { margin: 2px 0 6px; font-size: 15px; color: var(--t-fg); }
      #tourcard p { margin: 0 0 8px; }
      #tourcard .tag { display: inline-block; margin-right: 6px; }
      #tourcard .btns { align-items: center; margin-top: 12px; }
      #tourcard .btns .sp { flex: 1; }
      #tourcard button:focus-visible { outline: 2px solid var(--t-fg); outline-offset: 2px; }
      #tourcount { font-size: 11px; }
      @media (prefers-reduced-motion: reduce) { #tourring { transition: none; } }`;
  // One CRT look, two phosphors. Colors: fg (text), dim (secondary), hi (emphasis), bg, rgb (for glows). No backslashes in the CSS.
  const crtSkin = (c) => `
      :host { --fg: ${c.fg}; --dim: ${c.dim}; --hi: ${c.hi}; --bg: ${c.bg}; --rgb: ${c.rgb}; --t-bg: ${c.bg}; --t-fg: ${c.hi}; --t-ac: ${c.fg}; --mono: "SF Mono", Menlo, Monaco, "Lucida Console", "Courier New", monospace; }
      * { border-radius: 0; }
      #panel, #fab, button, input, select { font-family: var(--mono); font-size: 13px; color: var(--fg); }
      #panel, #fab { text-shadow: 0 0 2px rgba(var(--rgb), .5); }
      .sub2, .mhead, .pair, .facet .lbl, .cell, .themepick, .drawer, .empty, .chip b { text-shadow: none; }
      input, select, button { text-shadow: inherit; }
      ::selection { background: var(--fg); color: #000; text-shadow: none; }
      #fab { gap: 8px; height: 32px; padding: 0 16px; background: var(--bg); border: 1px solid var(--fg); font-weight: bold; text-transform: uppercase; letter-spacing: .06em; box-shadow: 0 0 14px rgba(var(--rgb), .35); }
      #fab svg { display: none; }
      #fab::before { content: ">"; }
      #fab:hover { background: var(--fg); color: #000; text-shadow: none; }
      #panel { background: var(--bg); border: 1px solid var(--fg); box-shadow: 0 0 26px rgba(var(--rgb), .35), inset 0 0 40px rgba(var(--rgb), .06); }
      #panel::after { content: ""; position: absolute; top: 0; right: 0; bottom: 0; left: 0; pointer-events: none; z-index: 5; background: repeating-linear-gradient(0deg, rgba(0,0,0,.14) 0 1px, transparent 1px 3px); }
      .titlebar { gap: 8px; padding: 4px 6px 4px 10px; background: var(--fg); color: #000; text-shadow: none; font-weight: bold; text-transform: uppercase; letter-spacing: .1em; }
      .titlebar svg { display: none; }
      .titlebar .name { color: #000; }
      .tb { width: 26px; height: 20px; background: transparent; border: 1px solid #000; color: #000; font: bold 12px/1 var(--mono); text-shadow: none; }
      .tb:hover { background: #000; color: var(--fg); }
      .menubar { gap: 4px; padding: 5px 8px; border-bottom: 1px dashed var(--dim); }
      .mb { background: none; border: 0; color: var(--fg); padding: 2px 8px; text-transform: uppercase; letter-spacing: .06em; }
      .mb:hover, .mb.on { background: var(--fg); color: #000; text-shadow: none; }
      .themepick { color: var(--dim); text-transform: uppercase; font-size: 11px; }
      .themepick select, .drawer select, .drawer input:not([type=checkbox]) { height: 26px; padding: 0 6px; background: var(--bg); border: 1px solid var(--dim); color: var(--fg); }
      option { background: #000; color: var(--fg); }
      .search { gap: 8px; padding: 10px 10px 6px; }
      .search label { font-size: 0; }
      .search label::before { content: ">"; font-size: 18px; font-weight: bold; }
      #term { height: 30px; padding: 0 4px; background: transparent; border: 0; border-bottom: 1px solid var(--fg); font-size: 14px; color: var(--hi); caret-color: var(--fg); }
      #term::placeholder { color: var(--dim); }
      .btn { height: 30px; padding: 0 14px; background: transparent; border: 1px solid var(--fg); text-transform: uppercase; letter-spacing: .05em; }
      .btn:hover:not(:disabled) { background: var(--fg); color: #000; text-shadow: none; }
      .btn.primary { background: var(--fg); color: #000; text-shadow: none; font-weight: bold; }
      .btn.primary:hover:not(:disabled) { background: var(--hi); }
      .btn.sm { height: 24px; padding: 0 10px; font-size: 11px; }
      .btn:disabled { opacity: .4; }
      #bar { height: 10px; margin: 2px 10px 0; border: 1px solid var(--dim); }
      #bar i { top: 1px; bottom: 1px; left: 1px; background: repeating-linear-gradient(90deg, var(--fg) 0 6px, transparent 6px 8px); }
      .drawer { margin: 8px 10px; padding: 10px 12px; border: 1px dashed var(--dim); gap: 8px; color: var(--dim); text-transform: uppercase; font-size: 11px; letter-spacing: .05em; }
      .drawer label.check { padding-bottom: 4px; }
      .drawer input[type=checkbox] { accent-color: var(--fg); }
      #log { background: #000; color: var(--fg); font: 12px/1.4 var(--mono); padding: 8px; border: 1px solid var(--dim); text-transform: none; letter-spacing: 0; }
      #facets { padding: 8px 10px 0; gap: 5px; }
      .facet { gap: 5px; }
      .facet .lbl { width: 84px; color: var(--dim); font-size: 11px; text-transform: uppercase; }
      .chip { height: 24px; padding: 0 10px; background: transparent; border: 1px solid var(--dim); color: var(--fg); }
      .chip:hover { border-color: var(--fg); }
      .chip b { margin-left: 6px; font-weight: normal; color: var(--dim); }
      .chip.on { background: var(--fg); color: #000; border-color: var(--fg); text-shadow: none; }
      .chip.on b { color: #000; }
      #out { margin: 8px 10px; padding: 0 12px 12px; border: 1px solid var(--dim); scrollbar-color: var(--dim) #000; }
      #out::-webkit-scrollbar, #log::-webkit-scrollbar { width: 10px; height: 10px; }
      #out::-webkit-scrollbar-track, #log::-webkit-scrollbar-track { background: #000; }
      #out::-webkit-scrollbar-thumb, #log::-webkit-scrollbar-thumb { background: var(--dim); }
      .summary { padding: 10px 0 4px; color: var(--hi); letter-spacing: .04em; }
      .summary::before { content: ">> "; }
      .empty { padding: 24px 4px; line-height: 1.8; color: var(--dim); }
      .empty b { color: var(--hi); }
      .dos { font: 14px var(--mono); margin-bottom: 10px; color: var(--fg); }
      .card { padding: 12px 0; border-top: 1px dotted var(--dim); }
      .card h3 { margin: 0; font-size: 14px; font-weight: bold; color: var(--hi); }
      a, .card h3 a { color: var(--hi); text-decoration: underline; }
      .sub2 { margin-top: 2px; color: var(--dim); }
      .match { margin-top: 9px; }
      .mhead { gap: 8px; color: var(--dim); }
      .via { color: var(--hi); text-decoration: underline; }
      .code { margin-top: 5px; padding: 6px 8px; background: rgba(var(--rgb), .06); border: 1px solid var(--dim); font: 12px/1.5 var(--mono); color: var(--fg); }
      mark { background: var(--fg); color: #000; text-shadow: none; padding: 0 1px; }
      .pair { margin-top: 5px; color: var(--dim); }
      .pair a, .sub2 a, details.more > summary { color: var(--hi); }
      details.more { margin-top: 8px; }
      .tag { padding: 0 2px; border: 0; background: none; color: var(--fg); font-size: 11px; letter-spacing: .02em; }
      .tag::before { content: "["; }
      .tag::after { content: "]"; }
      .t-typediniFlow { text-decoration: underline; }
      .t-noprovider, .t-severalproviders, .t-noaddress { background: var(--fg); color: #000; text-shadow: none; }
      .t-noconsumer, .t-dynamic { color: var(--dim); }
      .foot { gap: 0; border-top: 1px dashed var(--dim); }
      .cell { padding: 4px 10px; border-left: 1px solid var(--dim); color: var(--dim); font-size: 11px; text-transform: uppercase; }
      #status { border-left: 0; }
      #status::before { content: "●"; margin-right: 8px; color: var(--fg); animation: blink 1.4s steps(1) infinite; }`;
  const THEMES = {
    win98: { label: "Windows 98", css: `
      :host { --ui: "MS Sans Serif", "Microsoft Sans Serif", Tahoma, Geneva, Verdana, sans-serif; --mono: Fixedsys, "Lucida Console", Monaco, "Andale Mono", "Courier New", monospace;
              --face: #c0c0c0; --hi: #fff; --light: #dfdfdf; --shadow: #808080; --dark: #404040; --navy: #000080; --t-bg: #ffffe1; --t-fg: #000; --t-ac: #000080; }
      * { border-radius: 0; }
      #panel, #fab, button, input, select { font-family: var(--ui); font-size: 12px; color: #000; -webkit-font-smoothing: none; }
      ::selection { background: var(--navy); color: #fff; }
      #fab, .btn, .tb, .chip { background: var(--face); border: 2px solid; border-color: var(--hi) var(--dark) var(--dark) var(--hi); box-shadow: inset -1px -1px var(--shadow), inset 1px 1px var(--light); }
      .btn:active:not(:disabled), .tb:active, #fab:active { border-color: var(--dark) var(--hi) var(--hi) var(--dark); box-shadow: inset 1px 1px var(--shadow); }
      .btn:focus-visible, .chip:focus-visible { outline: 1px dotted #000; outline-offset: -5px; }
      #term, #out, #bar, .drawer input:not([type=checkbox]), .drawer select, .themepick select { background: #fff; border: 2px solid; border-color: var(--shadow) var(--hi) var(--hi) var(--shadow); box-shadow: inset 1px 1px var(--dark), inset -1px -1px var(--light); }
      .cell { border: 1px solid; border-color: var(--shadow) var(--hi) var(--hi) var(--shadow); padding: 2px 6px; }
      #fab { gap: 7px; height: 30px; padding: 0 14px 0 9px; font-weight: bold; }
      #panel { background: var(--face); padding: 3px; border: 2px solid; border-color: var(--light) var(--dark) var(--dark) var(--light); box-shadow: inset -1px -1px var(--shadow), inset 1px 1px var(--hi), 6px 6px 0 rgba(0,0,0,.35); }
      .titlebar { gap: 6px; padding: 3px 3px 3px 5px; background: linear-gradient(90deg, #000080, #1084d0); color: #fff; font-weight: bold; }
      .titlebar .name { color: #fff; }
      .tb { width: 18px; height: 16px; font: bold 11px/10px var(--ui); }
      .menubar { gap: 2px; padding: 3px 2px 1px; }
      .mb { background: none; border: 1px solid transparent; padding: 2px 9px; }
      .mb:hover { border-color: var(--hi) var(--shadow) var(--shadow) var(--hi); }
      .mb.on { border-color: var(--shadow) var(--hi) var(--hi) var(--shadow); }
      .themepick select { height: 20px; padding: 0 2px; }
      .search { gap: 6px; padding: 6px; }
      .search label { font-weight: bold; }
      #term { height: 30px; padding: 0 8px; font-size: 14px; }
      .btn { height: 30px; padding: 0 14px; }
      .btn.sm { height: 24px; padding: 0 10px; }
      .btn.primary { font-weight: bold; outline: 1px solid #000; }
      .btn:disabled { color: var(--shadow); text-shadow: 1px 1px 0 var(--hi); }
      #bar { height: 18px; margin: 0 6px; }
      #bar i { top: 1px; bottom: 1px; left: 1px; background: repeating-linear-gradient(90deg, var(--navy) 0 9px, transparent 9px 11px); }
      .drawer { margin: 6px; padding: 8px 10px; border: 1px solid var(--shadow); box-shadow: 1px 1px 0 var(--hi), inset 1px 1px 0 var(--hi); gap: 8px; }
      .drawer label.check { padding-bottom: 3px; }
      .drawer input:not([type=checkbox]), .drawer select { height: 24px; padding: 0 4px; }
      .drawer input[type=checkbox] { accent-color: var(--navy); }
      #log { background: #000; color: #c0c0c0; font: 12px/1.35 var(--mono); padding: 6px; border: 2px solid; border-color: var(--shadow) var(--hi) var(--hi) var(--shadow); }
      #facets { padding: 4px 6px 0; gap: 4px; }
      .facet { gap: 4px; }
      .facet .lbl { width: 78px; font-weight: bold; }
      .chip { height: 22px; padding: 0 9px; }
      .chip b { margin-left: 6px; font-weight: normal; color: var(--dark); }
      .chip.on { font-weight: bold; border-color: var(--dark) var(--hi) var(--hi) var(--dark); box-shadow: inset 1px 1px var(--shadow); background: conic-gradient(var(--face) 25%, #fff 0 50%, var(--face) 0 75%, #fff 0) 0 0 / 2px 2px; }
      #out { margin: 6px; padding: 0 14px 14px; scrollbar-color: var(--face) #e4e4e4; }
      #out::-webkit-scrollbar, #log::-webkit-scrollbar { width: 16px; height: 16px; }
      #out::-webkit-scrollbar-track, #log::-webkit-scrollbar-track { background: conic-gradient(var(--face) 25%, #fff 0 50%, var(--face) 0 75%, #fff 0) 0 0 / 2px 2px; }
      #out::-webkit-scrollbar-thumb, #log::-webkit-scrollbar-thumb { background: var(--face); border: 2px solid; border-color: var(--hi) var(--dark) var(--dark) var(--hi); box-shadow: inset -1px -1px var(--shadow); }
      .summary { padding: 10px 0 2px; font-weight: bold; }
      .empty { padding: 26px 4px; line-height: 1.8; }
      .dos { font: 14px var(--mono); margin-bottom: 10px; }
      .card { padding: 12px 0; border-top: 1px dotted var(--shadow); }
      .card h3 { margin: 0; font-size: 14px; font-weight: bold; }
      .card h3 a { color: #0000ee; }
      .sub2 { margin-top: 2px; color: #555; }
      .match { margin-top: 9px; }
      .mhead { gap: 8px; color: #404040; }
      .via { color: #800000; }
      .code { margin-top: 5px; padding: 6px 8px; background: #ffffe1; border: 1px solid var(--shadow); font: 12px/1.5 var(--mono); }
      mark { background: var(--navy); color: #fff; padding: 0 1px; }
      .pair { margin-top: 5px; color: #404040; }
      .pair a, .sub2 a, a, details.more > summary { color: #0000ee; }
      details.more { margin-top: 8px; }
      .tag { padding: 0 6px; border: 1px solid #000; font-size: 11px; font-weight: bold; background: #e0e0e0; color: #000; }
      .t-typediniFlow { background: #ffb060; }
      .t-parameter, .t-ok { background: #80ff80; }
      .t-security { background: #d0a0ff; }
      .t-script, .t-mapping { background: #80d0ff; }
      .t-noprovider, .t-severalproviders, .t-noaddress { background: #ff8080; }
      .t-noconsumer, .t-dynamic { background: #ffff80; }
      .foot { gap: 3px; padding: 3px 3px 0; }` },
    sapgui: { label: "Classic blue", css: `
      :host { --ui: Tahoma, "Segoe UI", Verdana, sans-serif; --mono: "Lucida Console", "Courier New", Monaco, monospace;
              --line: #a9b8ca; --ink: #1d2d3e; --muted: #5b6b7e; --blue: #0a6ed1; --navy: #0b3a6f; --t-bg: #fff; --t-fg: #1d2d3e; --t-ac: #0a6ed1; }
      #panel, #fab, button, input, select { font-family: var(--ui); font-size: 12px; color: var(--ink); }
      ::selection { background: #3b78c4; color: #fff; }
      #fab { gap: 8px; height: 32px; padding: 0 18px; color: #fff; font-weight: bold; border: 1px solid #07509a; border-radius: 3px; background: linear-gradient(#3b95e8, #0a62b8); box-shadow: 0 2px 8px rgba(0,0,0,.3); }
      #fab svg { display: none; }
      #fab::before { content: "▶"; font-size: 9px; }
      #panel { background: #edf1f6; border: 1px solid #7f93ad; border-radius: 4px; box-shadow: 0 12px 44px rgba(0,0,0,.38); }
      .titlebar { gap: 8px; padding: 5px 6px 5px 8px; background: linear-gradient(#f9fbfd, #d9e3ee); border-bottom: 1px solid var(--line); color: var(--navy); font-weight: bold; }
      .titlebar svg { display: none; }
      .titlebar::before { content: "CPI"; padding: 2px 14px 2px 7px; background: linear-gradient(#2f8be0, #0854a0); color: #fff; font-size: 10px; font-weight: bold; letter-spacing: .06em; clip-path: polygon(0 0, 100% 0, 78% 100%, 0 100%); }
      .titlebar .name { color: var(--navy); }
      .tb { width: 28px; height: 20px; background: none; border: 1px solid transparent; border-radius: 2px; color: #334; font: 12px/1 var(--ui); }
      .tb:hover { background: #cfdcec; border-color: var(--line); }
      #close:hover { background: #d9322d; border-color: #b52520; color: #fff; }
      .menubar { gap: 2px; padding: 3px 6px; background: linear-gradient(#fbfcfe, #e8eef5); border-bottom: 1px solid var(--line); }
      .mb { background: none; border: 1px solid transparent; padding: 3px 11px; border-radius: 2px; }
      .mb:hover { background: #d4e2f3; border-color: #9eb7d6; }
      .mb.on { background: #c6dbf2; border-color: #7ea3d0; }
      .themepick { font-size: 11px; color: var(--muted); }
      .themepick select, .drawer select, .drawer input:not([type=checkbox]) { height: 26px; padding: 0 6px; border: 1px solid #7f9db9; border-radius: 2px; background: #fff; }
      .themepick select { height: 22px; }
      .search { gap: 8px; padding: 8px; background: linear-gradient(#f7f9fc, #e3eaf2); border-bottom: 1px solid var(--line); }
      .search label { color: var(--muted); font-weight: bold; }
      #term { height: 28px; padding: 0 9px; font-size: 13px; border: 1px solid #7f9db9; border-radius: 2px; background: #fff; }
      #term:focus, .drawer input:focus, .drawer select:focus { border-color: var(--blue); box-shadow: 0 0 0 1px var(--blue); }
      .btn { height: 28px; padding: 0 14px; border: 1px solid #8aa0bc; border-radius: 3px; background: linear-gradient(#fff, #dde6f0); box-shadow: inset 0 1px 0 #fff; }
      .btn:hover:not(:disabled) { background: linear-gradient(#fff, #cdddef); }
      .btn:active:not(:disabled) { background: linear-gradient(#dde6f0, #fff); }
      .btn.primary { color: #fff; font-weight: bold; border-color: #0a5eb5; background: linear-gradient(#4aa3f0, #0a6ed1); box-shadow: none; }
      .btn.primary:hover:not(:disabled) { background: linear-gradient(#5db0f5, #0b78e0); }
      #go::before { content: "✔ "; }
      .btn.sm { height: 24px; padding: 0 10px; }
      .btn:disabled { opacity: .55; }
      #bar { height: 3px; margin: 0; background: #cfdbe9; }
      #bar i { background: linear-gradient(90deg, #2f8be0, #0a6ed1); }
      #bar.busy i { animation: slide 1.1s ease-in-out infinite; }
      .drawer { margin: 8px; padding: 10px 12px; background: #fff; border: 1px solid var(--line); border-radius: 3px; gap: 8px; color: var(--muted); }
      .drawer label.check { padding-bottom: 4px; }
      #log { background: #0f1a26; color: #cfe3f7; font: 11px/1.45 var(--mono); padding: 8px; border-radius: 3px; }
      #facets { padding: 8px 8px 0; gap: 6px; }
      .facet { gap: 4px; }
      .facet .lbl { width: 78px; font-size: 11px; color: var(--muted); font-weight: bold; }
      .chip { height: 24px; padding: 0 11px; border: 1px solid var(--line); border-radius: 3px; background: linear-gradient(#fdfefe, #e3eaf2); }
      .chip:hover { background: linear-gradient(#fff, #d4e2f3); }
      .chip b { margin-left: 6px; font-weight: normal; color: var(--muted); }
      .chip.on { background: #fff; border-color: var(--blue); border-top: 3px solid var(--blue); font-weight: bold; color: var(--navy); }
      #out { margin: 8px; padding: 0; background: #fff; border: 1px solid var(--line); border-radius: 3px; scrollbar-color: #9db3cc #eef2f7; }
      #out::-webkit-scrollbar, #log::-webkit-scrollbar { width: 12px; height: 12px; }
      #out::-webkit-scrollbar-track, #log::-webkit-scrollbar-track { background: #eef2f7; }
      #out::-webkit-scrollbar-thumb, #log::-webkit-scrollbar-thumb { background: #b7c7db; border: 2px solid #eef2f7; border-radius: 6px; }
      .summary { padding: 8px 12px; background: linear-gradient(#f4f7fb, #dde6f0); border-bottom: 1px solid var(--line); color: var(--navy); font-weight: bold; }
      .empty { padding: 26px 16px; line-height: 1.8; color: var(--muted); }
      .empty b { color: var(--navy); font-size: 13px; }
      .dos { display: none; }
      .card { padding: 0 0 6px; border-bottom: 1px solid #d3deea; }
      .card h3 { margin: 0; padding: 7px 12px; background: #e6edf6; border-bottom: 1px solid #d3deea; font-size: 12px; font-weight: bold; color: var(--navy); }
      .card h3 a { color: var(--navy); text-decoration: none; }
      .card h3 a:hover { color: var(--blue); text-decoration: underline; }
      .sub2 { margin: 0; padding: 4px 12px; background: #f6f9fc; border-bottom: 1px solid #e6edf4; color: var(--muted); }
      .match { margin: 0; padding: 8px 12px 2px; }
      .card > .pair { margin: 0; padding: 5px 12px 1px; }
      .mhead { gap: 8px; color: var(--muted); }
      .via { color: #b35900; }
      .code { margin-top: 5px; padding: 6px 8px; background: #f7fafd; border: 1px solid #dde6f0; border-radius: 2px; font: 12px/1.5 var(--mono); }
      mark { background: #ffe27a; color: #000; }
      .pair { margin-top: 5px; color: var(--muted); }
      a, .pair a, .sub2 a, details.more > summary { color: var(--blue); }
      details.more { margin: 6px 12px 0; }
      .tag { padding: 1px 7px; border: 1px solid #c5cfdb; border-radius: 2px; font-size: 11px; font-weight: bold; background: #eef1f5; color: #47586b; }
      .t-typediniFlow, .t-noconsumer, .t-dynamic { background: #fff3d1; border-color: #e0a82e; color: #7a5200; }
      .t-parameter, .t-ok { background: #e3f4dc; border-color: #58a640; color: #1f5a12; }
      .t-security { background: #ece4f8; border-color: #9a7bd1; color: #4b2a82; }
      .t-script, .t-mapping { background: #dfeefb; border-color: #6aa5dc; color: #0b4a8b; }
      .t-noprovider, .t-severalproviders, .t-noaddress { background: #fde3e1; border-color: #d9534f; color: #8f1d17; }
      .foot { gap: 0; background: linear-gradient(#f4f7fb, #dfe7f1); border-top: 1px solid var(--line); }
      .cell { padding: 5px 12px; border-left: 1px solid var(--line); color: var(--muted); }
      #status { border-left: 0; }
      #status::before { content: ""; display: inline-block; width: 10px; height: 10px; margin-right: 8px; background: #3fa535; border: 1px solid #2b7d2b; vertical-align: -1px; }` },
    phosphor: { label: "Green phosphor", css: crtSkin({ fg: "#33ff33", dim: "#2cb52c", hi: "#a6ffa6", bg: "#020b02", rgb: "51,255,51" }) },
    amber: { label: "Amber CRT", css: crtSkin({ fg: "#ffb000", dim: "#c28300", hi: "#ffd88a", bg: "#120a00", rgb: "255,176,0" }) },
  };
  shadow.innerHTML = `
    <style>${BASE_CSS}</style>
    <style id="skin"></style>
    <button id="fab"><svg width="16" height="14" viewBox="0 0 16 14"><rect x="0" y="0" width="7" height="6" fill="#e00"/><rect x="8" y="0" width="7" height="6" fill="#0a0"/><rect x="0" y="7" width="7" height="6" fill="#00e"/><rect x="8" y="7" width="7" height="6" fill="#ee0"/></svg>CPI Search</button>
    <div id="panel">
      <div class="titlebar"><svg width="14" height="12" viewBox="0 0 16 14"><rect x="0" y="0" width="7" height="6" fill="#f44"/><rect x="8" y="0" width="7" height="6" fill="#4c4"/><rect x="0" y="7" width="7" height="6" fill="#48f"/><rect x="8" y="7" width="7" height="6" fill="#ee4"/></svg><span class="name">CPI Global Search - ${TENANT.split(".")[0]}</span><button class="tb" id="min" title="Collapse">_</button><button class="tb" id="close" title="Close">X</button></div>
      <div class="menubar"><button class="mb" id="tf">Filters</button><button class="mb" id="tt">Tools</button><span class="sp"></span><label class="themepick">Theme <select id="theme">${Object.entries(THEMES).map(([k, t]) => `<option value="${k}">${t.label}</option>`).join("")}</select></label></div>
      <div class="search">
        <label for="term">Find:</label>
        <input id="term" placeholder="a user, host, bucket, alias, parameter or script text   (* = wildcard)" autocomplete="off" spellcheck="false" />
        <button class="btn primary" id="go">Search</button>
        <button class="btn" id="pairs" title="Who provides and who consumes each ProcessDirect address">ProcessDirect map</button>
      </div>
      <div id="bar"><i></i></div>
      <div class="drawer cols" id="adv" hidden>
        <label>Type<select id="type"><option value="">All types</option><option value="channel">Channels</option><option value="param">Parameters</option><option value="name">Names</option><option value="iflow">iFlow files</option><option value="valuemapping">Value mappings</option><option value="usercredential">User credentials</option><option value="oauth2">OAuth2</option><option value="secureparam">Secure parameters</option><option value="keystore">Keystore</option><option value="security">Other security material</option></select></label>
        <label>Adapter<input id="adapter" placeholder="e.g. SFTP" /></label>
        <label>Direction<select id="direction"><option value="">Sender and receiver</option><option>Sender</option><option>Receiver</option></select></label>
        <label class="check"><input id="hard" type="checkbox" /> Hardcoded only</label>
      </div>
      <div class="drawer" id="tools" hidden>
        <div class="drawer cols" style="margin:0;padding:0;border:0;box-shadow:none;grid-template-columns:1fr auto">
          <label>Package filter (regex)<input id="pkgfilter" placeholder="e.g. Finance|HR" /></label>
          <label class="check"><input id="skipco" type="checkbox" checked /> Skip configure-only packages</label>
        </div>
        <div class="btns"><button class="btn sm primary" id="crawl">Crawl this tenant</button><button class="btn sm" id="stop">Stop</button><button class="btn sm" id="probe">Probe API</button><button class="btn sm" id="copy">Copy summary</button><button class="btn sm" id="save">Save full log</button><button class="btn sm" id="clear">Clear index</button><button class="btn sm" id="tour">Show tutorial</button></div>
        <div class="btns"><button class="btn sm primary" id="exportx" title="Download the packages and iFlows of this tenant as an Excel file (Packages and iFlows sheets)">Export packages and iFlows (.xlsx)</button><label class="check"><input id="onlyperson" type="checkbox" /> Only packages created by a person</label><label>Tier <select id="tier"><option value="">Auto</option><option>DEV</option><option>QAS</option><option>UAT</option><option>PROD</option></select></label></div>
        <div id="log"></div>
      </div>
      <div id="facets"></div>
      <div id="out"><div class="empty"><div class="dos">C:\CPI\SEARCH&gt;<span class="cur">_</span></div><b>Search anything in this tenant.</b><br>Every hit is labelled: typed in the iFlow, parameter, script or security material.<br>Narrow by adapter, direction or tenant afterwards.</div></div>
      <div class="foot"><span class="cell" id="status"></span><span class="cell" id="stats"></span><span class="cell" id="timing"></span></div>
      <div id="tourbox" hidden><div id="tourring"></div><div id="tourcard" role="dialog" aria-labelledby="tourtitle" aria-describedby="tourtext"><div id="tourcount"></div><div aria-live="polite"><h2 id="tourtitle"></h2><div id="tourtext"></div></div><div class="btns"><button class="btn sm" id="tourskip">Skip tutorial</button><span class="sp"></span><button class="btn sm" id="tourback">Back</button><button class="btn sm primary" id="tournext">Next</button></div></div></div>
    </div>`;
  document.body.appendChild(root);
  const $ = (id) => shadow.getElementById(id);
  const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const bar = $("bar"), barFill = bar.firstElementChild;
  const setProgress = (pct) => { bar.classList.toggle("prog", pct != null); barFill.style.width = pct == null ? "0" : pct + "%"; };
  const setBusy = (on) => { bar.classList.toggle("busy", on); $("out").style.opacity = on ? ".45" : ""; $("go").disabled = on; };
  const nextPaint = () => new Promise((r) => { requestAnimationFrame(() => setTimeout(r, 0)); setTimeout(r, 80); }); // let the loading bar paint first
  const logEl = $("log");
  const lines = [];
  const log = (m) => {
    lines.push(m); logEl.style.display = "block"; logEl.textContent += m + "\n"; logEl.scrollTop = logEl.scrollHeight;
    const pm = /^(listed|progress) (\d+)\/(\d+)/.exec(m);
    if (pm && +pm[3]) setProgress(Math.round((pm[1] === "listed" ? 0 : 20) + (+pm[2] / +pm[3]) * (pm[1] === "listed" ? 20 : 80)));
  };
  const summary = () => {
    const bad = lines.filter((l) => /^(FAIL|WARN|ERROR)/.test(l));
    const groups = {};
    bad.forEach((l) => { const k = l.replace(/^(\w+)[^:]*:\s*/, "$1 ").replace(/[0-9a-f]{32}/g, "<id>"); groups[k] = (groups[k] || 0) + 1; });
    return [
      "=== first 8 lines ===", ...lines.slice(0, 8),
      `=== ${bad.length} FAIL/WARN/ERROR lines, grouped ===`,
      ...Object.entries(groups).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, n]) => `${n}x ${k.slice(0, 200)}`),
      "=== first 3 bad lines ===", ...bad.slice(0, 3),
      "=== last 12 lines ===", ...lines.slice(-12),
    ].join("\n");
  };
  const copyText = async (t) => {
    try { await navigator.clipboard.writeText(t); return true; } catch (e) {
      const ta = document.createElement("textarea"); ta.value = t; document.body.appendChild(ta); ta.select();
      const ok = document.execCommand("copy"); ta.remove(); return ok;
    }
  };

  // ---------- measurements: crawl age/duration, index size, search time ----------
  const ago = (iso) => { const m = Math.round((Date.now() - new Date(iso)) / 60000); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`; };
  const dur = (s) => (s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`);
  async function refreshStatus() {
    const m = await getMeta(`${TENANT}|lastCrawl`);
    $("status").textContent = m ? `Indexed ${ago(m.at)}${m.secs != null ? ` · crawl took ${dur(m.secs)}, ${m.nNew} changed` : ""}` : "Not crawled yet";
  }
  let statsCache = null;
  async function refreshStats() {
    if (!statsCache) {
      let docs = 0, chars = 0;
      const arts = new Set();
      await scan((d) => { docs++; chars += d.text.length; if (/^(iflow|valuemapping)$/.test(d.artifactKey.split("|")[1])) arts.add(d.artifactKey); });
      statsCache = { docs, chars, arts: arts.size };
    }
    $("stats").textContent = `${statsCache.docs.toLocaleString()} entries · ${statsCache.arts} artifacts · ~${(statsCache.chars / 1048576).toFixed(1)} MB of text`;
  }

  const applyTheme = (key) => { const k = THEMES[key] ? key : "win98"; $("skin").textContent = THEMES[k].css; $("theme").value = k; };
  $("theme").onchange = async () => { applyTheme($("theme").value); await setMeta("theme", { name: $("theme").value }); };
  applyTheme("win98");
  getMeta("theme").then((m) => { if (m && THEMES[m.name]) applyTheme(m.name); });
  const showPanel = () => { $("panel").classList.add("open"); refreshStatus(); refreshStats(); loadCorpus().catch(() => {}); $("term").focus(); };
  $("fab").onclick = () => { if ($("panel").classList.contains("open")) $("panel").classList.remove("open"); else { showPanel(); firstTour(); } };
  $("close").onclick = () => $("panel").classList.remove("open");
  $("min").onclick = () => $("panel").classList.toggle("min");
  $("tf").onclick = () => { $("adv").hidden = !$("adv").hidden; $("tf").classList.toggle("on", !$("adv").hidden); };
  const showTools = (on) => { $("tools").hidden = !on; $("tt").classList.toggle("on", on); };
  $("tt").onclick = () => showTools($("tools").hidden);
  $("panel").addEventListener("keydown", (e) => { if (e.key !== "Escape") return; if (tourStep >= 0) endTour(); else $("panel").classList.remove("open"); });

  // ---------- tutorial ----------
  // Starts by itself the first time the panel is opened on a tenant, later from Tools > Show tutorial or the toolbar window.
  // It only explains: it never starts a crawl or a search. The highlighted controls stay usable.
  const sampleTag = (how, label) => `<span class="tag t-${how}">${label}</span>`;
  const TOUR = [
    { title: "Welcome to CPI Global Search", at: null, html: `<p>Find a value anywhere inside your iFlows: a user name, a host, a credential alias, a parameter or a line in a script.</p><p>Your data stays in this browser. The extension only reads from the tenant you have open.</p>` },
    { title: "First, crawl this tenant", at: "crawl", tools: true, html: `<p>Under <b>Tools</b>, click <b>Crawl this tenant</b> to build the search index. You need this once before you can search.</p><p>The first crawl can take a few minutes on a large tenant. Later crawls only fetch what changed.</p>` },
    { title: "Search for a value", at: "term", html: `<p>Type a value and press Enter. Upper and lower case do not matter.</p><p>Use <b>*</b> as a wildcard, for example <b>sftp*example</b>.</p>` },
    { title: "Read the results", at: "out", html: `<p>A label shows where each match was found:</p><p>${sampleTag("typediniFlow", "typed in iFlow")}${sampleTag("parameter", "parameter")}${sampleTag("script", "script")}${sampleTag("security", "security")}</p><p>Click a result title to open the iFlow in Design.</p>` },
    { title: "More to explore", at: "menu", html: `<p><b>Filters</b> narrows by adapter and direction. <b>ProcessDirect map</b> shows who provides and who calls each address.</p><p><b>Tools</b> has the Excel export, <b>Clear index</b> and this tutorial.</p>` },
  ];
  let tourStep = -1, tourSeen = false, toolsWereOpen = false;
  const tourTarget = () => { const at = tourStep < 0 ? null : TOUR[tourStep].at; return at === "menu" ? shadow.querySelector(".menubar") : at && $(at); };
  function placeTour() {
    if (tourStep < 0) return;
    const panel = $("panel"), box = panel.getBoundingClientRect(), card = $("tourcard"), ring = $("tourring"), t = tourTarget();
    if (!box.width) return;
    const W = panel.clientWidth, H = panel.clientHeight, ox = box.left + panel.clientLeft, oy = box.top + panel.clientTop;
    const cw = card.offsetWidth, chh = card.offsetHeight, r = t && t.getBoundingClientRect();
    const clamp = (v, max) => Math.max(8, Math.min(v, max - 8));
    if (!r || !r.width) { // no control to point at: dim the panel and center the card
      Object.assign(ring.style, { left: "50%", top: "50%", width: "0", height: "0", opacity: "0" });
      Object.assign(card.style, { left: clamp((W - cw) / 2, W - cw) + "px", top: clamp((H - chh) / 2, H - chh) + "px" });
      return;
    }
    const x = r.left - ox, y = r.top - oy;
    Object.assign(ring.style, { left: x - 4 + "px", top: y - 4 + "px", width: r.width + 8 + "px", height: r.height + 8 + "px", opacity: "1" });
    const below = y + r.height + 14, above = y - chh - 14;
    const top = below + chh <= H - 8 ? below : above >= 8 ? above : y + r.height - chh - 14; // a tall target gets the card inside it
    Object.assign(card.style, { left: clamp(x, W - cw) + "px", top: clamp(top, H - chh) + "px" });
  }
  function showStep(n) {
    const s = TOUR[n];
    tourStep = n;
    showTools(!!s.tools || running || toolsWereOpen);
    $("tourbox").hidden = false;
    $("tourcount").textContent = `Step ${n + 1} of ${TOUR.length}`;
    $("tourtitle").textContent = s.title;
    $("tourtext").innerHTML = s.html;
    $("tourback").disabled = n === 0;
    $("tournext").textContent = n === TOUR.length - 1 ? "Finish" : "Next";
    placeTour();
    $("tournext").focus();
  }
  function startTour() { if (tourStep < 0) toolsWereOpen = !$("tools").hidden; $("panel").classList.remove("min"); showStep(0); }
  const saveTourSeen = () => setMeta("tour", { seen: true }).catch(() => {});
  async function endTour(finished) {
    tourStep = -1; tourSeen = true;
    $("tourbox").hidden = true;
    showTools(running || toolsWereOpen);
    $("term").focus();
    saveTourSeen();
    // after Finish, a tenant without an index gets the crawl button ready to click
    if (finished === true && !running && !(await getMeta(`${TENANT}|lastCrawl`).catch(() => true)) && tourStep < 0) { showTools(true); $("crawl").focus(); }
  }
  async function firstTour() {
    if (tourSeen || tourStep >= 0) return placeTour();
    const m = await getMeta("tour").catch(() => null);
    if (m && m.seen) tourSeen = true;
    else if (tourStep < 0 && $("panel").classList.contains("open")) startTour();
  }
  $("tour").onclick = startTour;
  $("tourskip").onclick = () => endTour();
  $("tourback").onclick = () => showStep(Math.max(0, tourStep - 1));
  $("tournext").onclick = () => (tourStep === TOUR.length - 1 ? endTour(true) : showStep(tourStep + 1));
  const tourResize = new ResizeObserver(placeTour); // the log, chips and theme change the layout below the card
  ["panel", "out", "tools", "tourcard"].forEach((id) => tourResize.observe($(id)));

  // Toolbar window: is the extension on this page, open the panel, show the tutorial.
  const ext = globalThis.chrome && chrome.runtime;
  if (ext && ext.onMessage) ext.onMessage.addListener((m, sender, reply) => {
    if (!m || !m.cpisx || sender.id !== ext.id) return;
    if (m.cpisx === "open" || m.cpisx === "tour") { $("panel").classList.remove("min"); showPanel(); if (m.cpisx === "tour") startTour(); else firstTour(); }
    reply({ ok: true });
  });
  let running = false;
  const exclusive = (fn) => async () => {
    if (running) return;
    running = true; $("crawl").disabled = $("probe").disabled = true;
    logEl.textContent = ""; lines.length = 0; setProgress(0);
    try { await fn(log); } catch (e) { log("ERROR " + e.message); }
    pairCache = null; statsCache = null; corpus = null;
    running = false; $("crawl").disabled = $("probe").disabled = false;
    setProgress(null); refreshStatus(); refreshStats();
  };
  $("probe").onclick = exclusive(probe);
  $("copy").onclick = async () => { const ok = await copyText(summary()); $("status").textContent = ok ? "Summary copied" : "Copy blocked, use Save full log"; };
  $("save").onclick = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/plain" }));
    a.download = `cpisx-log-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.txt`;
    a.click();
  };
  $("stop").onclick = () => { stopFlag = true; };
  $("clear").onclick = async () => {
    if (confirm("Delete the local index for this tenant?")) { await clearAll(); await setMeta("theme", { name: $("theme").value }); await setMeta("tier", { value: tierSetting }); if (tourSeen) await saveTourSeen(); pairCache = null; statsCache = null; corpus = null; $("out").innerHTML = `<div class="empty"><b>Index cleared.</b><br>Open Tools and crawl this tenant.</div>`; $("facets").innerHTML = ""; refreshStatus(); refreshStats(); }
  };
  $("crawl").onclick = exclusive(crawl);
  // ---------- catalog export (.xlsx) ----------
  const download = (blob, name) => { const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; a.click(); };
  async function exportCatalog() {
    const c = await loadCorpus();
    const metas = (t) => c.docs.filter((d) => d.type === t).map((d) => d.meta);
    const pkgs = metas("pkgmeta"), arts = metas("artmeta");
    if (!pkgs.length) return log("No catalog data yet. Click Crawl this tenant (without a package filter) once, then export.");
    const tier = tierSetting || P.tierOf(TENANT);
    if (!tier) log("WARN could not tell the tier from the host name, so no tier column is filled. Pick it under Tools > Tier.");
    const chans = c.docs.filter((d) => d.type === "channel").map((d) => ({ artifact: d.artifact, pkg: d.pkg, adapter: d.adapter, direction: d.direction, text: d.text }));
    const rt = metas("runtime");
    const runtime = rt.length ? new Map(rt.map((r) => [r.id, r.status])) : null;
    if (!runtime) log("WARN no runtime status in the index, so the tier status column stays empty (run a crawl; see 'runtime artifacts' in the log)");
    const cat = P.buildCatalog({ pkgs, arts, chans, runtime, tier, onlyPerson: $("onlyperson").checked });
    const bytes = await CPISX_XLSX.build([
      { name: "Packages", table: "Packages", headers: cat.packageHeaders, rows: cat.packageRows, widths: [38, 52, 10, 10, 10, 10, 60, 30] },
      { name: "iFlows", table: "iFlows", headers: cat.iflowHeaders, rows: cat.iflowRows, widths: [50, 66, 48, 43, 18, 18, 18, 18, 38, 50, 19] },
    ]);
    const name = `CPI_Packages_iFlows_${tier || "UNKNOWN"}_${new Date().toISOString().slice(0, 10)}.xlsx`;
    download(new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), name);
    const s = cat.stats;
    log(`exported ${name}: ${s.packagesOut} packages, ${s.iflowsOut} iFlows`);
    log(`excluded: ${s.sapExcluded} SAP-provided packages${$("onlyperson").checked ? `, ${s.personExcluded} not created by a person` : ""}`);
    log(`filled: Endpoint URL ${s.urlEntries}, ProcessDirect Address ${s.pdUrls}, Linked iFlow IDs ${s.linked}, ${tier || "tier"} status ${s.statusSet}`);
    $("status").textContent = "Catalog exported";
  }
  let tierSetting = "";
  getMeta("tier").then((m) => { if (m) { tierSetting = m.value || ""; $("tier").value = tierSetting; } });
  $("tier").onchange = async () => { tierSetting = $("tier").value; await setMeta("tier", { value: tierSetting }); };
  $("exportx").onclick = async () => { logEl.textContent = ""; lines.length = 0; try { await exportCatalog(); } catch (e) { log("ERROR " + e.message); } };


  // Search -> classify each hit -> drop redundant ones -> show chips -> render cards.
  let lastHits = [], lastMs = 0;
  const active = {};
  const FACETS = [["how", "Found as"], ["adapter", "Adapter"], ["direction", "Direction"], ["tenant", "Tenant"]];
  const KIND = { iflow: "iFlow", valuemapping: "Value mapping", usercredential: "User credential", oauth2: "OAuth2 credential", secureparam: "Secure parameter", security: "Security material", keystore: "Keystore" };
  const tagHtml = (info) => `<span class="tag t-${esc(info.how.replace(/\W+/g, ""))}">${esc(info.label)}</span>`;
  const refLink = (r) => { const href = P.deepLink(r.tenant, r.kind, r.pkg, r.artifact); const t = esc(r.name || r.artifact); return href ? `<a href="${esc(href)}" target="_blank" rel="noopener">${t}</a>` : t; };
  const refList = (rs) => (rs.length ? rs.map(refLink).join(", ") : "<i>none in index</i>");
  const pairHtml = (d, e) => e ? `<div class="pair">${d.direction === "Sender" ? "Called by: " + refList(e.consumers) : "Provided by: " + refList(e.providers)}</div>` : "";
  const passes = (h, skip) => FACETS.every(([k]) => k === skip || !active[k] || h.f[k] === active[k]);
  const matchHtml = ({ d, via, info, pair, snippet: s }) =>
    `<div class="match"><div class="mhead">${tagHtml(info)}<span class="loc" title="${esc(d.location)}">${esc(d.location)}</span>${via ? `<span class="via">${esc(via)}</span>` : ""}</div>` +
    `<div class="code">${esc(s.pre)}<mark>${esc(s.hit)}</mark>${esc(s.post)}</div>${pairHtml(d, pair)}</div>`;
  const cardHtml = (g) => {
    const kind = g.d.artifactKey.split("|")[1];
    const href = P.deepLink(g.d.tenant, kind, g.d.pkg, g.d.artifact);
    const title = esc(g.d.artifactName || g.d.artifact);
    const first = g.items.slice(0, 3), rest = g.items.slice(3);
    return `<div class="card"><h3>${href ? `<a href="${esc(href)}" target="_blank" rel="noopener">${title}</a>` : title}</h3>` +
      `<div class="sub2">${[KIND[kind] || kind, g.d.pkgName || g.d.pkg, g.d.tenant.split(".")[0]].filter((x, i, a) => x && a.indexOf(x) === i).map(esc).join(" · ")}</div>` +
      first.map(matchHtml).join("") +
      (rest.length ? `<details class="more"><summary>${rest.length} more match${rest.length > 1 ? "es" : ""}</summary>${rest.map(matchHtml).join("")}</details>` : "") + `</div>`;
  };

  function render() {
    $("facets").innerHTML = FACETS.map(([k, label]) => {
      const counts = new Map();
      lastHits.filter((h) => passes(h, k)).forEach((h) => { const v = h.f[k]; if (v) counts.set(v, (counts.get(v) || 0) + 1); });
      if (counts.size === 0 || (counts.size === 1 && !active[k])) return ""; // nothing to narrow by
      return `<div class="facet"><span class="lbl">${label}</span>` + [...counts].sort((x, y) => y[1] - x[1]).map(([v, n]) =>
        `<button class="chip${active[k] === v ? " on" : ""}" data-k="${esc(k)}" data-v="${esc(v)}">${esc(v)}<b>${n}</b></button>`).join("") + `</div>`;
    }).join("");

    const groups = new Map();
    lastHits.filter((h) => passes(h)).forEach((h) => {
      const k = h.d.groupKey || h.d.artifactKey;
      if (!groups.has(k)) groups.set(k, { d: h.d, items: [] });
      groups.get(k).items.push(h);
    });
    groups.forEach((g) => g.items.sort((x, y) => (y.d.type === "channel") - (x.d.type === "channel")));
    const list = [...groups.values()].sort((x, y) => (x.d.artifactName || "").localeCompare(y.d.artifactName || ""));
    const total = list.reduce((n, g) => n + g.items.length, 0);
    $("out").innerHTML = `<div class="summary"><span>${total} match${total === 1 ? "" : "es"} in ${list.length} artifact${list.length === 1 ? "" : "s"}${list.length > 100 ? " (showing first 100)" : ""}</span></div>` +
      (list.length ? list.slice(0, 100).map(cardHtml).join("") : `<div class="empty">No hits with these chips selected.</div>`);
    $("timing").textContent = `Search ${lastMs} ms`;
  }
  $("facets").onclick = (e) => {
    const b = e.target.closest && e.target.closest("button.chip");
    if (!b) return;
    active[b.dataset.k] = active[b.dataset.k] === b.dataset.v ? null : b.dataset.v;
    render();
  };

  async function emptyHtml(term) {
    const n = await tx("docs", "readonly", (s) => s.count());
    return n ? `<div class="empty"><b>No matches</b> for "${esc(term)}".<br>Try a shorter value, or crawl again if the iFlow is new.</div>`
             : `<div class="empty"><b>The index is empty.</b><br>Open Tools and click Crawl this tenant first.</div>`;
  }

  async function renderPairs() {
    const term = $("term").value.trim();
    const wq = P.compileQuery(term);
    const t0 = performance.now();
    setBusy(true);
    await nextPaint();
    try {
      const map = await pairMap();
      $("facets").innerHTML = "";
      const order = ["no provider", "several providers", "no address", "dynamic", "no consumer", "ok"];
      const all = [...map.values()].map((e) => ({ e, issue: P.pairIssue(e) }));
      const shown = all.filter(({ e }) => !wq.lits.length || wq.test(e.address) || [...e.providers, ...e.consumers].some((r) => wq.test(r.name || "")))
        .sort((x, y) => order.indexOf(x.issue) - order.indexOf(y.issue) || x.e.address.localeCompare(y.e.address));
      const counts = {};
      shown.forEach(({ issue }) => { counts[issue] = (counts[issue] || 0) + 1; });
      $("out").innerHTML = `<div class="summary"><span>${shown.length} address${shown.length === 1 ? "" : "es"}${term ? ` matching "${esc(term)}"` : ""}: ${order.filter((k) => counts[k]).map((k) => `${counts[k]} ${k}`).join(", ") || "none"}</span></div>` +
        `<div class="sub2">Based on indexed design versions only. Skipped packages and dynamic addresses can hide a provider or consumer.</div>` +
        shown.slice(0, 200).map(({ e, issue }) => `<div class="card"><h3>${esc(e.address || "(no address)")} <span class="tag t-${esc(issue.replace(/\W+/g, ""))}" style="vertical-align:middle">${esc(issue)}</span></h3>` +
          `<div class="pair">Provided by: ${refList(e.providers)}</div><div class="pair">Called by: ${refList(e.consumers)}</div></div>`).join("");
      $("timing").textContent = `Map ${Math.round(performance.now() - t0)} ms`;
    } catch (e) { $("out").innerHTML = `<div class="empty">Could not build the map: ${esc(e.message)}</div>`; }
    finally { setBusy(false); }
  }

  const run = async () => {
    const term = $("term").value.trim();
    const filter = { type: $("type").value, adapter: $("adapter").value.trim(), direction: $("direction").value, hardcoded: $("hard").checked };
    if (!term.replace(/\*/g, "") && !filter.adapter && !filter.direction) return;
    const t0 = performance.now();
    setBusy(true);
    await nextPaint();
    try {
      const q = P.compileQuery(term);
      const hits = await search(term, filter);
      const per = new Map(); // per artifact: parameters already shown by a channel hit, channel/param presence
      hits.forEach((h) => {
        h.info = P.describe(h.d, h.snippet.pre + h.snippet.hit + h.snippet.post);
        const a = per.get(h.d.artifactKey) || { params: new Set(), channel: false, param: false };
        if (h.d.type === "channel") { a.channel = true; if (h.info.param) a.params.add(h.info.param); }
        if (h.d.type === "param") a.param = true;
        per.set(h.d.artifactKey, a);
      });
      lastHits = hits.filter((h) => {
        const a = per.get(h.d.artifactKey);
        if (h.d.type === "param" && a.params.has(h.info.param)) return false;   // the channel hit already shows {{param}}
        if (a.channel && h.info.how === "iFlow XML") {                           // raw XML repeats the parsed channels, so only keep a match outside them
          const rest = P.withoutChannels(h.d.text), m = q.find(rest);
          if (!m) return false;
          h.snippet = snip(rest, m.i, m.len);
        }
        if (a.param && /parameters\.prop$/i.test(h.d.location)) return false;    // single parameter rows replace the file hit
        return true;
      });
      lastHits.forEach((h) => {
        h.f = { how: h.info.how, adapter: h.d.type === "channel" ? h.d.adapter : "", direction: h.d.type === "channel" ? h.d.direction : "", tenant: h.d.tenant.split(".")[0] };
      });
      if (lastHits.some((h) => pairOf(h.d))) {
        const map = await pairMap();
        lastHits.forEach((h) => { const pr = pairOf(h.d); if (pr) h.pair = map.get(`${pr.label}|${P.keyedValue(h.d.text, pr.key)}`) || null; });
      }
      Object.keys(active).forEach((k) => delete active[k]);
      lastMs = Math.round(performance.now() - t0);
      if (!lastHits.length) { $("facets").innerHTML = ""; $("out").innerHTML = await emptyHtml(term); $("timing").textContent = `Search ${lastMs} ms`; }
      else render();
    } catch (e) { $("out").innerHTML = `<div class="empty">Search failed: ${esc(e.message)}</div>`; }
    finally { setBusy(false); }
  };
  $("go").onclick = run;
  $("pairs").onclick = renderPairs;
  $("term").addEventListener("keydown", (e) => { if (e.key === "Enter") run(); });
  $("adapter").addEventListener("keydown", (e) => { if (e.key === "Enter") run(); });
})();
