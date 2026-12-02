import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { analyzeCsvText, analyzeText } from "../src/engine.js";
import { buildHtml } from "../scripts/build-html.mjs";
import { autoplayAllowed } from "../src/ui.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const htmlPath = path.join(root, "offline-demo.html");
const sample = fs.readFileSync(path.join(root, "samples/synthetic-quotation-events.csv"), "utf8");

test("committed HTML matches the build and stays self-contained", () => {
  const built = buildHtml();
  const onDisk = fs.readFileSync(htmlPath, "utf8");
  assert.equal(onDisk, built);
  assert.equal((onDisk.match(/<script\b/gi) || []).length, 1);
  assert.equal((onDisk.match(/<\/script>/gi) || []).length, 1);
  assert.equal((onDisk.match(/<link\b/gi) || []).length, 0);
  assert.doesNotMatch(onDisk, /<script[^>]+src=/i);
  assert.equal(onDisk.includes("@import"), false);
  assert.equal(onDisk.includes("innerHTML"), false);
  assert.equal(onDisk.includes("insertAdjacentHTML"), false);
  assert.equal(onDisk.includes("document.write"), false);
  assert.equal(onDisk.includes("localStorage"), false);
  assert.equal(onDisk.includes("sessionStorage"), false);
  assert.equal(onDisk.includes("indexedDB"), false);
  assert.equal(onDisk.includes("serviceWorker"), false);
  assert.equal(onDisk.includes("XMLHttpRequest"), false);
  assert.equal(onDisk.includes("WebSocket"), false);
  assert.equal(onDisk.includes("sendBeacon"), false);
  assert.equal(onDisk.includes("fetch("), false);
  assert.equal(onDisk.includes("eval("), false);
  assert.equal(onDisk.includes("new Function"), false);
  const urls = onDisk.match(/https?:\/\/[^\s"'\\)<]+/g) || [];
  assert.deepEqual([...new Set(urls)], ["http://evil.example"]);
  assert.match(onDisk, /connect-src 'none'/);
  assert.match(onDisk, /需要启用 JavaScript/);
});

test("the HTML script is the same engine and does not analyze on load", () => {
  const html = fs.readFileSync(htmlPath, "utf8");
  const start = html.indexOf("<script>") + "<script>".length;
  const end = html.indexOf("</script>");
  const code = html.slice(start, end);
  const sandbox = {
    console,
    crypto,
    TextEncoder,
    TextDecoder,
    URL,
    Blob,
    Uint8Array,
    Date,
    Map,
    Set,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: "offline-demo.html" });
  assert.equal(sandbox.FDE_EMBEDDED_SAMPLE_CSV, sample);
  assert.equal(sandbox.FDE_EVIDENCE.ALGORITHM_VERSION, "box-w01.1.1");
  const fromArtifact = sandbox.FDE_EVIDENCE.analyzeCsvText(sandbox.FDE_EMBEDDED_SAMPLE_CSV);
  const fromSource = analyzeCsvText(sample);
  assert.equal(sample.startsWith("case_id,activity,timestamp,role,source,evidence_id\n"), true);
  assert.equal(fromArtifact.ok, true);
  assert.equal(fromArtifact.rows.length, 47);
  assert.equal(fromArtifact.cases.length, 13);
  assert.deepEqual(JSON.parse(JSON.stringify(fromArtifact)), JSON.parse(JSON.stringify(fromSource)));
  assert.equal(autoplayAllowed(true), false);
  assert.equal(autoplayAllowed(false), true);
});

test("the built HTML exposes JSONL dispatch and offers JSONL file selection", () => {
  const html = buildHtml();
  assert.match(html, /accept: "\.csv,text\/csv,text\/plain,\.jsonl,\.tsv,\.eml,\.txt,\.pdf,\.xlsx"/);
  assert.match(html, /bomAlreadyRemoved: loaded\.bom/);
  const start = html.indexOf("<script>") + "<script>".length;
  const end = html.indexOf("</script>");
  const sandbox = { console, crypto, TextEncoder, TextDecoder, URL, Blob, Uint8Array, Date, Map, Set };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(html.slice(start, end), sandbox, { filename: "built-offline-demo.html" });
  const jsonl = '{"case_id":"C","activity":"inquiry_received","timestamp":"2026-01-01T00:00:00Z","role":"r","source":"s","evidence_id":"E"}\n';
  assert.equal(typeof sandbox.FDE_EVIDENCE.analyzeText, "function");
  assert.equal(typeof sandbox.FDE_EVIDENCE.analyzeJsonlText, "function");
  assert.deepEqual(
    JSON.parse(JSON.stringify(sandbox.FDE_EVIDENCE.analyzeText(jsonl, { filename: "events.jsonl" }))),
    JSON.parse(JSON.stringify(analyzeText(jsonl, { filename: "events.jsonl" }))),
  );
});

test("the built HTML exposes the default-off time-alias control and forwards each import choice", () => {
  const html = buildHtml();
  assert.match(html, /id: "accept-time-alias", type: "checkbox"/);
  assert.match(html, /将输入列 time 映射为 timestamp（默认关闭）/);
  assert.doesNotMatch(html, /id: "accept-time-alias"[^\n]*checked/);
  assert.equal((html.match(/acceptTimeAlias: acceptTimeAliasOption/g) || []).length, 2);
  assert.match(html, /const acceptTimeAliasOption = acceptTimeAlias\.checked === true;/);

  const source = fs.readFileSync(path.join(root, "src/ui.js"), "utf8");
  const selectionText = source.indexOf("选择本身不会读取内容。");
  const aliasLabel = source.indexOf("将输入列 time 映射为 timestamp（默认关闭）");
  const rightsLabel = source.indexOf("我有权在这一次导入中使用所选内容。");
  assert.ok(selectionText < aliasLabel && aliasLabel < rightsLabel);

  const fileChange = source.slice(
    source.indexOf('fileInput.addEventListener("change"'),
    source.indexOf('armSample.addEventListener("click"'),
  );
  const sampleArm = source.slice(
    source.indexOf('armSample.addEventListener("click"'),
    source.indexOf('checkbox.addEventListener("change"'),
  );
  assert.doesNotMatch(fileChange, /acceptTimeAlias\.checked\s*=/);
  assert.doesNotMatch(sampleArm, /acceptTimeAlias\.checked\s*=/);
  assert.doesNotMatch(source, /acceptTimeAlias\.addEventListener/);

  const clearSession = source.slice(source.indexOf("function clearSession()"), source.indexOf("function defaultCaseId"));
  assert.match(clearSession, /acceptTimeAlias\.checked = false;/);
  assert.match(fileChange, /checkbox\.checked = false;/);
});

test("the built HTML includes the in-memory session grant gate and explicit revocation", () => {
  const html = buildHtml();
  assert.match(html, /本次页面会话的文件范围许可/);
  assert.match(html, /id: "session-grant-names"/);
  assert.match(html, /id: "enable-session-grant"/);
  assert.match(html, /id: "revoke-session-grant"/);
  assert.match(html, /id: "session-grant-status"/);
  assert.match(html, /missing_session_grant: "没有有效的会话文件范围许可，不能读取文件。"/);
  assert.match(html, /empty_grant_list: "允许名单为空，不能启用。"/);
  assert.match(html, /file_not_on_grant_list: "所选文件不在当前会话允许名单中。"/);
  assert.match(html, /session_grant_revoked: "会话文件范围许可已撤销，不能再读取。"/);
  assert.match(html, /active_grant_locked: "已启用的会话文件范围许可名单不可修改。"/);
  assert.doesNotMatch(html, /已获数据责任人授权/);
  const sessionGrantSource = fs.readFileSync(path.join(root, "src/session-grant.js"), "utf8");
  const grantParser = sessionGrantSource.slice(
    sessionGrantSource.indexOf("function parseSessionGrantNames"),
    sessionGrantSource.indexOf("function createSessionGrantGate"),
  );
  const grantGate = sessionGrantSource.slice(sessionGrantSource.indexOf("function createSessionGrantGate"));
  assert.doesNotMatch(grantParser, /expires_at/);
  assert.match(grantGate, /expires_at/);
  assert.match(html.slice(
    html.indexOf("function createSessionGrantGate"),
    html.indexOf("function formatBase"),
  ), /expires_at/);
  const quoteDraftSource = fs.readFileSync(path.join(root, "src/quote-draft.js"), "utf8");
  assert.doesNotMatch(quoteDraftSource, /expires_at/);
  assert.doesNotMatch(html.slice(
    html.indexOf("const QD_DEFAULT_APPROVAL"),
    html.indexOf("const SESSION_GRANT_ERRORS"),
  ), /expires_at/);
  assert.doesNotMatch(html, /document\.cookie/);
});

test("artifact APIs keep embedded timestamp sample identical with time alias on or off", () => {
  const html = buildHtml();
  const start = html.indexOf("<script>") + "<script>".length;
  const end = html.indexOf("</script>");
  const sandbox = { console, crypto, TextEncoder, TextDecoder, URL, Blob, Uint8Array, Date, Map, Set };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(html.slice(start, end), sandbox, { filename: "built-offline-demo.html" });
  const defaultResult = sandbox.FDE_EVIDENCE.analyzeCsvText(sandbox.FDE_EMBEDDED_SAMPLE_CSV);
  const enabledResult = sandbox.FDE_EVIDENCE.analyzeCsvText(
    sandbox.FDE_EMBEDDED_SAMPLE_CSV,
    { acceptTimeAlias: true },
  );
  assert.deepEqual(JSON.parse(JSON.stringify(enabledResult)), JSON.parse(JSON.stringify(defaultResult)));
});

test("source files do not call the network, persist session grants, or interpolate markup", () => {
  const files = [
    "src/engine.js",
    "src/ui.js",
    "src/styles.css",
    "src/evidence-drilldown.js",
    "src/bottleneck-analysis.js",
    "scripts/build-html.mjs",
    "src/recommendation-cards.js",
    "src/controlled-export.js",
    "src/column-mapping.js",
    "src/quote-draft.js",
    "src/session-grant.js",
    "src/xlsx-ingest.js",
    "src/format-ingest.js",
    "src/quote-workbench.js",
  ];
  const banned = ["innerHTML", "insertAdjacentHTML", "document.write", "document.cookie", "localStorage", "sessionStorage", "indexedDB", "serviceWorker", "XMLHttpRequest", "WebSocket", "sendBeacon", "fetch(", "eval(", "new Function", "@import"];
  for (const file of files) {
    const text = fs.readFileSync(path.join(root, file), "utf8");
    for (const token of banned) assert.equal(text.includes(token), false, `${file} contains ${token}`);
  }
});

test("artifact wires XLSX ingest between the session grant and format modules", () => {
  const html = buildHtml();
  const grantIndex = html.indexOf("function createSessionGrantGate");
  const xlsxIndex = html.indexOf("function ingestXlsxWorkbook");
  const formatIndex = html.indexOf("function formatBase");
  const uiIndex = html.indexOf("function mountEvidenceBox");
  assert.ok(grantIndex >= 0);
  assert.ok(grantIndex < xlsxIndex);
  assert.ok(xlsxIndex < formatIndex);
  assert.ok(formatIndex < uiIndex);
  assert.doesNotMatch(html, /XLSX 在本切片走明确拒收路径/);
  assert.equal((html.match(/buildQualityReportFromText\(/g) || []).length, 2);
  assert.equal((html.match(/buildEvidenceDrilldownFromReport\(/g) || []).length, 2);
});

test("artifact wires quote workbench after format ingest and before UI", () => {
  const html = buildHtml();
  const formatIndex = html.indexOf("function formatBase");
  const workbenchIndex = html.indexOf("function parseQuoteWorkbenchInput");
  const exportIndex = html.indexOf("function buildQuoteWorkbenchExport");
  const uiIndex = html.indexOf("function mountEvidenceBox");
  assert.ok(formatIndex >= 0);
  assert.ok(formatIndex < workbenchIndex);
  assert.ok(workbenchIndex < exportIndex);
  assert.ok(exportIndex < uiIndex);
  assert.equal((html.match(/buildQualityReportFromText\(/g) || []).length, 2);
  assert.equal((html.match(/buildEvidenceDrilldownFromReport\(/g) || []).length, 2);
});

test("UI source wires the quality report builder to the current successful import", () => {
  const source = fs.readFileSync(path.join(root, "src/ui.js"), "utf8");
  assert.match(source, /import \{ buildQualityReportFromText \} from "\.\/quality-report\.js";/);
  assert.match(source, /import \{ buildEvidenceDrilldownFromReport \} from "\.\/evidence-drilldown\.js";/);
  assert.match(source, /await buildQualityReportFromText\(textForAnalysis, \{\s*filename: loaded\.filename,\s*acceptTimeAlias: Boolean\(acceptTimeAliasOption\),\s*declared_required_activities: importConfiguration\.declared_required_activities,\s*process_population: importConfiguration\.process_population,\s*\}\);/);
  assert.match(source, /await buildQualityReportFromText[\s\S]*if \(!importIsCurrent\(token, grantId, filename\)\) return;/);
  assert.match(source, /import \{ applyColumnMapping \} from "\.\/column-mapping\.js";/);
  assert.match(source, /id: "quality-report"/);
  for (const id of [
    "evidence-drilldown",
    "evidence-drilldown-case-list",
    "evidence-drilldown-rejection",
    "evidence-drilldown-detail",
    "evidence-drilldown-status",
  ]) {
    assert.match(source, new RegExp(`id: "${id}"`));
  }

  const html = buildHtml();
  assert.equal((html.match(/buildQualityReportFromText\(/g) || []).length, 2);
  assert.equal((html.match(/buildEvidenceDrilldownFromReport\(/g) || []).length, 2);
  assert.match(html, /function applyColumnMapping\(rawText, mapping, options = \{\}\)/);
  assert.match(html, /function buildEvidenceDrilldownFromReport\(report\)/);
  assert.match(html, /h\("h2", \{ text: "质量报告" \}\)/);
});

test("UI source and artifact wire the independent evidenced bottleneck section", () => {
  const source = fs.readFileSync(path.join(root, "src/ui.js"), "utf8");
  assert.match(source, /import \{ buildBottleneckAnalysisFromReport \} from "\.\/bottleneck-analysis\.js";/);
  for (const id of [
    "evidence-bottleneck",
    "evidence-bottleneck-status",
    "evidence-bottleneck-intervals",
    "evidence-bottleneck-gaps",
  ]) {
    assert.match(source, new RegExp(`id: "${id}"`));
  }

  const html = buildHtml();
  assert.match(html, /function buildBottleneckAnalysisFromReport\(report, options = \{\}\)/);
  assert.match(html, /buildBottleneckAnalysisFromReport\(report\)/);
  assert.equal((html.match(/buildQualityReportFromText\(/g) || []).length, 2);
  assert.equal((html.match(/buildEvidenceDrilldownFromReport\(/g) || []).length, 2);
});

test("UI source and artifact wire the independent recommendation cards section", () => {
  const source = fs.readFileSync(path.join(root, "src/ui.js"), "utf8");
  assert.match(source, /import \{ buildRecommendationCardsFromReport \} from "\.\/recommendation-cards\.js";/);
  for (const id of [
    "recommendation-cards",
    "recommendation-cards-status",
    "recommendation-cards-list",
    "recommendation-cards-blocks",
  ]) {
    assert.match(source, new RegExp(`id: "${id}"`));
  }

  const html = buildHtml();
  assert.match(html, /function buildRecommendationCardsFromReport\(report, options = \{\}\)/);
  assert.match(html, /buildRecommendationCardsFromReport\(state\.qualityReport\)/);
  assert.equal((html.match(/buildQualityReportFromText\(/g) || []).length, 2);
  assert.equal((html.match(/buildEvidenceDrilldownFromReport\(/g) || []).length, 2);
});

test("UI source and artifact wire the independent controlled export section", () => {
  const source = fs.readFileSync(path.join(root, "src/ui.js"), "utf8");
  assert.match(source, /import \{ buildControlledExportFromReport \} from "\.\/controlled-export\.js";/);
  for (const id of [
    "controlled-export",
    "controlled-export-status",
    "controlled-export-preview",
    "controlled-export-gate",
  ]) assert.match(source, new RegExp(`id: "${id}"`));
  assert.match(source, /renderRecommendationCards\(\);\s*renderControlledExport\(\);/);

  const html = buildHtml();
  assert.match(html, /function buildControlledExportFromReport\(report, options = \{\}\)/);
  assert.match(html, /07  受控导出/);
  assert.match(html, /无法技术保证已离箱副本远程擦除/);
  assert.equal((html.match(/buildQualityReportFromText\(/g) || []).length, 2);
  assert.equal((html.match(/buildEvidenceDrilldownFromReport\(/g) || []).length, 2);
});

test("UI source and artifact wire the independent deterministic quote draft section", () => {
  const source = fs.readFileSync(path.join(root, "src/ui.js"), "utf8");
  assert.match(source, /import \{ buildQuoteDraft, createPrdSyntheticQuoteInput \} from "\.\/quote-draft\.js";/);
  assert.match(source, /import \{ parseQuoteWorkbenchInput, runQuoteWorkbench, buildQuoteWorkbenchExport, createPrdSyntheticWorkbenchTexts \} from "\.\/quote-workbench\.js";/);
  assert.match(source, /id: "quote-draft"/);
  assert.match(source, /id: "quote-workbench"/);
  assert.match(source, /id: "quote-workbench-file"[\s\S]*accept: "\.json,\.csv,\.txt,application\/json,text\/csv,text\/plain"/);
  assert.match(source, /app\.append\(top, hero, banner, panel, errorBox, status, results, quoteDraft, formatIngest, future, footer\);/);

  const html = buildHtml();
  assert.match(html, /function buildQuoteDraft\(input, options = \{\}\)/);
  assert.match(html, /function parseQuoteWorkbenchInput\(raw, options = \{\}\)/);
  assert.match(html, /function buildQuoteWorkbenchExport\(draft, options = \{\}\)/);
  assert.match(html, /08  确定性报价草稿/);
  assert.equal((html.match(/buildQualityReportFromText\(/g) || []).length, 2);
  assert.equal((html.match(/buildEvidenceDrilldownFromReport\(/g) || []).length, 2);
});
