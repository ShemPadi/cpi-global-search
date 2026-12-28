/*
 * CPI Global Search - pure parsing helpers (no network, no storage).
 * Loaded before content.js; shared through globalThis.CPISX.
 */
globalThis.CPISX = (() => {
  // Java .properties: "\:" "\=" "\ " and \uXXXX escapes, line continuations, "=" or ":" separator.
  function parseProps(text) {
    const out = [];
    const lines = text.split(/\r\n|\n|\r/);
    for (let i = 0; i < lines.length; i++) {
      let l = lines[i].replace(/^[ \t\f]+/, "");
      if (!l || l[0] === "#" || l[0] === "!") continue;
      while (/(^|[^\\])(\\\\)*\\$/.test(l) && i + 1 < lines.length) l = l.slice(0, -1) + lines[++i].replace(/^[ \t\f]+/, "");
      let p = 0;
      while (p < l.length && !/[=: \t\f]/.test(l[p])) p += l[p] === "\\" ? 2 : 1;
      const key = unescapeProp(l.slice(0, p));
      const value = unescapeProp(l.slice(p).replace(/^[ \t\f]*[=:]?[ \t\f]*/, ""));
      if (key) out.push([key, value]);
    }
    return out;
  }
  const unescapeProp = (s) => s.replace(/\\(u[0-9a-fA-F]{4}|[\s\S])/g, (_, c) =>
    c.length === 5 ? String.fromCharCode(parseInt(c.slice(1), 16)) : ({ t: "\t", n: "\n", r: "\r", f: "\f" }[c] ?? c));

  // .iflw holds tables as XML escaped inside XML, so values can be escaped twice.
  const NAMED = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };
  const decodeOnce = (s) => s.replace(/&(?:(lt|gt|quot|apos|amp)|#(\d{1,7})|#x([0-9a-fA-F]{1,6}));/g, (m, n, d, h) => {
    if (n) return NAMED[n];
    const cp = d ? parseInt(d, 10) : parseInt(h, 16);
    return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
  });
  const decodeEntities = (s) => decodeOnce(decodeOnce(s));

  const resolve = (value, params) => value.replace(/\{\{([^{}]+)\}\}/g, (m, k) => params.get(k.trim()) ?? m);

  // One entry per messageFlow (= channel). params: Map of externalized parameter -> value.
  function parseChannels(iflw, params = new Map()) {
    const doc = new DOMParser().parseFromString(iflw, "application/xml");
    if (doc.getElementsByTagName("parsererror").length) throw new Error("iflw is not well-formed XML");
    const names = new Map(), types = new Map();
    for (const p of doc.getElementsByTagNameNS("*", "participant")) {
      names.set(p.getAttribute("id"), p.getAttribute("name") || "");
      for (const a of p.attributes) if (a.localName === "type") types.set(p.getAttribute("id"), a.value);
    }
    return [...doc.getElementsByTagNameNS("*", "messageFlow")].map((mf) => {
      const props = {}, raw = {};
      for (const p of mf.getElementsByTagNameNS("*", "property")) {
        const kid = (n) => [...p.children].find((c) => c.localName === n)?.textContent.trim() || "";
        const k = kid("key");
        if (k) { const rv = kid("value"); raw[k] = rv; props[k] = resolve(rv, params); }
      }
      const src = mf.getAttribute("sourceRef"), tgt = mf.getAttribute("targetRef");
      const uri = props.cmdVariantUri || "";
      // Older flows leave ComponentType/direction empty; the variant URI or the participants still tell.
      const adapter = props.ComponentType || (uri.match(/cname::(?:[^/:]+:)?([^/]+)/) || [])[1] || "unknown";
      const direction = props.direction || (uri.match(/direction::([^/]+)/) || [])[1] ||
        (/EndpointSender/i.test(types.get(src)) ? "Sender" : /EndpointRe(c|ie)/i.test(types.get(tgt)) ? "Receiver" : "");
      return { id: mf.getAttribute("id"), name: mf.getAttribute("name") || props.Name || "", adapter, direction,
               system: props.system || names.get(src) || names.get(tgt) || "", props, raw };
    });
  }

  // The .iflw text without its messageFlow (= channel) blocks: steps, process settings, mappings.
  const withoutChannels = (xml) => xml.replace(/<((?:[\w.-]+:)?messageFlow)\b[^>]*?(?:\/>|>[\s\S]*?<\/\1>)/g, "\n");

  const NOISE = /^(cmdVariantUri|Component(NS|SWCV\w*|Type)|componentVersion|(Transport|Message)Protocol\w*|direction)$/;
  const channelText = (c) => [`${c.adapter} ${c.direction} | ${c.name} | ${c.system}`,
    ...Object.entries(c.props).filter(([k, v]) => v && !NOISE.test(k))
      .map(([k, v]) => `${k} = ${v}${c.raw && c.raw[k] !== v ? `   <- ${c.raw[k]}` : ""}`)].join("\n");

  const SEGMENT = { iflow: "integrationflows", valuemapping: "valuemappings" };
  const deepLink = (host, kind, pkg, artifact) => SEGMENT[kind] && pkg && artifact
    ? `https://${host}/shell/design/contentpackage/${encodeURIComponent(pkg)}/${SEGMENT[kind]}/${encodeURIComponent(artifact)}` : null;

  // What a hit means, in plain words, so the user does not need to know adapters or file types.
  const describe = (d, line) => {
    const t = d.type, loc = d.location || "";
    if (t === "channel") {
      const m = /<-\s*\{\{([^}]+)\}\}/.exec(line || "");
      return m ? { how: "parameter", label: `parameter {{${m[1].trim()}}}`, param: m[1].trim() } : { how: "typed in iFlow", label: "typed in iFlow" };
    }
    if (t === "param") return { how: "parameter", label: "externalized parameter", param: loc.replace(/^param /, "") };
    if (t === "keystore") return { how: "security", label: "keystore" };
    const SEC = { usercredential: "user credential", oauth2: "OAuth2 credential", secureparam: "secure parameter", security: "security material" };
    if (SEC[t]) return { how: "security", label: SEC[t] };
    if (t === "name") return { how: "name", label: "iFlow name/description" };
    if (t === "valuemapping") return { how: "mapping", label: "value mapping" };
    if (/\.(groovy|gsh|js)$/i.test(loc)) return { how: "script", label: "script" };
    if (/\.(mmap|xsl|xslt|xsd|wsdl|edmx)$/i.test(loc)) return { how: "mapping", label: "mapping/schema" };
    if (/\.iflw$/i.test(loc)) return { how: "iFlow XML", label: "iFlow XML" };
    return { how: "other", label: loc || "file" };
  };

  // "key = value   <- {{param}}" line in channel text -> the (resolved) value.
  const keyedValue = (text, key) => { const m = new RegExp(`^${key} = (.*?)(?:   <- .*)?$`, "mi").exec(text || ""); return m ? m[1].trim() : ""; };
  const isDynamic = (a) => /\$\{|\{\{/.test(a);
  // Health of one address: e = { address, providers[], consumers[] }
  const pairIssue = (e) => !e.address ? "no address" : isDynamic(e.address) ? "dynamic"
    : e.consumers.length && !e.providers.length ? "no provider" : e.providers.length > 1 ? "several providers"
    : e.providers.length && !e.consumers.length ? "no consumer" : "ok";

  // Query with * wildcards (any characters within one line), case-insensitive.
  // Leading and trailing * are redundant for substring search, so *abc* equals abc. A query without * behaves as a plain substring.
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const compileQuery = (term) => {
    const lits = String(term || "").trim().split("*").filter(Boolean).map((p) => p.toLowerCase());
    if (!lits.length) return { lits, find: () => null, test: () => false };
    if (lits.length === 1) {
      const n = lits[0];
      return { lits, find: (text) => { const i = text.toLowerCase().indexOf(n); return i < 0 ? null : { i, len: n.length }; }, test: (s) => s.toLowerCase().includes(n) };
    }
    const rx = new RegExp(lits.map(escapeRe).join("[^\\n]*?"), "i");
    return {
      lits,
      find: (text) => { const lc = text.toLowerCase(); for (const l of lits) if (!lc.includes(l)) return null; const m = rx.exec(text); return m ? { i: m.index, len: m[0].length } : null; },
      test: (s) => rx.test(s),
    };
  };

  // ---------- catalog export (pure, testable). One row per package and per iFlow. ----------
  const TIERS = ["DEV", "QAS", "UAT", "PROD"];
  const PACKAGE_HEADERS = ["Package ID", "Package Name", "DEV", "QAS", "UAT", "PROD", "Description", "Keywords"];
  const IFLOW_HEADERS = ["iFlow ID", "iFlow Name", "Endpoint URL", "ProcessDirect Address", "DEV", "QAS", "UAT", "PROD", "Package ID", "Linked iFlow IDs", "Created By"];
  // Tier from the tenant host name, e.g. "dev-integration-acme" -> DEV. The user can override it in Tools.
  const TIER_WORDS = { dev: "DEV", develop: "DEV", development: "DEV", test: "QAS", tst: "QAS", qa: "QAS", qas: "QAS", uat: "UAT", stage: "UAT", staging: "UAT", stg: "UAT", prod: "PROD", prd: "PROD", production: "PROD", live: "PROD" };
  const tierOf = (host) => { for (const w of String(host || "").split(".")[0].toLowerCase().split(/[-_]/)) if (TIER_WORDS[w]) return TIER_WORDS[w]; return ""; };
  // A person has an e-mail style user. Technical users (sb-...|it!b..., used by transports) do not.
  const isPerson = (u) => /@/.test(u || "") && !/^sb-/i.test(u) && !/\|it!/i.test(u);
  const firstName = (u) => { if (!isPerson(u)) return ""; const f = String(u).split("@")[0].split(".")[0]; return f ? f[0].toUpperCase() + f.slice(1).toLowerCase() : ""; };
  const isSapPackage = (p) => /read_only|config/i.test(String(p.privilegeState || "")) || p.partnerContent === true || p.partnerContent === "true"
    || String(p.vendor || "").trim().toUpperCase() === "SAP" || /^com\.sap\./i.test(p.technicalName || "");

  function buildCatalog({ pkgs, arts, chans, runtime, tier, onlyPerson }) {
    const stats = { packages: pkgs.length, sapExcluded: 0, personExcluded: 0, packagesOut: 0, iflowsOut: 0, urlEntries: 0, pdUrls: 0, linked: 0, statusSet: 0 };
    const keep = new Map();
    for (const p of pkgs) {
      if (isSapPackage(p)) { stats.sapExcluded++; continue; }
      if (onlyPerson && !isPerson(p.createdBy)) { stats.personExcluded++; continue; }
      keep.set(p.technicalName, p);
    }
    const tierCols = (v) => TIERS.map((t) => (t === tier ? v : ""));
    const kw = (k) => (Array.isArray(k) ? k.join(", ") : String(k || ""));
    const packageRows = [...keep.values()].sort((a, b) => a.technicalName.localeCompare(b.technicalName))
      .map((p) => [p.technicalName, p.title || "", ...tierCols("yes"), p.description || p.shortDescription || "", kw(p.keywords)]);

    const add = (m, k, v) => { if (!m.has(k)) m.set(k, new Set()); m.get(k).add(v); };
    const provides = new Map(), calls = new Map(), providers = new Map(), consumers = new Map(), urlOf = new Map();
    for (const c of chans) {
      if (!keep.has(c.pkg)) continue;
      const address = keyedValue(c.text, "address");
      if (/^processdirect$/i.test(c.adapter || "")) {
        if (!address) continue;
        if (c.direction === "Sender") { add(provides, c.artifact, address); add(providers, address, c.artifact); }
        else if (c.direction === "Receiver") { add(calls, c.artifact, address); add(consumers, address, c.artifact); }
      } else if (c.direction === "Sender" && /^(https?|soap|odata.*)$/i.test(c.adapter || "")) {
        const u = keyedValue(c.text, "urlPath") || address;
        if (u) add(urlOf, c.artifact, u);
      }
    }
    const status = (id) => {
      if (!runtime) return "";
      if (!runtime.has(id)) return "undeployed";
      const s = String(runtime.get(id) || "");
      return /^started$/i.test(s) ? "active" : (s ? s.toLowerCase() : "deployed");
    };
    const list = (set) => [...(set || [])].sort().join(", ");
    const iflowRows = arts.filter((a) => keep.has(a.pkg)).sort((a, b) => a.id.localeCompare(b.id)).map((a) => {
      const linked = new Set();
      for (const addr of provides.get(a.id) || []) for (const id of consumers.get(addr) || []) if (id !== a.id) linked.add(id);
      for (const addr of calls.get(a.id) || []) for (const id of providers.get(addr) || []) if (id !== a.id) linked.add(id);
      const url = list(urlOf.get(a.id)), pd = list(provides.get(a.id)), st = status(a.id);
      if (url) stats.urlEntries++;
      if (pd) stats.pdUrls++;
      if (linked.size) stats.linked++;
      if (st) stats.statusSet++;
      return [a.id, a.name || "", url, pd, ...tierCols(st), a.pkg, list(linked), firstName(a.createdBy)];
    });
    stats.packagesOut = packageRows.length;
    stats.iflowsOut = iflowRows.length;
    return { packageHeaders: PACKAGE_HEADERS, packageRows, iflowHeaders: IFLOW_HEADERS, iflowRows, stats };
  }

  return { parseProps, decodeEntities, resolve, parseChannels, withoutChannels, channelText, deepLink, describe, keyedValue, pairIssue, compileQuery, buildCatalog, tierOf, isPerson, firstName };
})();
