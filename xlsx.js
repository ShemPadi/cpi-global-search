/*
 * Minimal .xlsx writer for CPI Global Search. Uses the bundled JSZip, no other dependency.
 * Writes Excel tables (TableStyleLight9), a frozen header row and first column, column widths and shared strings.
 *
 * build([{ name, table, headers, rows, widths }]) -> Promise<Uint8Array>
 *   name    sheet name (max 31 characters)
 *   table   Excel table name (letters, digits, underscore; unique in the workbook)
 *   headers array of column titles (also the table column names)
 *   rows    array of arrays of strings, same length as headers
 *   widths  optional array of column widths
 */
globalThis.CPISX_XLSX = (() => {
  const NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const RNS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const PNS = "http://schemas.openxmlformats.org/package/2006/relationships";
  const CT = "http://schemas.openxmlformats.org/package/2006/content-types";
  const OD = "http://schemas.openxmlformats.org/officeDocument/2006";
  const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  // XML 1.0 forbids most control characters, so drop them
  const clean = (s) => String(s == null ? "" : s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "");
  const colName = (i) => { let n = i + 1, s = ""; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; };

  async function build(sheets) {
    const strings = [], index = new Map();
    let refs = 0;
    const sid = (v) => { const s = clean(v); refs++; if (!index.has(s)) { index.set(s, strings.length); strings.push(s); } return index.get(s); };
    const parts = [], overrides = [];

    sheets.forEach((sh, k) => {
      const n = k + 1;
      const rows = sh.rows.length ? sh.rows : [sh.headers.map(() => "")]; // an Excel table needs at least one data row
      const ref = `A1:${colName(sh.headers.length - 1)}${rows.length + 1}`;
      let data = `<row r="1">` + sh.headers.map((h, c) => `<c r="${colName(c)}1" t="s"><v>${sid(h)}</v></c>`).join("") + `</row>`;
      rows.forEach((r, i) => {
        const cells = sh.headers.map((_, c) => {
          const v = r[c];
          return v === "" || v == null ? "" : `<c r="${colName(c)}${i + 2}" t="s"><v>${sid(v)}</v></c>`;
        }).join("");
        data += `<row r="${i + 2}">${cells}</row>`;
      });
      const cols = (sh.widths || []).map((w, c) => `<col min="${c + 1}" max="${c + 1}" width="${w}" customWidth="1"/>`).join("");
      parts.push([`xl/worksheets/sheet${n}.xml`, HEAD + `<worksheet xmlns="${NS}" xmlns:r="${RNS}"><dimension ref="${ref}"/>` +
        `<sheetViews><sheetView workbookViewId="0"${k === 0 ? ' tabSelected="1"' : ""}><pane xSplit="1" ySplit="1" topLeftCell="B2" activePane="bottomRight" state="frozen"/>` +
        `<selection pane="topRight"/><selection pane="bottomLeft"/><selection pane="bottomRight" activeCell="B2" sqref="B2"/></sheetView></sheetViews>` +
        `<sheetFormatPr defaultRowHeight="15"/>${cols ? `<cols>${cols}</cols>` : ""}<sheetData>${data}</sheetData><tableParts count="1"><tablePart r:id="rId1"/></tableParts></worksheet>`]);
      parts.push([`xl/worksheets/_rels/sheet${n}.xml.rels`, HEAD + `<Relationships xmlns="${PNS}"><Relationship Id="rId1" Type="${OD}/relationships/table" Target="../tables/table${n}.xml"/></Relationships>`]);
      parts.push([`xl/tables/table${n}.xml`, HEAD + `<table xmlns="${NS}" id="${n}" name="${esc(sh.table)}" displayName="${esc(sh.table)}" ref="${ref}" totalsRowShown="0"><autoFilter ref="${ref}"/>` +
        `<tableColumns count="${sh.headers.length}">` + sh.headers.map((h, c) => `<tableColumn id="${c + 1}" name="${esc(clean(h))}"/>`).join("") + `</tableColumns>` +
        `<tableStyleInfo name="TableStyleLight9" showFirstColumn="0" showLastColumn="0" showRowStripes="1" showColumnStripes="0"/></table>`]);
      overrides.push(`<Override PartName="/xl/worksheets/sheet${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
                     `<Override PartName="/xl/tables/table${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml"/>`);
    });

    const n = sheets.length;
    const zip = new JSZip(); // [Content_Types].xml first, as Excel writes it
    const put = (path, data) => zip.file(path, data, { createFolders: false }); // Excel's own files have no folder entries
    put("[Content_Types].xml", HEAD + `<Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${overrides.join("")}` +
      `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
      `<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>`);
    put("_rels/.rels", HEAD + `<Relationships xmlns="${PNS}"><Relationship Id="rId1" Type="${OD}/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
    put("xl/workbook.xml", HEAD + `<workbook xmlns="${NS}" xmlns:r="${RNS}"><bookViews><workbookView activeTab="0"/></bookViews><sheets>` +
      sheets.map((sh, k) => `<sheet name="${esc(sh.name)}" sheetId="${k + 1}" r:id="rId${k + 1}"/>`).join("") + `</sheets></workbook>`);
    put("xl/_rels/workbook.xml.rels", HEAD + `<Relationships xmlns="${PNS}">` +
      sheets.map((sh, k) => `<Relationship Id="rId${k + 1}" Type="${OD}/relationships/worksheet" Target="worksheets/sheet${k + 1}.xml"/>`).join("") +
      `<Relationship Id="rId${n + 1}" Type="${OD}/relationships/styles" Target="styles.xml"/><Relationship Id="rId${n + 2}" Type="${OD}/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`);
    put("xl/styles.xml", HEAD + `<styleSheet xmlns="${NS}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>` +
      `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>` +
      `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
      `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
      `<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>` +
      `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
      `<dxfs count="0"/><tableStyles count="0" defaultTableStyle="TableStyleMedium2" defaultPivotStyle="PivotStyleLight16"/></styleSheet>`);
    parts.forEach(([path, xml]) => put(path, xml));
    put("xl/sharedStrings.xml", HEAD + `<sst xmlns="${NS}" count="${refs}" uniqueCount="${strings.length}">` +
      strings.map((s) => `<si><t xml:space="preserve">${esc(s)}</t></si>`).join("") + `</sst>`);
    return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
  }
  return { build };
})();
