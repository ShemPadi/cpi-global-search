/*
 * CPI Global Search - B2B Flow
 * Shows each live B2B flow, from partner to receiver, from the Partner Directory, the iFlow index and the message log.
 * GET only, and only to the tenant that is open. Messages are read on demand and never stored.
 * "Agreement details" is off by default. It reads Trading Partner Management pages, which are not a published SAP API.
 * Rule: a link that cannot be confirmed is shown as unknown, never guessed.
 */
globalThis.CPIB2B = (() => {
  try { performance.setResourceTimingBufferSize(5000); } catch (e) {}
  const O = location.origin, PD = O + "/odata/api/v1/", PAGE = 500;
  const WANT = {
    agreement: "SAP_TPM_Agreement_Name", version: "SAP_TPM_Agreement_VersionInfo", transaction: "SAP_TPA_BT_Name", direction: "SAP_TPA_BTA_Direction",
    message: "SAP_EDI_REC_Message_Type", standard: "SAP_EDI_REC_Document_Standard", adapter: "SAP_COM_REC_Adapter_Type", address: "SAP_PROCESS_DIRECT_REC_Address",
    mapping: "SAP_EDI_REC_Custom_Main_Mapping", sndName: "SAP_TPA_SND_Trading_Partner_Name", recName: "SAP_TPA_REC_Trading_Partner_Name",
    sndSystem: "SAP_TPM_SND_SYSTEM_INSTANCE_NAME", recSystem: "SAP_TPM_REC_SYSTEM_INSTANCE_NAME", sndId: "SAP_EDI_REC_Sender_ID", recId: "SAP_EDI_REC_Receiver_ID",
    status: "SAP_TPM_Pid_Status", parent: "SAP_TPM_Pid_Parent_Id",
  };

  const SAPPKG = "CloudIntegrationTradingPartnerManagementV2";

  // ---------- pure helpers ----------
  const norm = (a) => String(a || "").trim().replace(/^\/+/, "").toLowerCase();
  const KEY = /^[A-Za-z_$@][A-Za-z_$@.]{0,60}$/;
  const props = (x) => (x && x.Properties) || {};
  // Connection types that SAP ships a Step 1 iFlow for.
  const TYPES = { AS2: /^as2$/i, IDoc: /^idoc(_?soap)?$/i, SOAP: /^soap/i, SFTP: /^sftp$/i, ProcessDirect: /^process[\s_-]?direct$/i };
  const typeOf = (v) => (Object.entries(TYPES).find(([, re]) => re.test(String(v).trim())) || [""])[0];
  const typeOfFlow = (name) => typeOf((/sender\s+(.+?)\s+communication flow/i.exec(name || "") || [])[1] || "");
  // A hint only: a channel name can say anything.
  const typeHint = (name) => { const h = Object.entries({ AS2: /as2/i, IDoc: /idoc/i, SOAP: /soap/i, SFTP: /sftp/i, ProcessDirect: /process[\s_-]?direct/i }).filter(([, re]) => re.test(name || "")); return h.length === 1 ? h[0][0] : ""; };
  // Finds the object that describes a channel by its exact id and returns the adapter types in it.
  function channelIn(json, id) {
    let hit = null;
    (function walk(o) { if (hit || !o || typeof o !== "object") return; if (!Array.isArray(o) && Object.entries(o).some(([k, v]) => v === id && /^(unique)?id$/i.test(k))) { hit = o; return; } Object.values(o).forEach(walk); })(json);
    if (!hit) return null;
    const ls = leaves(hit), typed = ls.filter((l) => /^(adapter|adapter_?type|component_?type|channel_?type|communication_?channel_?type)$/i.test(l.path[l.path.length - 1] || ""));
    return [...new Set(typed.map((l) => l.value.trim()).filter(Boolean))];
  }
  function leaves(v, path = [], out = []) {
    if (v && typeof v === "object") Object.entries(v).forEach(([k, x]) => leaves(x, Array.isArray(v) ? path : [...path, k], out));
    else if (v !== null && v !== undefined && v !== "") out.push({ path, value: String(v) });
    return out;
  }
  const SYN = [["orders", "order", "purchase", "po"], ["invoic", "invoice", "invoices", "billing"], ["desadv", "delvry", "dispatch", "asn", "delivery"], ["ordrsp", "confirmation"]];
  const FILLER = new Set("a an and advice can check do does find flow flows for from get give how in is me message messages of or please search show the to what where with you".split(" "));
  const near = (a, b, max) => { let p = [...Array(b.length + 1).keys()]; for (let i = 1; i <= a.length; i++) { const c = [i]; for (let j = 1; j <= b.length; j++) c[j] = Math.min(p[j] + 1, c[j - 1] + 1, p[j - 1] + (a[i - 1] !== b[j - 1])); p = c; } return p[b.length] <= max; };
  const words = (s) => String(s).toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  // Every word must be found. Typing mistakes count only if nothing matches exactly.
  function filterFlows(flows, query) {
    const all = words(query), ws = all.filter((w) => !FILLER.has(w)), use = ws.length ? ws : all;
    if (!use.length) return { list: flows, fuzzy: false };
    const hay = flows.map((f) => f.hay.toLowerCase());
    const alt = (w) => { const g = SYN.find((s) => s.includes(w)); return g ? [w, g[0], g[1]] : [w]; };
    const exact = flows.filter((f, i) => use.every((w) => alt(w).some((x) => hay[i].includes(x))));
    if (exact.length) return { list: exact, fuzzy: false };
    const hw = hay.map(words);
    const close = (w, i) => alt(w).some((x) => hay[i].includes(x)) || (w.length > 4 && hw[i].some((h) => h.length > 3 && near(w, h, w.length > 7 ? 2 : 1)));
    return { list: flows.filter((f, i) => use.every((w) => close(w, i))), fuzzy: true };
  }

  function mount(api) {
    const { root, shadow, $, esc: escRaw, getMeta, setMeta, getJson, loadCorpus, keyedValue, refLink, copyText, TENANT } = api;
    const esc = (s) => escRaw(String(s === undefined || s === null ? "" : s));
    let pub = true; // true = agreement details off: published SAP APIs only
    const DATA = () => `${TENANT}|b2b${pub ? "pub" : ""}`, PATHS = `${TENANT}|b2bpaths`, EXTRA = "b2bextra";

    // ---------- what the iFlow index knows ----------
    async function index(status) {
      const c = await loadCorpus(), provided = new Map(), arts = new Map(), callers = new Map(), runtime = new Map(), dyn = new Map(), flowsById = new Map();
      c.docs.forEach((d) => {
        if (d.tenant !== TENANT) return;
        const kind = d.artifactKey.split("|")[1], ref = { name: d.artifactName, pkg: d.pkg, artifact: d.artifact, tenant: d.tenant, kind };
        if (d.type === "name" && kind === "iflow") [d.artifact, d.artifactName, d.artId].filter((x) => x && String(x).length > 3).forEach((x) => arts.set(String(x).toLowerCase(), ref));
        if (d.type === "name" && kind === "iflow") flowsById.set(d.artifact, ref);
        if (d.type === "runtime" && d.meta) runtime.set(d.artifact, d.meta.status);
        if (d.type !== "channel" || !/^processdirect$/i.test(d.adapter || "")) return;
        const address = keyedValue(d.text, "address");
        if (d.direction === "Sender" && address && !/\$\{|\{\{/.test(address)) { const k = norm(address), l = provided.get(k) || []; if (!l.some((r) => r.artifact === ref.artifact)) l.push(ref); provided.set(k, l); }
        if (d.direction === "Receiver" && d.text.includes(WANT.address)) callers.set(d.artifact, ref);
        // setting names that iFlows use as a ProcessDirect address, e.g. ${property.SAP_..._Address}
        if (d.direction === "Receiver") (address.match(/\$\{(?:property|header)\.SAP_[A-Za-z0-9_]+\}/g) || []).forEach((x) => { const k = x.replace(/^\$\{\w+\.|\}$/g, ""); dyn.set(k, (dyn.get(k) || new Set()).add(d.artifact)); });
      });
      // SAP's generic TPM chain. A step counts as known only when exactly one running iFlow fits.
      const crawled = runtime.size > 0; Object.entries(status || {}).forEach(([k, v]) => runtime.set(k, v)); // status read by B2B Flow itself wins
      const all = [...flowsById.values()], on = (x) => runtime.get(x.artifact) === "STARTED";
      const step = (list, note) => { const known = crawled || list.every((x) => runtime.has(x.artifact)), run = known ? list.filter(on) : list, use = run.length ? run : list;
        return { known, ...(!list.length ? { st: "unknown", refs: [], sub: "Not in the index" } : !run.length ? { st: "warn", refs: use, sub: "Found, but not started" } : use.length === 1 ? { st: "ok", refs: use, name: use[0].name, sub: note } : { st: "unknown", refs: use, sub: known ? `One of ${use.length} running iFlows` : `One of ${use.length} iFlows` }) }; };
      const named = (re) => all.filter((x) => re.test(x.name || "")), calling = [...callers.values()], s1all = named(/\bstep\W*1\b.*sender.*communication flow/i).filter((x) => !/internal|mdn/i.test(x.name));
      const steps = {
        s1: step(s1all, "Receives the message"),
        s1b: step(named(/\bstep\W*1b\b/i), "Reads the message type, writes to queue"),
        s2: step(named(/\bstep\W*2\b.*interchange processing/i), "Splits, maps and builds the message"),
        s3: step(calling.length ? calling : named(/\bstep\W*3\b.*receiver communication/i), "Sends to the receiver") };
      return { all, s1all, crawled, steps, stepOf: step, provided, arts, runtime, dyn, ready: arts.size > 0 };
    }

    // ---------- reading ----------
    let halt = false;
    async function read(url) {
      if (halt) throw new Error("stopped");
      try { return await getJson(url); } catch (e) { if (e.session || /HTTP (429|503)/.test(e.message)) { halt = true; e.fatal = true; } throw e; }
    }
    // SAP's Monitor list refuses "JSON only" on some tenants (HTTP 406), so any format is accepted and both are understood.
    async function readAny(url) {
      if (halt) throw new Error("stopped");
      const ac = new AbortController(), t = setTimeout(() => ac.abort(), 60000);
      try {
        const x = await fetch(url, { credentials: "include", signal: ac.signal });
        if (x.status === 429 || x.status === 503) { halt = true; throw Object.assign(new Error(`HTTP ${x.status}`), { fatal: true }); }
        if (!x.ok) throw new Error(`HTTP ${x.status}`);
        const text = await x.text();
        if (/^\s*[{[]/.test(text)) return JSON.parse(text);
        const doc = new DOMParser().parseFromString(text, "application/xml"), rows = [...doc.getElementsByTagName("artifactInformations")];
        if (!rows.length) throw new Error("no usable answer");
        return { artifactInformations: rows.map((e) => { const o = {}; [...e.children].forEach((c) => { if (!c.children.length) o[c.tagName] = c.textContent.trim(); }); return o; }) };
      } finally { clearTimeout(t); }
    }
    async function each(items, fn) { let i = 0; await Promise.all([0, 1, 2].map(async () => { while (i < items.length && !halt) await fn(items[i++]); })); }
    const rowsOf = (j) => { const d = (j && j.d) || j; return Array.isArray(d) ? d : (d && (d.results || d.value)) || []; };
    const lit = (v) => encodeURIComponent(`'${String(v).replace(/'/g, "''")}'`);
    async function setting(id) {
      const rows = [];
      for (let skip = 0; skip < 50 * PAGE; skip += PAGE) {
        const part = rowsOf(await read(`${PD}StringParameters?$filter=${encodeURIComponent("Id eq ")}${lit(id)}&$select=Pid,Id,Value&$top=${PAGE}&$skip=${skip}&$format=json`));
        rows.push(...part.filter((r) => r.Id === id));
        if (part.length < PAGE) return rows;
      }
      throw new Error("too many rows");
    }
    // TPM addresses are not published by SAP, so they are taken from what the open page itself requested.
    async function tpmPaths() {
      const seen = [];
      (function walk(w) { try { void w.document; w.performance.getEntriesByType("resource").forEach((e) => { if (String(e.name).startsWith(O + "/itspaces/tpm/")) seen.push(String(e.name).slice(O.length)); }); for (let i = 0; i < w.frames.length; i++) walk(w.frames[i]); } catch (e) {} })(window);
      const old = (await getMeta(PATHS)) || {};
      const list = seen.find((u) => /\/tradingpartneragreements\?/.test(u)) || old.list || "";
      const m = seen.map((u) => /^(.*\/tradingpartneragreements\/)[^/?]+(\/[^/?]+\/)$/.exec(u)).find((x) => x && !/\/versions\/$/.test(x[2]));
      const tx = m ? { pre: m[1], post: m[2] } : old.tx || null;
      const isCh = (u) => /\/(systems?|communications?|[a-z.]*channels?[a-z.]*)(\/|$)/i.test(u.split("?")[0]) && !/lock/i.test(u);
      const ch = [...new Set([...seen.filter(isCh), ...(old.ch || [])])].slice(0, 60);
      if (list || tx || ch.length) await setMeta(PATHS, { list, tx, ch });
      return { list, tx, ch };
    }
    const steps = (activity) => { const p = props(activity && activity.ChoreographyProperties), s = (k) => props(p[k]); return {
      option: s("MAPPING").MappingOption || "", mag: s("MAPPING").Label_MAGName || "", mapLeaves: leaves(s("MAPPING")), all: leaves(activity),
      message: s("RECEIVER_INTERCHANGE").MessageType || s("SENDER_INTERCHANGE").MessageType || "",
      inChannel: s("SENDER_ADAPTER").Label_CommunicationChannelTemplateName || s("SENDER_ADAPTER").CommunicationChannelTemplateAlias || "",
      outChannel: s("RECEIVER_ADAPTER").Label_CommunicationChannelTemplateName || s("RECEIVER_ADAPTER").CommunicationChannelTemplateAlias || "",
      inId: s("SENDER_ADAPTER").CommunicationChannelTemplateId || "", inSystem: s("SENDER_SYSTEM").SystemInstanceId || "", sndSystem: s("SENDER_SYSTEM").Label_SystemInstanceName || s("SENDER_SYSTEM").SystemInstanceAlias || "", recSystem: s("RECEIVER_SYSTEM").Label_SystemInstanceName || s("RECEIVER_SYSTEM").SystemInstanceAlias || "" }; };

    async function refresh(say) {
      halt = false;
      const ix = await index(), warn = [], by = {};
      const find = (ls) => { const hit = new Map(); ls.forEach(({ path, value }) => { const v = value.trim(), r = ix.arts.get(v.toLowerCase()) || (v.startsWith("/") && (ix.provided.get(norm(v)) || [])[0]); if (r) hit.set(r.artifact, { ref: r, key: path.filter((k) => KEY.test(k)).pop() || "" }); }); return [...hit.values()]; };
      const ids = Object.entries(WANT); let n = 0;
      await each(ids, async ([k, id]) => {
        try { (await setting(id)).forEach((r) => { (by[r.Pid] = by[r.Pid] || {})[k] = String(r.Value || ""); }); }
        catch (e) { if (e.fatal || k === "agreement") { halt = true; throw e; } warn.push(`${id} could not be read (${e.message.slice(0, 40)})`); }
        say(`Reading Partner Directory ${++n} of ${ids.length}`);
      });
      const flows = Object.entries(by).filter(([, f]) => f.agreement).map(([pid, f]) => ({ pid, ...f, custom: [] }));
      // other address settings that SAP's iFlows call (custom mapping, pre and post steps), found in the index
      const extra = [...ix.dyn.keys()].filter((k) => k !== WANT.address && !/pass|secret|token|credential|key/i.test(k)).slice(0, 25), called = {};
      await each(extra, async (id) => { try { (await setting(id)).forEach((x) => { const hit = (ix.provided.get(norm(x.Value)) || [])[0]; if (hit) (called[x.Pid] = called[x.Pid] || []).push({ ref: hit, key: id }); }); } catch (e) { if (e.fatal) throw e; warn.push(`${id} could not be read`); } });
      n = 0;
      await each(flows, async (f) => {
        try {
          const j = await read(`${PD}BinaryParameters(Pid=${lit(f.pid)},Id=${lit("SAP_TPM_CustomActivityParams")})?$format=json`);
          const raw = atob(String(((j && j.d) || j).Value || "").replace(/\s/g, "")), ls = leaves(JSON.parse(new TextDecoder().decode(Uint8Array.from(raw, (c) => c.charCodeAt(0)))));
          f.custom = called[f.pid] || []; f.mentions = find(ls);
        } catch (e) { if (e.fatal) throw e; f.custom = called[f.pid] || []; }
        say(`Reading custom steps ${++n} of ${flows.length}`);
      });

      // Deployment status, only if the crawl has none. Same list as SAP's Monitor page. Anything unclear stays unknown, never "not started".
      const run = {}, route = new Set([...Object.values(ix.steps).flatMap((x) => x.refs), ...flows.flatMap((f) => (f.address && ix.provided.get(norm(f.address))) || [])].map((x) => x.artifact));
      if (!ix.crawled && route.size) {
        say("Checking deployment");
        const names = new Map(); ix.all.forEach((x) => names.set(x.name, (names.get(x.name) || 0) + 1));
        const byId = new Map(ix.all.map((x) => [x.artifact, x])), why = [];
        for (const [src, url] of [["published list", `${PD}IntegrationRuntimeArtifacts?$format=json`], ["Monitor list", `${O}/Operations/com.sap.it.op.tmn.commands.dashboard.webui.IntegrationComponentsListCommand?artifactKinds=INTEGRATION_FLOW`]].slice(0, pub ? 1 : 2)) {
          try {
            const j = await (src === "Monitor list" ? readAny : read)(url), rows = (j && (j.artifactInformations || j.integrationComponents)) || rowsOf(j), more = !!(j && j.d && j.d.__next), seen = new Map(), byName = new Map();
            rows.forEach((x) => { const v = String(x.semanticState || x.deployState || x.Status || x.status || "").toUpperCase(); [x.symbolicName, x.id, x.Id].filter(Boolean).forEach((k) => seen.set(String(k), v)); const nm = x.name || x.Name; if (nm) byName.set(nm, byName.has(nm) ? "" : v); });
            // by id, else by name if that name is used once on both sides
            const get = (id) => { const a = byId.get(id); return seen.get(id) || (a && names.get(a.name) === 1 && byName.get(a.name)) || ""; };
            const states = {}; [...route].forEach((id) => { const v = get(id); if (v) states[v] = (states[v] || 0) + 1; });
            // trusted only if it knows some of these iFlows as started; absent means not deployed only if the list is complete
            if (states.STARTED) { route.forEach((id) => { const v = get(id) || (more ? "" : "NOT_DEPLOYED"); if (v) run[id] = v; }); why.length = 0; break; }
            why.push(`${src}: no match`);
          } catch (e) { // a web page instead of data is not proof of an expired session here: the next read stops everything if it really is
            if (e.session) halt = false; else if (e.fatal) throw e;
            why.push(`${src}: ${(!e.session && /HTTP \d+/.exec(e.message)) || "no usable answer"}`); }
        }
        if (why.length) warn.push("Deployment status could not be read");
      }

      // agreements (optional)
      const paths = pub ? { list: "", tx: null, ch: [] } : await tpmPaths(); let agreements = null; const drafts = [];
      if (paths.list) try { agreements = rowsOf(await read(O + paths.list)); } catch (e) { if (e.fatal) throw e; warn.push("The agreement list could not be read"); }
      if (agreements) {
        n = 0;
        await each(agreements, async (a) => {
          let acts = [];
          if (paths.tx) try { acts = rowsOf(await read(O + paths.tx.pre + encodeURIComponent(a.id) + paths.tx.post)).flatMap((x) => (x.BusinessTransactions || []).flatMap((t) => (t.BusinessTransactionActivities || []).map((b) => ({ name: props(t.TransactionProperties).Name || "", step: steps(b) })))); } catch (e) { if (e.fatal) throw e; warn.push("The steps of one agreement could not be read"); }
          const life = a.AgreementLifeCycleStatus || {}, who = props((a.TradingPartnerDetails || {}).IdForTradingPartner);
          const base = { agreementId: a.id, agreement: a.Name || a.displayName || "", active: !!life.Activated, updateStatus: life.UpdateStatus || "", refresh: !!a.RefreshRequired, tag: (a.versionInfo || {}).versionTag || a.Version || "", partner: who.Label_Name || who.Label_ShortName || "" };
          base.ids = leaves(a.TradingPartnerDetails || {}).map((l) => l.value);
          const mine = flows.filter((f) => a.id && String(f.parent || "").includes(a.id)), used = new Set();
          mine.forEach((f) => {
            const c = acts.filter((x) => x.name && x.name === f.transaction), act = acts.length === 1 && mine.length === 1 ? acts[0] : c.length === 1 ? c[0] : null;
            if (act) { used.add(act); f.step = act.step; if (!f.custom.length) f.mentions = [...(f.mentions || []), ...find(act.step.mapLeaves)]; }
            Object.assign(f, base, { agreement: f.agreement || base.agreement });
          });
          if (acts.length ? used.size < acts.length && !(mine.length && !used.size) : !mine.length) (acts.length ? acts.filter((x) => !used.has(x)) : [null]).forEach((x) => drafts.push({ pid: "", ...base, transaction: x ? x.name : "", message: x ? x.step.message : "", step: x ? x.step : null, custom: [], mentions: x ? find(x.step.mapLeaves) : [] }));
          say(`Reading agreements ${++n} of ${agreements.length}`);
        });
      }
      // Channel type of each flow's sender: only from channel pages that the user opened, matched by exact id. Only the type is kept.
      const want = [...flows, ...drafts].filter((f) => f.step && f.step.inId), types = new Map();       const T = "/itspaces/tpm/", pages = new Map((paths.ch || []).map((u) => [u.split("?")[0].replace(/\/$/, ""), u]));
      if (want.length) {
        say("Reading communication channels");
        const get = async (u) => { try { return rowsOf(await read(O + u)); } catch (e) { if (e.fatal) throw e; return []; } };
        const inboundOf = (f) => !/^out/i.test(f.direction || ""), partners = want.some(inboundOf) ? await get(`${T}tradingpartners`) : [], owners = new Map();
        want.forEach((f) => {
          let base = `${T}company/myCompany`;
          if (inboundOf(f)) { const byId = partners.filter((p) => p.id && (f.ids || []).includes(p.id)), byName = partners.filter((p) => (p.Name || p.displayName) && [f.partner, f.sndName].includes(p.Name || p.displayName)), p = byId.length === 1 ? byId[0] : byName.length === 1 ? byName[0] : null; if (!p) return; base = `${T}tradingpartners/${encodeURIComponent(p.id)}`; }
          owners.set(base, (owners.get(base) || new Set()).add(f.step.inSystem));
        });
        await each([...owners], async ([base, ids]) => {
          const list = await get(`${base}/systems/`), exact = list.filter((x) => ids.has(x.id) || ids.has(x.uniqueId));
          (exact.length ? exact : list).slice(0, 10).forEach((x) => { if (!x.id) return; const u = `${base}/systems/${encodeURIComponent(x.id)}/channels`; if (!pages.has(u)) pages.set(u, u); });
        });
      }
      if (want.length) await each([...pages].filter(([k]) => /\/channels$/i.test(k)).map(([, u]) => u), async (u) => {
        let j = null; try { j = await read(O + u); } catch (e) { if (e.fatal) throw e; return; }
        const found = [...new Set(want.map((f) => f.step.inId))].map((id) => [id, channelIn(j, id)]).filter(([, x]) => x);
        found.forEach(([id, x]) => { const t = types.get(id) || new Set(); x.forEach((v) => t.add(v)); types.set(id, t); });
      });
      want.forEach((f) => { const t = [...(types.get(f.step.inId) || [])]; f.step.inType = t.length === 1 ? t[0] : ""; });
      // Still no mapping: look through every address-like setting of that entry and its parent. Names first, values only for those.
      flows.forEach((f) => {
        let j = null; try { j = JSON.parse(f.mapping); } catch (e) {}
        if (!j || typeof j !== "object") return;
        const ls = leaves(j), at = (re) => (ls.find((l) => re.test(l.path[l.path.length - 1] || "")) || {}).value || "";
        f.mapType = at(/^ProcessingType$/i) || "unknown type"; f.mapAddress = at(/address$/i); f.mapping = "";
        const hit = f.mapAddress && (ix.provided.get(norm(f.mapAddress)) || [])[0];
        if (hit && /custom/i.test(f.mapType)) { f.custom = [{ ref: hit, key: "mapping setting" }]; f.mentions = (f.mentions || []).filter((m) => m.ref.artifact !== hit.artifact); }
      });
      const holds = (l, a) => norm(l.value) === norm(a), pathOf = (l) => l.path.map((k) => (KEY.test(k) ? k : "<name>")).join("."), known = flows.filter((f) => f.mapAddress && f.step && f.step.option), where = {};
      known.forEach((f) => new Set(f.step.all.filter((l) => holds(l, f.mapAddress)).map(pathOf)).forEach((p) => { where[p] = (where[p] || 0) + 1; }));
      const places = Object.keys(where).filter((p) => where[p] === known.length); // a place counts only if every known flow uses it
      if (places.length && known.length > 1) flows.forEach((f) => { if (!f.mapAddress && !f.mapping && f.step && known.some((k) => k.step.option === f.step.option) && !f.step.all.some((l) => places.includes(pathOf(l)))) f.noAddress = known.length; });
      const list = [...flows, ...drafts];
      list.forEach((f) => {
        delete f.ids; if (f.step) { delete f.step.mapLeaves; delete f.step.all; }
      });
      await setMeta(DATA(), { v: 8, at: new Date().toISOString(), flows: list, run, tpm: !!agreements, txs: !!paths.tx, warn: [...new Set(warn)] });
    }

    // ---------- link to the agreement: the page address is learned when an agreement is open, never guessed ----------
    const LINK = `${TENANT}|b2blink`; let link = {}, agIds = [], lastHref = "";
    const idLike = /[0-9a-f]{16,}|[0-9a-f]{8}-[0-9a-f]{4}-/i;
    function learnLink() {
      if (location.href === lastHref || !agIds.length) return; lastHref = location.href;
      const path = location.href.slice(O.length), id = agIds.find((x) => path.includes(x));
      const next = { ...link }; if (id) { const t = path.split(id).join("{id}"); if (!idLike.test(t)) next.agr = t; } else if (/tradingpartner|\/tpm|\/b2b/i.test(path) && !idLike.test(path)) next.tpm = path;
      if (next.agr !== link.agr || next.tpm !== link.tpm) { link = next; setMeta(LINK, link).catch(() => {}); if (cur && picked === "agr") pick("agr"); }
    }
    setInterval(learnLink, 1500);
    const agrLink = (f) => { const u = f.agreementId && link.agr ? link.agr.split("{id}").join(encodeURIComponent(f.agreementId)) : ""; return u ? `<div><a href="${esc(O + u)}" target="_blank" rel="noopener">Open agreement</a></div>` : (link.tpm ? `<div><a href="${esc(O + link.tpm)}" target="_blank" rel="noopener">Open Trading Partner Management</a></div>` : "") + (pub ? "" : "<div>To get a direct link here, open any agreement once in Trading Partner Management.</div>"); };

    // ---------- latest messages (published message log API). Read on demand, shown only, never stored. ----------
    const msgs = new WeakMap();
    let withApp = true; // the application message id (often the order number) links a message with its resends
    const when = (v) => { const m = /Date\((\d+)/.exec(String(v || "")); return m ? new Date(+m[1]) : v ? new Date(/Z$|[+-]\d\d:\d\d$/.test(v) ? v : v + "Z") : null; };
    const nice = (d) => { if (!d || isNaN(d)) return "time unknown"; const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime(), n = Math.round((day(new Date()) - day(d)) / 864e5), t = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); return `${n === 0 ? "Today" : n === 1 ? "Yesterday" : d.toLocaleDateString()} ${t}`; };
    const stOf = (s) => (/^COMPLETED$/i.test(s) ? "ok" : /^(FAILED|ABORTED|ESCALATED)$/i.test(s) ? "missing" : /^RETRY$/i.test(s) ? "warn" : "unknown");
    const wordOf = (s) => { s = String(s || "unknown").toLowerCase(); return s[0].toUpperCase() + s.slice(1); };
    const mpl = async (filter, order, top) => {
      const get = async () => rowsOf(await readAny(`${PD}MessageProcessingLogs?$filter=${encodeURIComponent(filter)}&$orderby=${encodeURIComponent(order)}&$top=${top}&$select=MessageGuid,CorrelationId,IntegrationFlowName,Status,LogStart,LogEnd${withApp ? ",ApplicationMessageId" : ""}&$format=json`));
      try { return await get(); } catch (e) { if (!withApp || !/HTTP 400/.test(e.message)) throw e; withApp = false; return get(); }
    };
    const q = (v) => `'${String(v).replace(/'/g, "''")}'`;
    const ENTRY = `${TENANT}|b2bentry`; let entries = {}, byArt = new Map();
    const BOX = { ent: "Entry iFlow", s1: "Step 1", s1b: "Step 1b", s2: "Step 2", map: "Custom iFlow", s3: "Step 3", rec: "Receiver iFlow" };
    const startOf = (x) => +(when(x.LogStart) || when(x.LogEnd) || 0), isRef = (x, a) => a.artifact === x.IntegrationFlowName || a.name === x.IntegrationFlowName;
    const entryRef = (m) => { const id = m.f.pid && entries[m.f.pid]; return id ? byArt.get(id) || { artifact: id, name: id } : null; };
    const nameOf = (x) => { const a = byArt.get(x.IntegrationFlowName); return a ? a.name : x.IntegrationFlowName; };
    const refsOf = (m) => ({ ent: [entryRef(m)].filter(Boolean), s1: m.steps.s1.refs, s1b: m.steps.s1b.refs, s2: m.steps.s2.refs, map: m.f.custom.map((c) => c.ref), s3: m.steps.s3.refs, rec: m.recv });
    // One message = all runs with the same correlation id. Per box the latest run counts, so a retry that worked is not shown as failed.
    function describe(m, runs) {
      const refs = refsOf(m), last = {}, used = new Set(), sorted = [...runs].sort((a, b) => startOf(a) - startOf(b));
      Object.entries(refs).forEach(([k, l]) => sorted.forEach((x) => { if (l.some((a) => isRef(x, a))) { last[k] = x; used.add(x); } }));
      const other = new Map(); sorted.filter((x) => !used.has(x)).forEach((x) => other.set(x.IntegrationFlowName, x));
      const all = [...Object.entries(last).map(([k, x]) => ({ where: BOX[k], x })), ...[...other.values()].map((x) => ({ where: nameOf(x), x }))];
      const worst = ["missing", "warn", "unknown"].map((st) => all.find((a) => stOf(a.x.Status) === st)).find(Boolean) || null;
      return { runs, app: String((sorted.find((x) => x.ApplicationMessageId) || {}).ApplicationMessageId || ""), start: sorted.length ? new Date(startOf(sorted[0])) : null, boxes: Object.fromEntries(Object.entries(last).map(([k, x]) => [k, stOf(x.Status)])), missed: Object.keys(refs).filter((k) => refs[k].length && !last[k]), others: [...other.values()].map(nameOf), st: worst ? stOf(worst.x.Status) : "ok", word: wordOf(worst ? worst.x.Status : "COMPLETED"), where: worst ? worst.where : "", link: (worst ? worst.x : last.map || sorted[0] || {}).MessageGuid };
    }
    async function loadMessages(m, force) {
      const own = m.f.custom.length === 1 ? m.f.custom[0].ref : null, shared = own ? models.filter((x) => x !== m && x.f.custom.some((c) => c.ref.artifact === own.artifact)).length : 0;
      let s = msgs.get(m); if (s && !force && Date.now() - s.at < 60000) return drawMessages(m);
      s = { at: Date.now(), list: null, note: "", id: "" }; msgs.set(m, s);
      if (!m.live) s.note = "Not live, so there are no messages to show.";
      else if (!own) s.note = "No custom iFlow, so messages cannot be matched to this partner.";
      if (s.note) { s.list = []; return drawMessages(m); }
      drawMessages(m); if (!busy) halt = false;
      try {
        const since = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 19);
        const runsOf = async (a) => { for (const name of [...new Set([a.artifact, a.name])]) { const l = await mpl(`IntegrationFlowName eq ${q(name)} and LogEnd ge datetime'${since}'`, "LogEnd desc", 5); if (l.length) return l; } return []; };
        const chains = new Map(), chain = async (x) => { const id = x.CorrelationId || x.MessageGuid; if (!chains.has(id)) chains.set(id, x.CorrelationId ? await mpl(`CorrelationId eq ${q(id)}`, "LogStart asc", 50) : [x]); return chains.get(id); };
        let first = await runsOf(own), stops = 0, mixed = false;
        // The iFlow that ran before Step 1 in the newest complete message is this partner's entry iFlow. It also knows messages that never reached the custom iFlow.
        if (first.length) {
          const runs = (await chain(first[0])).slice().sort((a, b) => startOf(a) - startOf(b)), one = runs.find((x) => m.steps.s1.refs.some((a) => isRef(x, a))), known = Object.entries(refsOf(m)).filter(([k]) => k !== "ent").flatMap(([, l]) => l);
          const ent = one && runs.find((x) => startOf(x) < startOf(one) && !known.some((a) => isRef(x, a)));
          if (ent && entries[m.f.pid] !== ent.IntegrationFlowName) { entries = { ...entries, [m.f.pid]: ent.IntegrationFlowName }; setMeta(ENTRY, { map: entries }).catch(() => {}); }
        }
        const ent = entryRef(m); if (ent) first = [...first, ...(await runsOf(ent))];
        const seen = new Set(), todo = first.sort((a, b) => startOf(b) - startOf(a)).filter((x) => { const id = x.CorrelationId || x.MessageGuid; return !seen.has(id) && seen.add(id); }).slice(0, 8);
        await each(todo, chain); if (halt) throw new Error("HTTP 429");
        const foreign = models.flatMap((x) => x.f.custom.map((c) => c.ref)).filter((a) => a.artifact !== own.artifact);
        let list = todo.map((x) => ({ id: x.CorrelationId || x.MessageGuid, ...describe(m, chains.get(x.CorrelationId || x.MessageGuid) || [x]) }));
        // An entry iFlow used by several partners: keep only what surely belongs to this one.
        list = list.filter((x) => { const f = !x.boxes.map && x.runs.some((y) => foreign.some((a) => isRef(y, a))); mixed = mixed || f; return !f; });
        if (mixed) { const n = list.length; list = list.filter((x) => x.boxes.map); stops = n - list.length; }
        const groups = new Map(); list.sort((a, b) => b.start - a.start).forEach((x) => { const k = x.app ? "a:" + x.app : "c:" + x.id; groups.set(k, [...(groups.get(k) || []), x]); });
        s.groups = [...groups.values()].slice(0, 5); s.list = s.groups.flat(); s.id = s.list.length ? s.list[0].id : "";
        const notes = [];
        if (!s.list.length) notes.push("No messages in the last 30 days."); if (shared) notes.push("Shared custom iFlow: may include other flows.");
        if (stops) notes.push(`${stops} left out: partner not certain.`); else if (!ent) notes.push("Early failures are not listed.");
        s.note = notes.join(" ");
      } catch (e) { s.list = []; const code = (/HTTP \d+/.exec(e.message) || ["no usable answer"])[0]; s.note = /429|503/.test(code) ? "SAP asked to slow down. Try again in a few minutes." : /403/.test(code) ? "Your user is not allowed to read message logs." : `Messages could not be read (${code}).`; }
      let learned = false;
      ["s1", "s1b", "s2", "s3"].forEach((k) => { const x = m.steps[k]; if (x.st !== "unknown" || !x.refs.length) return; const ran = x.refs.filter((a) => (s.list || []).some((y) => y.st === "ok" && y.boxes.map && y.runs.some((z) => isRef(z, a)))); if (ran.length !== 1) return; m.steps[k] = { ...x, st: "ok", refs: ran, hint: "", known: true, learned: true, sub: k === "s1" ? `Receives by ${typeOfFlow(ran[0].name) || "another type"}` : x.sub }; learned = true; });
      if (learned && cur === m) return show(m, picked);
      drawMessages(m); if (cur === m) drawGraph();
    }
    // Steps a failed message never reached.
    const dimOf = (t) => (!t || t.st !== "missing" ? [] : [...t.missed, ...(t.boxes.s3 || t.boxes.rec ? [] : ["rec"]), ...(t.boxes.rec === "ok" || (t.boxes.s3 === "ok" && !t.missed.includes("rec") && !t.boxes.rec) ? [] : ["dst"])]);
    const chosen = (m) => { const s = msgs.get(m); return s && (s.list || []).find((x) => x.id === s.id); };
    function drawMessages(m) {
      const d = shadow.querySelector(".bf-m"), s = msgs.get(m); if (!d || cur !== m || !s) return;
      const t = chosen(m), row = (x) => `<button class="bf-r${x.id === s.id ? " on" : ""}" data-g="${esc(x.id)}" aria-pressed="${x.id === s.id}" title="Correlation ID ${esc(x.id)}"><span style="color:${pal()[x.st]}">${MARK[x.st]}</span> ${esc(nice(x.start))} <span class="bf-s">${esc(x.word)}</span><span class="bf-id">${esc(x.id)}</span></button>`;
      d.innerHTML = `<div class="bf-mh"><b>Latest messages</b><button class="btn sm" data-a="msgs">Reload</button></div>` + (s.list === null ? "<div>Reading...</div>" : "") +
        (s.groups || []).map((g) => `<div class="bf-a">${g[0].app ? `<b>${esc(g[0].app)}</b>` : ""}${g.map(row).join("")}</div>`).join("") + (s.note ? `<div class="bf-s">${esc(s.note)}</div>` : "") +
        (t && t.link ? `<div class="bf-v"><a href="${esc(`${O}/shell/monitoring/Messages/${encodeURIComponent(JSON.stringify({ identifier: t.link }))}`)}" target="_blank" rel="noopener">Open in Monitor</a></div>` : "");
    }

    // ---------- joining: one display model per flow, against the current index ----------
    function model(f, ix, tpm) {
      const s = f.step || {}, inbound = !/^out/i.test(f.direction || ""), recv = f.address ? ix.provided.get(norm(f.address)) || [] : [];
      const partner = f.partner || (f.direction ? (inbound ? f.sndName : f.recName) : "") || "(partner not read)";
      const m = { f, recv, partner, message: f.message || s.message || "", inbound, live: !!f.pid && (!tpm || f.active !== false) };
      const dynamic = /\$\{/.test(f.address || ""), state = (r) => ix.runtime.get(r.artifact);
      const stopped = recv.length && recv.every((r) => (ix.crawled || ix.runtime.has(r.artifact)) && state(r) !== "STARTED");
      m.map = f.custom.length ? { st: "ok", name: "Custom iFlow", sub: f.custom.map((c) => c.ref.name).join(", ") }
        : /custom/i.test(f.mapType || "") ? { st: f.mapAddress ? "missing" : "unknown", name: "Custom iFlow", sub: f.mapAddress ? `No iFlow found at ${f.mapAddress}` : "Address not found" }
        : f.mapType ? { st: s.mag ? "ok" : "unknown", name: "Mapping (MAG)", sub: s.mag || f.mapType }
        : f.mapping ? { st: "ok", name: "Mapping", sub: s.mag || f.mapping } : s.mag ? { st: f.pid ? "unknown" : "ok", name: "Mapping (MAG)", sub: s.mag }
        : (f.mentions || []).length ? { st: "unknown", name: "Mapping", sub: `Maybe ${f.mentions[0].ref.name}` }
        : f.noAddress ? { st: "missing", name: "Custom iFlow", sub: "No address filled in" }
        : { st: "unknown", name: "Mapping", sub: s.option ? `${s.option}: not identified` : "Not identified" };
      m.rec = recv.length ? { st: stopped ? "warn" : "ok", name: recv.length > 1 ? `${recv.length} iFlows listen here` : recv[0].name, sub: stopped ? "Found, but not started" : f.address }
        : f.address ? { st: dynamic ? "unknown" : "missing", name: "Receiver iFlow", sub: dynamic ? "Address set at runtime" : "No iFlow in the index" }
        : f.adapter && !/processdirect/i.test(f.adapter) ? { st: "ok", name: `${f.adapter} delivery`, sub: "Sent without a receiver iFlow" }
        : { st: f.pid ? "unknown" : "missing", name: "Receiver", sub: f.pid ? "Not identified" : "Not activated yet" };
      m.agr = !tpm || f.active === undefined ? { st: f.pid ? "ok" : "unknown", sub: pub ? "In the Partner Directory" : "Status not loaded" } : f.active ? { st: f.refresh ? "warn" : "ok", sub: f.refresh ? "Active, refresh needed" : "Active" } : { st: "warn", sub: "Not active" };
      m.pd = f.pid ? { st: "ok", sub: "Entry found" } : { st: "missing", sub: "No entry" };
      const t1 = typeOf(s.inType), hint = s.inType ? "" : typeHint(s.inChannel), fit = (t) => ix.s1all.filter((x) => typeOfFlow(x.name) === t);
      let s1 = ix.steps.s1;
      if (s.inType) { const l = fit(t1); s1 = t1 && l.length ? { ...ix.stepOf(l, `Receives by ${t1}`), type: t1 } : { ...s1, st: "unknown", refs: [], type: t1 || s.inType, sub: `${t1 || s.inType}: no standard Step 1 found` }; }
      else if (hint && fit(hint).length) s1 = { ...s1, st: "unknown", refs: fit(hint), hint, sub: `Probably ${hint}` };
      m.steps = { ...ix.steps, s1 };
      const all = [...[m.agr, m.map, m.pd, m.rec].map((x) => x.st), ...Object.values(m.steps).filter((x) => x.st === "warn").map((x) => x.st)];
      m.state = !m.live ? ["missing", f.pid ? "Not active" : "Not live"] : all.includes("missing") || all.includes("warn") ? ["warn", "Live, check"] : all.includes("unknown") ? ["unknown", "Live, partly traced"] : ["ok", "Live"];
      m.hay = f.hay = [partner, f.agreement, f.transaction, m.message, f.standard, f.direction, f.adapter, f.address, f.sndName, f.recName, f.sndId, f.recId, s.sndSystem, s.recSystem, s.inChannel, s.outChannel, s.mag, m.live ? "live active" : "draft inactive", ...recv.map((r) => r.name), ...f.custom.map((c) => c.ref.name), ...(f.mentions || []).map((c) => c.ref.name)].filter(Boolean).join(" ");
      return m;
    }

    // ---------- drawing ----------
    const dark = () => { const m = /#([0-9a-f]{6}|[0-9a-f]{3})/i.exec(getComputedStyle(root).getPropertyValue("--t-bg")); if (!m) return false; const h = m[1].length === 3 ? m[1].replace(/./g, "$&$&") : m[1]; return parseInt(h.slice(0, 2), 16) + parseInt(h.slice(2, 4), 16) + parseInt(h.slice(4), 16) < 380; };
    const pal = () => (dark() ? { ok: "#5fd35f", warn: "#ffc04d", missing: "#ff7a7a", unknown: "#9ab0c4", info: "#9ab0c4" } : { ok: "#2e7d32", warn: "#a86100", missing: "#c62828", unknown: "#5b6b7e", info: "#5b6b7e" });
    const MARK = { ok: "\u2713", warn: "!", missing: "\u2715", unknown: "?" }, WORD = { ok: "found", warn: "needs a look", missing: "missing", unknown: "not confirmed", info: "" };
    const cut = (x, n) => { x = String(x || ""); return x.length > n ? x.slice(0, n - 1) + "\u2026" : x; };
    let W = 232, X = [4, 304]; const H = 46, ROW = 64, TOP = 30;
    const size = () => { const cw = $("out").clientWidth || 860, wide = cw >= 820, col = wide ? cw - 350 : cw - 30; W = Math.round(Math.min(340, Math.max(232, (col / 1.12 - 82) / 2))); X = [4, W + 72]; return wide; };
    let view = null, models = [], cur = null, picked = "";

    function nodesOf(m) {
      const f = m.f, s = f.step || {}, others = m.recv.length ? models.filter((x) => x !== m && x.recv.some((r) => m.recv.some((q) => q.artifact === r.artifact))) : [];
      const links = (rs) => rs.map(refLink).join(", "), line = (k, v) => (v ? `<div>${k}: ${esc(v)}</div>` : ""), ent = entryRef(m), z = ent ? 1 : 0;
      return [
        ...(ent ? [{ k: "ent", col: 1, row: 1, st: "ok", name: "Entry iFlow", sub: ent.name, d: `<div>iFlow: ${ent.kind ? refLink(ent) : esc(ent.name)}</div><div>Learned from real messages: it ran before Step 1.</div>` }] : []),
        { k: "agr", col: 0, row: 0, st: m.agr.st, name: "Agreement", sub: m.agr.sub, d: line("Name", f.agreement) + line("Transaction", f.transaction) + line("Version", f.tag || f.version) + line("SAP update status", f.updateStatus) + agrLink(f) + (m.agr.sub === "Status not loaded" ? "<div>To load the status, open Agreements in Trading Partner Management, then any one agreement and its B2B Scenarios tab. Come back without reloading the page and press Refresh.</div>" : "") },
        { k: "map", col: 0, row: 1, st: m.map.st, name: m.map.name, sub: m.map.sub, d: (f.custom.length ? `<div>iFlow: ${links(f.custom.map((c) => c.ref))}</div>` : "") + ((f.mentions || []).length ? `<div>Also named in this flow's settings, role not confirmed: ${links(f.mentions.map((c) => c.ref))}</div>` : "") + line("Mapping option", s.option) + line("MAG", s.mag) + line("Mapping type", f.mapType) + line("Mapping address", f.mapAddress) + line("Mapping setting", f.mapping) + (m.map.st === "missing" && f.noAddress ? `<div>The agreement uses a custom integration flow, but has no address for it. The ${f.noAddress} other flows with a custom iFlow do have one.</div>` : "") + (m.map.st === "unknown" ? "<div>No iFlow or mapping could be confirmed, so none is shown.</div>" : "") },
        { k: "pd", col: 0, row: 2, st: m.pd.st, name: "Partner Directory", sub: m.pd.sub, d: f.pid ? line("Entry", f.pid) + line("Status", f.status) : "<div>Entries appear once the agreement is activated.</div>" },
        { k: "src", col: 1, row: 0, st: "info", name: s.sndSystem || f.sndSystem || f.sndName || "Sender", sub: f.sndName || (m.inbound ? m.partner : "Your company"), d: line("Sender", f.sndName) + line("Sender ID", f.sndId) + line("System", s.sndSystem || f.sndSystem) },
        { k: "s1", col: 1, row: 1 + z, ...stepNode(m.steps.s1, "Step 1: receive"), sub: m.steps.s1.st === "ok" || m.steps.s1.type || m.steps.s1.hint ? m.steps.s1.sub : s.inChannel || m.steps.s1.sub, d: line("Channel", s.inChannel) + line("Connection type", s.inType && (typeOf(s.inType) || s.inType)) + (m.steps.s1.type && !m.steps.s1.refs.length ? "<div>None of the Step 1 iFlows in the index is for this connection type.</div>" : stepText(m.steps.s1, m.steps.s1.type ? "More than one iFlow fits this connection type." : "")) + (m.steps.s1.hint ? "<div>This is only a hint from the channel name.</div>" : "") + (s.inType || pub || m.steps.s1.learned ? "" : `<div>The connection type could not be read. To help find it, open Trading Partner Management, ${m.inbound ? "Partner Profiles, this partner" : "Company Profile"}, Systems, this system, Communications, and press Refresh.</div>`) },
        { k: "s1b", col: 1, row: 2 + z, ...stepNode(m.steps.s1b, "Step 1b: identify"), d: stepText(m.steps.s1b, "") },
        { k: "s2", col: 1, row: 3 + z, ...stepNode(m.steps.s2, "Step 2: process"), d: stepText(m.steps.s2, "") + (f.custom.length ? `<div>Custom iFlow for this partner: ${links(f.custom.map((c) => c.ref))}</div>` : "") },
        { k: "s3", col: 1, row: 4 + z, ...stepNode(m.steps.s3, "Step 3: send"), d: stepText(m.steps.s3, "") },
        { k: "rec", col: 1, row: 5 + z, st: m.rec.st, name: m.rec.name, sub: m.rec.sub, d: (m.recv.length ? `<div>iFlow: ${links(m.recv)}</div>` : "") + line("Adapter", f.adapter) + line("Address", f.address) + line("Channel", s.outChannel) + (m.recv.length ? `<div>${others.length ? `Also used by ${others.length} other flow${others.length === 1 ? "" : "s"}: ${others.map((x) => `<button class="bf-l" data-f="${models.indexOf(x)}">${esc(x.partner)}</button>`).join(" ")}` : "No other B2B flow uses it."}</div>` : "") },
        { k: "dst", col: 1, row: 6 + z, st: "info", name: s.recSystem || f.recSystem || f.recName || "Receiver", sub: `Receives ${m.message || "message"}`, d: line("Receiver", f.recName) + line("Receiver ID", f.recId) + line("System", s.recSystem || f.recSystem) + line("Message", m.message) },
      ];
    }
        const stepNode = (x, name) => ({ st: x.st, name, sub: x.st === "ok" && x.refs.length === 1 ? x.refs[0].name.replace(/^step\W*\d\w?\s*[-:]\s*/i, "") : x.sub });
    const stepText = (x, why) => (x.refs.length ? `<div>${x.refs.length > 1 ? "Possible iFlows" : "iFlow"}: ${x.refs.map((q) => `${refLink(q)} (${q.pkg === SAPPKG ? "SAP's package" : `package ${escRaw(String(q.pkg || "?"))}`})`).join(", ")}</div>` : "<div>Not in the index. Under Tools, click Crawl this tenant.</div>") + (x.refs.length > 1 && why ? `<div>${why}</div>` : "") + (x.refs.length && !x.known ? "<div>Deployment status could not be read, so check in Monitor that it is started.</div>" : "") + (x.refs.length && x.st !== "warn" ? "<div>Shared with other B2B flows.</div>" : "");
    function graph(ns, live, ran, dim = []) {
      const c = pal(), at = Object.fromEntries(ns.map((n) => [n.k, { ...n, x: X[n.col], y: TOP + n.row * ROW }]));
      const down = (a, b, st) => { const A = at[a], x = A.x + W / 2, y1 = A.y + H, y2 = at[b].y - 2, solid = st === "ok" || st === "info"; return `<g${dim.includes(b) ? ' opacity=".25"' : ""}><path d="M${x} ${y1}V${y2 - 5}" fill="none" stroke="${c[st]}" stroke-width="2.5" ${solid ? (live && A.col ? 'class="go"' : "") : 'stroke-dasharray="3 4"'}/><path d="M${x - 5} ${y2 - 7}L${x} ${y2}L${x + 5} ${y2 - 7}Z" fill="${c[st]}"/></g>`; };
      const xs = X[0] + W, xe = X[1] - 2;
      const side = (a, b, lane) => { const y1 = at[a].y + H / 2, y2 = at[b].y + H / 2, st = m2(at[a].st, at[b].st); return `<path d="M${xs} ${y1}H${lane}V${y2}H${xe - 6}" fill="none" stroke="${c[st]}" stroke-width="1.8" stroke-dasharray="${st === "ok" ? "7 4" : "2 5"}"/><path d="M${xe - 7} ${y2 - 5}L${xe} ${y2}L${xe - 7} ${y2 + 5}Z" fill="${c[st]}"/>`; };
      const across = side("map", "s2", X[1] - 20) + side("pd", "rec", X[1] - 42);
      const boxes = Object.values(at).map((n) => { const tx = n.x + (n.st === "info" ? 14 : 34), dash = n.st === "missing" || n.st === "unknown" ? 'stroke-dasharray="6 4"' : ""; return `<g class="nd${dim.includes(n.k) ? " dim" : ""}${ran && ran[n.k] === "missing" ? " bad" : ""}" data-n="${n.k}" role="button" tabindex="0" aria-label="${esc(`${n.name}, ${n.sub}${WORD[n.st] ? ", " + WORD[n.st] : ""}`)}"><title>${esc(`${n.name}: ${n.sub}`)}</title><rect x="${n.x}" y="${n.y}" width="${W}" height="${H}" rx="6" fill="var(--t-bg)" stroke="${ran && ran[n.k] === "missing" ? c.missing : c[n.st]}" stroke-width="1.5" ${dash}/>${n.st === "info" ? "" : ((st, big) => `<g${big ? ' class="ran"' : ""}>${big ? "<title>Failed here</title>" : ""}<circle cx="${n.x + 17}" cy="${n.y + H / 2}" r="${big ? 12 : 9}" fill="${c[st]}"/><text x="${n.x + 17}" y="${n.y + H / 2 + (big ? 5.5 : 4)}" text-anchor="middle" class="l" style="fill:${dark() ? "#111" : "#fff"}${big ? ";font-size:16px" : ""}">${MARK[st]}</text></g>`)(ran && ran[n.k] === "missing" ? "missing" : n.st, !!ran && ran[n.k] === "missing")}<text x="${tx}" y="${n.y + 19}" style="font-weight:bold">${esc(cut(n.name, Math.floor((W - (n.st === "info" ? 22 : 42)) / 7.8)))}</text><text class="s" x="${tx}" y="${n.y + 35}">${esc(cut(n.sub, Math.floor((W - 42) / 6.5)))}</text>${ran && ran[n.k] && ran[n.k] !== "missing" ? `<g class="ran"><title>${ran[n.k] === "ok" ? "Ran here" : "Still open here"}</title><circle cx="${n.x + W - 3}" cy="${n.y + 3}" r="8" fill="${c[ran[n.k]]}" stroke="var(--t-bg)" stroke-width="2"/><text x="${n.x + W - 3}" y="${n.y + 6.5}" text-anchor="middle" style="font-size:9.5px;font-weight:bold;fill:${dark() ? "#111" : "#fff"}">${MARK[ran[n.k]]}</text></g>` : ""}</g>`; }).join("");
      const band = `<rect x="${X[1] - 7}" y="${at.s1.y - 10}" width="${W + 14}" height="${3 * ROW + H + 18}" rx="9" fill="${c.info}" fill-opacity=".09"/>`;
      return `<svg viewBox="0 0 ${X[1] + W + 12} ${at.dst.y + H + 6}" style="max-width:${Math.round((X[1] + W + 12) * 1.3)}px" role="group" aria-label="Setup on the left, message route on the right"><text x="${X[0]}" y="14" class="l">Setup</text><text x="${X[1]}" y="14" class="l">Message route</text>${band}${down("agr", "map", at.map.st)}${down("map", "pd", at.pd.st)}${at.ent ? down("src", "ent", "ok") + down("ent", "s1", at.s1.st) : down("src", "s1", at.s1.st)}${down("s1", "s1b", m2(at.s1.st, at.s1b.st))}${down("s1b", "s2", m2(at.s1b.st, at.s2.st))}${down("s2", "s3", m2(at.s2.st, at.s3.st))}${down("s3", "rec", m2(at.s3.st, at.rec.st))}${down("rec", "dst", at.rec.st)}${across}${boxes}</svg>`;
    }
    const m2 = (a, b) => ["missing", "unknown", "warn", "ok"].find((s) => a === s || b === s) || "ok";

    // ---------- views ----------
    const ago = (t) => { const m = Math.round((Date.now() - new Date(t)) / 60000); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`; };
    const tag = (st, t) => `<span class="bf-t" style="color:${pal()[st]};border-color:${pal()[st]}">${MARK[st]} ${esc(t)}</span>`;
    const put = (title, body) => { $("facets").innerHTML = ""; $("out").innerHTML = `<div class="summary"><span>${esc(title)}</span></div><div class="bf">${body}</div>`; $("out").scrollTop = 0; };
    let help = false; // the ? next to Agreement details
    const bar = (extra = "") => `<div class="bf-bar">${extra}<button class="btn sm" data-a="refresh">Refresh</button><label class="bf-x"><input type="checkbox" data-x="1"${pub ? "" : " checked"}> Agreement details</label><button class="btn sm bf-i" data-a="help" aria-expanded="${help}" aria-controls="bf-help" aria-label="What is Agreement details?" title="What is this?">?</button></div><div class="bf-w" id="bf-help"${help ? "" : " hidden"}><div><b>Turn it on</b> to find out why a flow is not working. It adds drafts, agreement status, missing addresses and the exact Step 1.</div><div><b>Leave it off</b> if you only want to follow messages.</div><div><b>Why is it off at first?</b> It reads Trading Partner Management pages that are not part of SAP's published API, so SAP can change them. If you are not sure you may use it, ask your SAP administrator.</div></div>`;

    async function open() {
      const t0 = performance.now(), q = $("term").value.trim(); pub = !((await getMeta(EXTRA)) || {}).on;
      const saved = await getMeta(DATA()), data = saved && saved.v === 8 ? saved : null, ix = await index(data && data.run);
      cur = null; picked = ""; link = (await getMeta(LINK)) || {}; entries = ((await getMeta(ENTRY)) || {}).map || {}; byArt = new Map(ix.all.map((x) => [x.artifact, x])); agIds = data ? data.flows.map((f) => f.agreementId).filter(Boolean) : []; lastHref = ""; learnLink();
      if (!data) { view = null; return put("B2B Flow", `<p><b>See each B2B flow from partner to receiver iFlow.</b></p><p>This reads your live flows from the Partner Directory. It only reads, and everything stays in this browser.</p>${ix.ready ? "" : "<p>Tip: crawl this tenant first (Tools), so the iFlows can be matched.</p>"}<button class="btn primary" data-a="refresh">Read B2B flows</button>`); }
      models = data.flows.map((f) => model(f, ix, data.tpm)).sort((a, b) => a.partner.localeCompare(b.partner) || a.message.localeCompare(b.message));
      const { list, fuzzy } = filterFlows(models, q);
      notes = [...(ix.ready ? [] : ["The iFlow index is empty. Crawl this tenant to match iFlows."]), ...(ix.ready && !ix.steps.s2.refs.length ? ["SAP's TPM iFlows are not in the index. Under Tools, click Crawl this tenant."] : []), ...(pub || (data.tpm && data.txs) ? [] : [data.tpm ? "One step left: open any one agreement in Trading Partner Management and its B2B Scenarios tab, then come back without reloading the page and press Refresh." : "Agreement details are not loaded yet. In Trading Partner Management, open Agreements, then any one agreement and its B2B Scenarios tab. Come back without reloading the page and press Refresh."]), ...data.warn];
      const showList = () => {
        cur = null; view = showList;
        const live = list.filter((m) => m.live).length;
        put(!models.length ? "No B2B flows found" : q ? `${list.length} of ${models.length} B2B flows match "${q}"${fuzzy && list.length ? " (closest spelling)" : ""}` : `${models.length} B2B flows, ${live} live`,
          bar(q ? '<button class="btn sm" data-a="all">Show all</button>' : "") + `<div class="bf-s">Read ${ago(data.at)}</div>` + noteBox() +
          (list.length ? `<table><thead><tr><th>Partner</th><th>Agreement</th><th>Message</th><th>Receiver</th><th>Status</th></tr></thead><tbody>${list.map((m) => `<tr><td>${esc(m.partner)}</td><td><button class="bf-l" data-f="${models.indexOf(m)}">${esc(m.f.agreement || "(no name)")}</button></td><td>${esc(m.message || "?")}${m.f.direction ? `<div class="bf-s">${esc(m.f.direction.toLowerCase())}</div>` : ""}</td><td>${esc(m.recv.length ? m.recv.map((r) => r.name).join(", ") : m.rec.name)}</td><td>${tag(...m.state)}</td></tr>`).join("")}</tbody></table>` : `<p>${models.length ? "Try a partner, message type, agreement or iFlow name." : "The Partner Directory has no activated agreements that you can read."}</p>`));
      };
      back = showList;
      if (q && list.length === 1) show(list[0]); else showList();
      $("timing").textContent = `B2B ${Math.round(performance.now() - t0)} ms`;
    }
    // What is still missing or could not be read. Shown on the list and on each flow.
    let back = null, notes = [];
    const noteBox = () => notes.map((x) => `<div class="bf-w">${esc(x)}</div>`).join("");
    function show(m, keep) {
      cur = m; view = () => show(m, picked); drawn = $("out").clientWidth;
      const wide = size(), ns = nodesOf(m), bad = ns.filter((n) => n.st === "missing" || n.st === "warn"), open = ns.filter((n) => n.st === "unknown"), tell = bad.length ? bad : open;
      put(`${m.partner}: ${m.message || "B2B flow"}`, bar('<button class="btn sm" data-a="back">Back to list</button>') + noteBox() + `<div class="bf-h"><b>${esc(m.f.agreement)}</b>${tag(...m.state)}</div>` +
        `<div class="bf-c">${tell.length ? `${bad.length ? "To check" : "Not confirmed"}: ${tell.map((n) => `<button class="bf-l" data-k="${n.k}">${esc(n.name)}</button> (${esc(n.sub)})`).join(", ")}` : m.live ? "Every part of this flow was found." : ""}</div>` +
        `<div class="bf-g${wide ? " wide" : ""}"><div class="bf-gr"></div><div class="bf-side"><div class="bf-d" aria-live="polite"></div><div class="bf-m" aria-live="polite"></div></div></div>`);
      drawGraph(); pick(keep || ""); loadMessages(m).catch(() => {});
    }
    let drawn = 0;
    const drawGraph = () => { const g = shadow.querySelector(".bf-gr"), t = cur && chosen(cur); if (!g || !cur) return; g.innerHTML = graph(nodesOf(cur), cur.live, t && t.boxes, dimOf(t)); g.querySelectorAll(".nd").forEach((x) => x.classList.toggle("sel", x.dataset.n === picked)); };
    let rzT = 0; new ResizeObserver(() => { clearTimeout(rzT); rzT = setTimeout(() => { const w = $("out").clientWidth; if (!w || !cur || busy || !shadow.querySelector(".bf-gr") || Math.abs(w - drawn) < 24) return; const top = $("out").scrollTop; view(); $("out").scrollTop = top; }, 120); }).observe($("out"));
    function pick(k) {
      const n = cur && nodesOf(cur).find((x) => x.k === k), d = shadow.querySelector(".bf-d"); if (!d) return;
      picked = n ? k : "";
      shadow.querySelectorAll(".bf .nd").forEach((g) => g.classList.toggle("sel", g.dataset.n === picked));
      if (n) d.innerHTML = `<b>${esc(n.name)}</b>${WORD[n.st] ? ` (${WORD[n.st]})` : ""}${n.d || "<div>No more details.</div>"}`; else d.innerHTML = '<span class="bf-s">Click a box to see its details.</span>';
    }
    let busy = false;
    async function doRefresh() {
      if (busy) return; busy = true;
      put("Reading B2B flows", '<p class="bf-p" aria-live="polite">Starting...</p>');
      const say = (t) => { const p = shadow.querySelector(".bf-p"); if (p) p.textContent = t; };
      let err = null;
      try { await refresh(say); } catch (e) { err = e; }
      busy = false;
      if (!shadow.querySelector(".bf-p")) return; // the user moved on to another search
      if (!err) return open();
      const m = err.message || "", why = err.session ? "Your session has expired. Reload the page, sign in and try again." : /HTTP (429|503)/.test(m) ? "SAP asked to slow down, so reading stopped. Try again in a few minutes." : /HTTP 403/.test(m) ? "Your user is not allowed to read the Partner Directory." : /HTTP 404/.test(m) ? "This tenant does not offer the Partner Directory at this address." : `Reading failed: ${m}`;
      put("B2B flows not updated", `<p>${esc(why)}</p><p>Any flows read earlier are kept.</p><button class="btn" data-a="refresh">Try again</button> <button class="btn" data-a="open">Show saved flows</button>`);
    }
    const css = document.createElement("style");
    css.textContent = `.bf { padding: 10px 12px 14px; } .bf p { margin: 0 0 10px; }
      .bf-bar, .bf-h { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 8px; } .bf-h b { font-size: 15px; }
      #out table { color: inherit; } #out .btn.bf-i { display: inline-flex; align-items: center; justify-content: center; box-sizing: border-box; min-width: 0; width: 22px; height: 22px; padding: 0; line-height: 1; letter-spacing: 0; border-radius: 50%; } #bf-help div + div { margin-top: 5px; } .bf-x { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; cursor: pointer; } .bf-s { font-size: 11px; opacity: .8; } .bf-w { margin: 6px 0; padding: 6px 10px; background: var(--t-bg); color: var(--t-fg); border-left: 4px solid var(--t-ac); }
      .bf table { width: 100%; border-collapse: collapse; margin-top: 8px; } .bf th, .bf td { padding: 6px; text-align: left; vertical-align: top; border-bottom: 1px solid rgba(128,128,128,.35); overflow-wrap: anywhere; } .bf th { font-size: 12px; } .bf td { font-size: 13px; } .bf td:nth-child(3) { overflow-wrap: normal; }
      .bf-l { padding: 0; border: 0; background: none; color: inherit; font: inherit; text-align: left; text-decoration: underline; cursor: pointer; }
      .bf-t { display: inline-block; padding: 1px 6px; font-size: 11px; font-weight: bold; white-space: nowrap; border: 1px solid; background: var(--t-bg); }
      .bf svg { display: block; width: 100%; margin: 0 auto; } .bf svg text { font-size: 12px; fill: var(--t-fg); text-shadow: none; } .bf svg .s { font-size: 10.5px; } .bf svg .l { font-size: 11px; font-weight: bold; } .bf svg > .l { fill: currentColor; }
      .bf .nd { cursor: pointer; outline: none; } .bf .nd:hover rect, .bf .nd:focus-visible rect, .bf .nd.sel rect { stroke-width: 3; }
      .bf .go { stroke-dasharray: 6 5; animation: bfgo .8s linear infinite; } @keyframes bfgo { to { stroke-dashoffset: -11; } } @media (prefers-reduced-motion: reduce) { .bf .go { animation: none; stroke-dasharray: none; } }
      .bf-c { margin: 0 0 8px; font-size: 13px; } .bf-g.wide { display: grid; grid-template-columns: minmax(0, 1fr) 290px; gap: 18px; align-items: start; } .bf-g.wide .bf-side { position: sticky; top: 0; margin-top: 24px; } .bf-side { margin-top: 12px; }
      .bf-d, .bf-m { padding: 10px 12px; background: var(--t-bg); color: var(--t-fg); border: 1px solid rgba(128,128,128,.5); border-radius: 4px; overflow-wrap: anywhere; line-height: 1.5; } .bf-d { border-color: var(--t-ac); margin-bottom: 10px; } .bf-d a, .bf-m a { color: inherit; }
      .bf-mh { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; } .bf-r { display: block; width: 100%; margin: 2px 0; padding: 4px 6px; text-align: left; font: inherit; color: inherit; background: none; border: 1px solid transparent; border-radius: 3px; cursor: pointer; } .bf-r:hover, .bf-r:focus-visible { border-color: var(--t-ac); } .bf-r.on { border-color: var(--t-ac); font-weight: bold; } .bf-v { margin: 6px 0; } .bf-a { margin: 0 0 6px; } .bf-a + .bf-a { padding-top: 6px; border-top: 1px solid rgba(128,128,128,.4); } .bf-id { display: block; font-size: 10px; font-weight: normal; opacity: .7; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; } .bf .nd.dim { opacity: .35; } .bf .nd.bad rect { stroke-width: 3; }`;
    shadow.appendChild(css);
    const fail = (e) => put("B2B Flow", `<p>Something went wrong: ${esc(e.message)}</p>`);
    $("b2b").onclick = () => { if (!busy) open().catch(fail); };
    $("out").addEventListener("click", (e) => {
      const at = (x) => e.target.closest && e.target.closest(x); if (!at(".bf")) return;
      const a = at("[data-a]"), f = at("[data-f]"), n = at(".nd"), k = at("[data-k]"), g = at("[data-g]");
      if (k) return pick(k.dataset.k); if (g) { msgs.get(cur).id = g.dataset.g; drawMessages(cur); return drawGraph(); }
      if (f) show(models[+f.dataset.f]);
      else if (n) pick(n.dataset.n === picked ? "" : n.dataset.n);
      else if (a) ({ refresh: doRefresh, back: () => back(), all: () => { $("term").value = ""; open().catch(fail); }, open: () => open().catch(fail), msgs: () => loadMessages(cur, true), help: () => { help = !help; a.setAttribute("aria-expanded", help); shadow.getElementById("bf-help").hidden = !help; } })[a.dataset.a]();
    });
    $("out").addEventListener("keydown", (e) => { const n = e.target.closest && e.target.closest(".bf .nd"); if (n && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); pick(n.dataset.n === picked ? "" : n.dataset.n); } });
    // Agreement details on or off. Off also removes what was read from those pages.
    $("out").addEventListener("change", async (e) => {
      if (!e.target.dataset || !e.target.dataset.x) return; if (busy) { e.target.checked = !pub; return; }
      try { const on = e.target.checked; if (!on) { await setMeta(`${TENANT}|b2b`, {}); await setMeta(PATHS, {}); } pub = !on; await setMeta(EXTRA, { on }); doRefresh(); } catch (x) { fail(x); }
    });
    $("theme").addEventListener("change", () => { if (view && shadow.querySelector("#out .bf") && !busy) view(); });
  }
  return { mount, filterFlows };
})();
