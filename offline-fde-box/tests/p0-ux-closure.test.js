import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { applyColumnMapping } from "../src/column-mapping.js";
import { analyzeText } from "../src/engine.js";
import { buildQualityReportFromText } from "../src/quality-report.js";
import * as ui from "../src/ui.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = path.join(root, "samples", "FM-CB1-P0-QR01_fixtures");
const inputs = path.join(fixtures, "inputs");
const boundaryText = "仅本机工作副本，不等于已批准外传（受控外传请见 07 受控导出）";

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function digest(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function fixtureRelativePaths() {
  const paths = [];
  for (const entry of fs.readdirSync(fixtures, { withFileTypes: true })) {
    if (entry.isFile()) paths.push(entry.name);
    if (!entry.isDirectory()) continue;
    for (const child of fs.readdirSync(path.join(fixtures, entry.name), { withFileTypes: true })) {
      if (child.isFile()) paths.push(path.join(entry.name, child.name));
    }
  }
  return paths.sort();
}

class FakeClassList {
  constructor(node) {
    this.node = node;
    this.names = new Set();
  }

  add(...names) {
    names.forEach((name) => this.names.add(name));
    this.node.attributes.class = [...this.names].join(" ");
  }

  toggle(name, force) {
    const enabled = force === undefined ? !this.names.has(name) : Boolean(force);
    if (enabled) this.names.add(name);
    else this.names.delete(name);
    this.node.attributes.class = [...this.names].join(" ");
    return enabled;
  }

  contains(name) {
    return this.names.has(name);
  }
}

class FakeNode {
  constructor(tagName = "#text", ownerDocument = null, text = "") {
    this.tagName = tagName.startsWith("#") ? tagName : tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.nodeType = tagName === "#text" ? 3 : 1;
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.listeners = new Map();
    this.classList = new FakeClassList(this);
    this.style = {};
    this.textContent = text;
    this.value = "";
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.files = [];
  }

  get isConnected() {
    let node = this;
    while (node) {
      if (node === this.ownerDocument?.body) return true;
      node = node.parentNode;
    }
    return false;
  }

  get options() {
    return this.children.filter((child) => child.tagName === "OPTION");
  }

  append(...nodes) {
    for (const node of nodes) {
      const child = node?.nodeType ? node : this.ownerDocument.createTextNode(String(node));
      child.parentNode = this;
      this.children.push(child);
    }
  }

  replaceChildren(...nodes) {
    this.children.forEach((child) => { child.parentNode = null; });
    this.children = [];
    this.textContent = "";
    this.append(...nodes);
  }

  setAttribute(name, value) {
    const text = String(value);
    this.attributes[name] = text;
    if (name === "id") this.id = text;
    else if (name === "class") this.classList.names = new Set(text.split(/\s+/).filter(Boolean));
    else if (name === "value") this.value = text;
    else if (name === "disabled") this.disabled = true;
    else if (name === "checked") this.checked = true;
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }

  dispatch(type, additions = {}) {
    const event = { type, target: this, preventDefault() {}, ...additions };
    for (const listener of this.listeners.get(type) || []) listener(event);
  }

  querySelector(selector) {
    const matches = (node) => {
      if (selector.startsWith("#")) return node.id === selector.slice(1);
      if (selector.includes(".")) {
        const [tag, name] = selector.split(".");
        return node.tagName === tag.toUpperCase() && node.classList.contains(name);
      }
      return node.tagName === selector.toUpperCase();
    };
    const stack = [...this.children];
    while (stack.length) {
      const node = stack.shift();
      if (matches(node)) return node;
      stack.unshift(...node.children);
    }
    return null;
  }

  scrollIntoView() {}
  click() { this.dispatch("click"); }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
    this.parentNode = null;
  }
}

class FakeDocument {
  constructor() {
    this.defaultView = {
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      setInterval: () => 1,
      clearInterval() {},
    };
    this.body = new FakeNode("body", this);
    this.body.classList = new FakeClassList(this.body);
    this.app = this.createElement("div");
    this.app.setAttribute("id", "app");
    this.body.append(this.app);
  }

  createElement(tagName) { return new FakeNode(tagName, this); }
  createTextNode(text) { return new FakeNode("#text", this, text); }
  getElementById(id) {
    if (id === "app") return this.app;
    return this.body.querySelector(`#${id}`);
  }
}

class ControlledFileReader {
  static instances = [];

  constructor() {
    this.listeners = new Map();
    this.result = null;
    this.error = null;
    this.aborted = false;
    ControlledFileReader.instances.push(this);
  }

  addEventListener(type, listener) { this.listeners.set(type, listener); }
  readAsArrayBuffer(file) { this.file = file; }
  abort() { this.aborted = true; }
  succeed(text = this.file.text) {
    this.result = new TextEncoder().encode(text).buffer;
    this.listeners.get("load")?.();
  }
}

function get(doc, id) {
  const node = doc.getElementById(id);
  assert.ok(node, `missing #${id}`);
  return node;
}

function descendantText(node) {
  return [node.textContent, ...node.children.flatMap((child) => descendantText(child))]
    .filter(Boolean)
    .join("\n");
}

function selectFile(doc, file) {
  const input = get(doc, "file-input");
  input.files = [file];
  input.dispatch("change");
}

function enableGrant(doc, names) {
  get(doc, "session-grant-names").value = names;
  get(doc, "enable-session-grant").dispatch("click");
}

function confirmAndImport(doc) {
  const rights = get(doc, "confirm-rights");
  rights.checked = true;
  rights.dispatch("change");
  get(doc, "import-button").dispatch("click");
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(condition, description, timeoutMs = 1500) {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function mount() {
  const doc = new FakeDocument();
  const original = globalThis.FileReader;
  ControlledFileReader.instances = [];
  globalThis.FileReader = ControlledFileReader;
  const control = ui.mountEvidenceBox(doc, {
    sampleCsv: "case_id,activity,timestamp,role,source,evidence\nC,a,2026-01-01T00:00:00Z,r,s,E\n",
    sampleName: "embedded.csv",
    now: () => "2026-12-02T00:00:00.000Z",
  });
  return {
    doc,
    control,
    restore() { globalThis.FileReader = original; },
  };
}

test("empty column mappings preserve every fixture byte-for-byte and keep input behavior", async () => {
  const relativePaths = fixtureRelativePaths();
  assert.equal(relativePaths.length, 18);
  for (const relativePath of relativePaths) {
    const text = fs.readFileSync(path.join(fixtures, relativePath), "utf8");
    const nullMapping = applyColumnMapping(text, null, { filename: path.basename(relativePath) });
    const emptyMapping = applyColumnMapping(text, {}, { filename: path.basename(relativePath) });
    assert.equal(nullMapping.text, text, relativePath);
    assert.equal(emptyMapping.text, text, relativePath);
    assert.equal(nullMapping.mapping_applied, false, relativePath);
    assert.equal(emptyMapping.mapping_applied, false, relativePath);
  }

  for (const filename of fs.readdirSync(inputs).sort()) {
    const text = fs.readFileSync(path.join(inputs, filename), "utf8");
    const mapped = applyColumnMapping(text, {}, { filename });
    assert.deepEqual(
      plain(analyzeText(mapped.text, { filename })),
      plain(analyzeText(text, { filename })),
      filename,
    );
    assert.deepEqual(
      plain(await buildQualityReportFromText(mapped.text, { filename })),
      plain(await buildQualityReportFromText(text, { filename })),
      filename,
    );
  }
});

test("explicit CSV and JSONL mappings are deterministic, auditable, and engine-compatible", async () => {
  const csvHeader = ["单号", "活动", "时间", "角色", "来源", "证据", "备注"];
  const csv = `\uFEFF${csvHeader.join(",")}\r\nC-1,"review,started",2026-01-01T00:00:00Z,审核员,"line\nbreak",EV-1,omit-me\r\n`;
  const mapping = {
    "单号": "case_id",
    "活动": "activity",
    "时间": "timestamp",
    "角色": "role",
    "来源": "source",
    "证据": "evidence",
  };
  const csvResult = applyColumnMapping(csv, mapping, { filename: "events.csv" });
  assert.equal(csvResult.ok, true);
  assert.equal(csvResult.mapping_applied, true);
  assert.equal(csvResult.mapping_audit.source_header_sha256, digest(csvHeader.join(",")));
  assert.deepEqual(csvResult.mapping_audit.unmapped_columns, ["备注"]);
  assert.deepEqual(csvResult.mapping_audit.mapping_table, Object.entries(mapping).map(([source, target]) => ({ source, target })));
  assert.doesNotMatch(csvResult.text, /备注|omit-me/);
  assert.doesNotMatch(csvResult.text, /\r|\uFEFF/);
  assert.match(csvResult.text, /"review,started"/);
  assert.match(csvResult.text, /"line\nbreak"/);
  assert.equal(analyzeText(csvResult.text, { filename: "events.csv" }).ok, true);
  assert.equal((await buildQualityReportFromText(csvResult.text, { filename: "events.csv" })).counts.file_rejected, false);
  assert.deepEqual(
    applyColumnMapping(csv, mapping, { filename: "events.csv" }),
    csvResult,
  );

  const jsonRecords = [
    { "单号": "J-1", "活动": "inquiry_received", "时间": "2026-01-01T00:00:00Z", "角色": "r", "来源": "s", "证据": "J-E1", "忽略": "x" },
    { "单号": "J-1", "活动": "review_completed", "时间": "2026-01-01T01:00:00Z", "角色": "r", "来源": "s", "证据": "J-E2", "忽略": "y" },
  ];
  const jsonl = jsonRecords.map((record) => JSON.stringify(record)).join("\n");
  const jsonResult = applyColumnMapping(jsonl, mapping, { filename: "events.jsonl" });
  const jsonKeys = Object.keys(jsonRecords[0]).sort();
  assert.equal(jsonResult.ok, true);
  assert.equal(jsonResult.mapping_audit.source_header_sha256, digest(jsonKeys.join(",")));
  assert.deepEqual(jsonResult.mapping_audit.unmapped_columns, ["忽略"]);
  assert.doesNotMatch(jsonResult.text, /忽略|"x"|"y"/);
  assert.equal(analyzeText(jsonResult.text, { filename: "events.jsonl" }).ok, true);
  assert.equal((await buildQualityReportFromText(jsonResult.text, { filename: "events.jsonl" })).counts.file_rejected, false);
});

test("explicit mapping rejects all six frozen failure reasons without executable text", () => {
  const csv = "case_id,单号,活动,时间,角色,来源,证据\nOLD,C-1,a,2026-01-01T00:00:00Z,r,s,E\n";
  const failures = [
    applyColumnMapping(csv, [], { filename: "x.csv" }),
    applyColumnMapping(csv, { "单号": "time" }, { filename: "x.csv" }),
    applyColumnMapping(csv, { "单号": "case_id", "活动": "case_id" }, { filename: "x.csv" }),
    applyColumnMapping(csv, { "不存在": "case_id" }, { filename: "x.csv" }),
    applyColumnMapping(csv, { "单号": "case_id" }, { filename: "x.csv" }),
    applyColumnMapping('a,b\n"broken,b\n', { a: "case_id" }, { filename: "x.csv" }),
  ];
  assert.deepEqual(failures.map((failure) => failure.code), [
    "invalid_mapping",
    "unknown_target_field",
    "duplicate_target",
    "missing_source_column",
    "target_conflicts_with_unmapped_standard_column",
    "parse_failure",
  ]);
  for (const failure of failures) {
    assert.equal(failure.ok, false);
    assert.equal(failure.mapping_applied, false);
    assert.equal(failure.text, null);
    assert.match(failure.message, /[一-鿿]/);
  }
  const nonStringJsonl = applyColumnMapping('{"单号":1}\n', { "单号": "case_id" }, { filename: "x.jsonl" });
  assert.equal(nonStringJsonl.code, "parse_failure");
  assert.equal(nonStringJsonl.text, null);
  const duplicateHeader = applyColumnMapping("a,a\nx,y\n", { a: "case_id" }, { filename: "x.csv" });
  assert.equal(duplicateHeader.code, "parse_failure");
  assert.equal(duplicateHeader.text, null);
});

test("UI forwards declared activities and process population while preserving the direct report result", async (t) => {
  const { doc, control, restore } = mount();
  t.after(restore);
  const filename = "06_missing_key_event.csv";
  const csv = fs.readFileSync(path.join(inputs, filename), "utf8");
  enableGrant(doc, filename);
  get(doc, "declared-required-activities").value = " inquiry_received, review_started, review_completed, ";
  get(doc, "process-population").value = "25";
  selectFile(doc, { name: filename, size: Buffer.byteLength(csv), text: csv });
  confirmAndImport(doc);
  ControlledFileReader.instances.at(-1).succeed();
  await waitFor(() => control.getState().has_analysis, "declared activity import");

  const direct = await buildQualityReportFromText(csv, {
    filename,
    acceptTimeAlias: false,
    declared_required_activities: ["inquiry_received", "review_started", "review_completed"],
    process_population: 25,
  });
  assert.equal(direct.reconstruction.cannot_reconstruct_complete_process, true);
  assert.equal(direct.coverage.process_population, 25);
  assert.match(get(doc, "quality-report").querySelector("pre").textContent, /reconstruction\.cannot_reconstruct_complete_process: true/);
  assert.equal(get(doc, "process-population-summary").textContent, "流程总体案数：25");
  assert.equal(doc.getElementById("completeness-note"), null);
});

test("UI shows the completeness caveat when declared activities are absent", async (t) => {
  const { doc, control, restore } = mount();
  t.after(restore);
  const filename = "01_positive.csv";
  const csv = fs.readFileSync(path.join(inputs, filename), "utf8");
  enableGrant(doc, filename);
  selectFile(doc, { name: filename, size: Buffer.byteLength(csv), text: csv });
  confirmAndImport(doc);
  ControlledFileReader.instances.at(-1).succeed();
  await waitFor(() => control.getState().has_analysis, "default completeness import");
  assert.equal(get(doc, "completeness-note").textContent, "未提供声明必需活动，完整性未检验");
});

test("UI blocks every invalid process-population form before reading content", async () => {
  for (const invalid of ["0", "-1", "01", "+1", "1.5", "1e3", "1 2", "abc"] ) {
    const { doc, control, restore } = mount();
    try {
      const filename = `invalid-${invalid}.csv`;
      enableGrant(doc, filename);
      get(doc, "process-population").value = invalid;
      selectFile(doc, { name: filename, size: 10, text: "unused" });
      confirmAndImport(doc);
      await settle();
      assert.equal(ControlledFileReader.instances.length, 0, invalid);
      assert.equal(control.getState().has_analysis, false, invalid);
      assert.equal(get(doc, "results").hidden, true, invalid);
      assert.match(get(doc, "error-box").textContent, /invalid_process_population.*大于 0 的有限整数/, invalid);
    } finally {
      restore();
    }
  }
});

test("UI rejects malformed or non-object mapping JSON before reading content", async () => {
  for (const invalid of ["{bad", "[]", "null", '"mapping"']) {
    const { doc, control, restore } = mount();
    try {
      const filename = "invalid-mapping.csv";
      enableGrant(doc, filename);
      get(doc, "column-mapping-json").value = invalid;
      selectFile(doc, { name: filename, size: 10, text: "unused" });
      confirmAndImport(doc);
      await settle();
      assert.equal(ControlledFileReader.instances.length, 0, invalid);
      assert.equal(control.getState().has_analysis, false, invalid);
      assert.equal(get(doc, "results").hidden, true, invalid);
      assert.match(get(doc, "error-box").textContent, /invalid_mapping.*JSON|invalid_mapping.*普通 JSON 对象/, invalid);
    } finally {
      restore();
    }
  }
});

test("a mapping adapter rejection clears prior results and reports its frozen reason code", async (t) => {
  const { doc, control, restore } = mount();
  t.after(restore);
  const positiveName = "01_positive.csv";
  const mappedName = "mapped-invalid.csv";
  const positive = fs.readFileSync(path.join(inputs, positiveName), "utf8");
  const mapped = "单号\nM-1\n";
  enableGrant(doc, `${positiveName}\n${mappedName}`);

  selectFile(doc, { name: positiveName, size: Buffer.byteLength(positive), text: positive });
  confirmAndImport(doc);
  ControlledFileReader.instances.at(-1).succeed();
  await waitFor(() => control.getState().has_analysis && !get(doc, "results").hidden, "mapping precondition import");
  assert.match(descendantText(get(doc, "results")), /SYN-QR-001/);

  get(doc, "column-mapping-json").value = JSON.stringify({ "单号": "time" });
  selectFile(doc, { name: mappedName, size: Buffer.byteLength(mapped), text: mapped });
  confirmAndImport(doc);
  ControlledFileReader.instances.at(-1).succeed();
  await waitFor(() => /unknown_target_field/.test(get(doc, "error-box").textContent), "mapping rejection");
  assert.equal(control.getState().has_analysis, false);
  assert.equal(get(doc, "results").hidden, true);
  assert.doesNotMatch(descendantText(get(doc, "results")), /SYN-QR-001|SYN-EV-01/);
});

test("UI displays mapping audit, hashes original bytes, and omits unmapped input", async (t) => {
  const { doc, control, restore } = mount();
  t.after(restore);
  const filename = "mapped.csv";
  const csv = "单号,活动,时间,角色,来源,证据,秘密\nM-1,inquiry_received,2026-01-01T00:00:00Z,r,s,ME-1,do-not-forward\n";
  const mapping = { "单号": "case_id", "活动": "activity", "时间": "timestamp", "角色": "role", "来源": "source", "证据": "evidence" };
  enableGrant(doc, filename);
  get(doc, "column-mapping-json").value = JSON.stringify(mapping);
  selectFile(doc, { name: filename, size: Buffer.byteLength(csv), text: csv });
  confirmAndImport(doc);
  ControlledFileReader.instances.at(-1).succeed();
  await waitFor(() => control.getState().has_analysis, "mapped UI import");

  assert.equal(get(doc, "results").hidden, false);
  const auditText = descendantText(get(doc, "column-mapping-audit"));
  assert.match(auditText, /单号 -> case_id/);
  assert.match(auditText, /unmapped_columns: 秘密/);
  assert.doesNotMatch(auditText, /do-not-forward/);
  assert.equal(get(doc, "sha256-status").textContent, digest(csv));
});

test("an engine rejection after successful mapping renders no mapping-success summary", async (t) => {
  const { doc, control, restore } = mount();
  t.after(restore);
  const filename = "header-only.csv";
  const csv = "单号,活动,时间,角色,来源,证据\n";
  const mapping = { "单号": "case_id", "活动": "activity", "时间": "timestamp", "角色": "role", "来源": "source", "证据": "evidence" };
  enableGrant(doc, filename);
  get(doc, "column-mapping-json").value = JSON.stringify(mapping);
  selectFile(doc, { name: filename, size: Buffer.byteLength(csv), text: csv });
  confirmAndImport(doc);
  ControlledFileReader.instances.at(-1).succeed();
  await waitFor(() => control.getState().has_analysis, "mapped rejected analysis");
  assert.equal(get(doc, "results").hidden, true);
  assert.equal(get(doc, "column-mapping-audit").children.length, 0);
  assert.doesNotMatch(descendantText(get(doc, "results")), /列映射摘要|source_header_sha256/);
});

test("a rejected second import clears all prior result text but retains its analysis object", async (t) => {
  const { doc, control, restore } = mount();
  t.after(restore);
  const positiveName = "01_positive.csv";
  const rejectedName = "02_missing_column.csv";
  const positive = fs.readFileSync(path.join(inputs, positiveName), "utf8");
  const rejected = fs.readFileSync(path.join(inputs, rejectedName), "utf8");
  enableGrant(doc, `${positiveName}\n${rejectedName}`);

  selectFile(doc, { name: positiveName, size: Buffer.byteLength(positive), text: positive });
  confirmAndImport(doc);
  ControlledFileReader.instances.at(-1).succeed();
  await waitFor(() => control.getState().has_analysis && !get(doc, "results").hidden, "positive import");
  assert.match(descendantText(get(doc, "results")), /SYN-QR-001/);

  selectFile(doc, { name: rejectedName, size: Buffer.byteLength(rejected), text: rejected });
  confirmAndImport(doc);
  ControlledFileReader.instances.at(-1).succeed();
  await waitFor(() => get(doc, "error-box").textContent.length > 0, "rejected import");
  assert.equal(get(doc, "results").hidden, true);
  assert.match(get(doc, "error-box").textContent, /case_id/);
  assert.equal(control.getState().has_analysis, true);
  const hiddenText = descendantText(get(doc, "results"));
  for (const stale of ["SYN-QR-001", "SYN-EV-01", "SYN-EV-02", "SYN-EV-03"]) {
    assert.doesNotMatch(hiddenText, new RegExp(stale));
  }
});

test("clearSession resets new inputs and local-export buttons keep their frozen ancestry", () => {
  const { doc, restore } = mount();
  try {
    get(doc, "declared-required-activities").value = "review_started";
    get(doc, "process-population").value = "12";
    get(doc, "column-mapping-json").value = "{}";
    const exportJson = get(doc, "export-json");
    const exportCsv = get(doc, "export-csv");
    const actions = exportJson.parentNode;
    const exportSection = actions.parentNode;
    const boundary = get(doc, "local-export-boundary");
    assert.equal(exportCsv.parentNode, actions);
    assert.equal(exportJson.parentNode.parentNode, exportSection);
    assert.equal(exportCsv.parentNode.parentNode, exportSection);
    assert.equal(boundary.parentNode, exportSection);
    assert.notEqual(boundary.parentNode, actions);
    assert.equal(boundary.textContent, boundaryText);

    get(doc, "clear-session").dispatch("click");
    assert.equal(get(doc, "declared-required-activities").value, "");
    assert.equal(get(doc, "process-population").value, "");
    assert.equal(get(doc, "column-mapping-json").value, "");
    assert.equal(get(doc, "accept-time-alias").checked, false);
    assert.equal(boundary.textContent, boundaryText);
  } finally {
    restore();
  }
});

test("new closure files contain no prohibited browser operations or machine-specific roots", () => {
  const files = ["src/column-mapping.js", "tests/p0-ux-closure.test.js"];
  const prohibited = [
    ["inner", "HTML"].join(""),
    ["insertAdjacent", "HTML"].join(""),
    ["document", ".write"].join(""),
    ["document", ".cookie"].join(""),
    ["local", "Storage"].join(""),
    ["session", "Storage"].join(""),
    ["indexed", "DB"].join(""),
    ["service", "Worker"].join(""),
    ["XMLHttp", "Request"].join(""),
    ["Web", "Socket"].join(""),
    ["send", "Beacon"].join(""),
    ["fet", "ch("].join(""),
    ["ev", "al("].join(""),
    ["new Fun", "ction"].join(""),
    ["@im", "port"].join(""),
    ["/work", "space/"].join(""),
    ["/Us", "ers/"].join(""),
    ["/home/", "box/"].join(""),
  ];
  for (const file of files) {
    const source = fs.readFileSync(path.join(root, file), "utf8");
    for (const token of prohibited) assert.equal(source.includes(token), false, `${file} contains a prohibited token`);
  }
  const mappingSource = fs.readFileSync(path.join(root, "src/column-mapping.js"), "utf8");
  for (const forbiddenCall of [
    ["buildQualityReport", "FromText"].join(""),
    ["buildEvidenceDrilldown", "FromReport"].join(""),
    ["analyze", "Text"].join(""),
  ]) assert.equal(mappingSource.includes(forbiddenCall), false);
});
