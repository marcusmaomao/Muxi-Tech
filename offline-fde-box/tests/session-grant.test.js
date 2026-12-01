import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as ui from "../src/ui.js";
import { analyzeCsvText } from "../src/engine.js";
import { buildQualityReportFromText } from "../src/quality-report.js";
import { buildRecommendationCardsFromReport } from "../src/recommendation-cards.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sampleCsv = fs.readFileSync(path.join(root, "samples/synthetic-quotation-events.csv"), "utf8");
const qualityFixtures = path.join(root, "samples", "FM-CB1-P0-QR01_fixtures", "inputs");

function plain(value) {
  return JSON.parse(JSON.stringify(value));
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
    else if (name === "class") {
      this.classList.names = new Set(text.split(/\s+/).filter(Boolean));
    } else if (name === "value") this.value = text;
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
  static reads = 0;

  constructor() {
    this.listeners = new Map();
    this.result = null;
    this.error = null;
    this.aborted = false;
    ControlledFileReader.instances.push(this);
  }

  addEventListener(type, listener) { this.listeners.set(type, listener); }
  readAsArrayBuffer(file) {
    ControlledFileReader.reads += 1;
    this.file = file;
  }
  abort() { this.aborted = true; }
  succeed(text = this.file.text) {
    this.result = new TextEncoder().encode(text).buffer;
    this.listeners.get("load")?.();
  }
  fail(message = "旧读取失败") {
    this.error = new Error(message);
    this.listeners.get("error")?.();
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
  input.files = file ? [file] : [];
  input.dispatch("change");
}

function confirmAndImport(doc) {
  const rights = get(doc, "confirm-rights");
  rights.checked = true;
  rights.dispatch("change");
  get(doc, "import-button").dispatch("click");
}

function enableGrant(doc, names) {
  get(doc, "session-grant-names").value = names;
  get(doc, "enable-session-grant").dispatch("click");
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(condition, description, timeoutMs = 1000) {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function mount(sampleName = "synthetic-quotation-events.csv") {
  const doc = new FakeDocument();
  const original = globalThis.FileReader;
  ControlledFileReader.instances = [];
  ControlledFileReader.reads = 0;
  globalThis.FileReader = ControlledFileReader;
  const control = ui.mountEvidenceBox(doc, {
    sampleCsv,
    sampleName,
    now: (() => {
      let tick = 0;
      return () => `2026-11-24T00:00:0${++tick}.000Z`;
    })(),
  });
  return {
    doc,
    control,
    restore() {
      if (original === undefined) delete globalThis.FileReader;
      else globalThis.FileReader = original;
    },
  };
}

test("prepared embedded sample exposes its exact name as text without bypassing consent or grant", async (t) => {
  const sampleName = "sample-<img src=x onerror=alert(1)>.csv";
  const { doc, control, restore } = mount(sampleName);
  t.after(restore);

  get(doc, "arm-sample").dispatch("click");

  const expected = `已准备内嵌合成样本：${sampleName}。尚未分析。`;
  assert.equal(get(doc, "choice-line").textContent, expected);
  assert.equal(get(doc, "status-line").textContent, expected);
  assert.equal(doc.body.querySelector("img"), null);
  assert.equal(control.getState().grant, null);
  assert.equal(control.getState().has_pending, true);
  assert.equal(control.getState().has_analysis, false);
  assert.equal(control.getState().content_read_count, 0);
  assert.equal(get(doc, "import-button").disabled, true);

  get(doc, "import-button").dispatch("click");
  await settle();
  assert.equal(control.getState().has_analysis, false);
  assert.equal(control.getState().content_read_count, 0);

  confirmAndImport(doc);
  await settle();
  assert.equal(get(doc, "error-box").textContent, "没有有效的会话文件范围许可，不能读取文件。");
  assert.equal(control.getState().has_analysis, false);
  assert.equal(control.getState().content_read_count, 0);
});

test("session grant parser and state machine enforce exact errors and monotonic ids", () => {
  assert.equal(typeof ui.createSessionGrantGate, "function");
  let tick = 0;
  const gate = ui.createSessionGrantGate({ now: () => `time-${++tick}` });

  assert.deepEqual(plain(gate.checkName("events.csv")), {
    ok: false,
    error: { code: "missing_session_grant", message: "没有有效的会话文件范围许可，不能读取文件。" },
  });
  assert.deepEqual(plain(gate.enable("  \n\t")), {
    ok: false,
    error: { code: "empty_grant_list", message: "允许名单为空，不能启用。" },
  });

  const first = gate.enable(" events.csv \nevents.csv\nFolder/events.csv\nFolder\\events.csv\nExact.CSV");
  assert.equal(first.ok, true);
  assert.deepEqual(first.grant, {
    grant_id: "session-1",
    purpose: "local_offline_synthetic_demo",
    valid_from: "time-1",
    expires_at: null,
    file_sha256: null,
    allowed_names: ["events.csv", "Folder/events.csv", "Folder\\events.csv", "Exact.CSV"],
    status: "active",
    issued_at: "time-1",
    revoked_at: null,
    source_mode: "synthetic_demo",
    revoked: false,
  });
  assert.equal(gate.checkName("events.csv").ok, true);
  assert.equal(gate.checkName("Exact.CSV").ok, true);
  assert.equal(gate.checkName("exact.csv").error.code, "file_not_on_grant_list");
  assert.equal(gate.checkName("Folder/events.csv").error.code, "file_not_on_grant_list");
  assert.equal(gate.checkName("Folder\\events.csv").error.code, "file_not_on_grant_list");

  const beforeUpdate = gate.snapshot();
  const update = gate.updateAllowedNames("other.csv");
  assert.equal(update.ok, false);
  assert.equal(update.error.code, "active_grant_locked");
  assert.deepEqual(gate.snapshot(), beforeUpdate);

  const revoked = gate.revoke();
  assert.equal(revoked.grant.status, "revoked");
  assert.equal(revoked.grant.revoked_at, "time-2");
  assert.deepEqual(plain(gate.checkName("events.csv")), {
    ok: false,
    error: { code: "session_grant_revoked", message: "会话文件范围许可已撤销，不能再读取。" },
  });
  assert.equal(gate.enable("events.csv").error.code, "session_grant_revoked");
  assert.equal(gate.snapshot().grant_id, "session-1");

  gate.clear();
  const second = gate.enable("events.csv");
  assert.equal(second.grant.grant_id, "session-2");
});

test("UI rejects missing, off-list, and revoked grants before any file body read", async (t) => {
  const { doc, control, restore } = mount();
  t.after(restore);
  const file = { name: "events.csv", size: 20, text: "bad" };

  selectFile(doc, file);
  confirmAndImport(doc);
  await settle();
  assert.equal(ControlledFileReader.reads, 0);
  assert.equal(get(doc, "error-box").textContent, "没有有效的会话文件范围许可，不能读取文件。");

  enableGrant(doc, "other.csv");
  confirmAndImport(doc);
  await settle();
  assert.equal(ControlledFileReader.reads, 0);
  assert.equal(get(doc, "error-box").textContent, "所选文件不在当前会话允许名单中。");

  get(doc, "revoke-session-grant").dispatch("click");
  assert.equal(control.getState().has_pending, false);
  selectFile(doc, file);
  confirmAndImport(doc);
  await settle();
  assert.equal(ControlledFileReader.reads, 0);
  assert.equal(get(doc, "error-box").textContent, "会话文件范围许可已撤销，不能再读取。");
  assert.equal(control.getState().content_read_count, 0);
});

test("UI locks active names and gates both local files and the embedded sample", async (t) => {
  const { doc, control, restore } = mount();
  t.after(restore);
  const names = get(doc, "session-grant-names");

  enableGrant(doc, "events.csv");
  assert.equal(names.disabled, true);
  names.value = "other.csv";
  get(doc, "enable-session-grant").dispatch("click");
  assert.deepEqual(control.getState().grant.allowed_names, ["events.csv"]);

  const csv = "case_id,activity,timestamp,role,source,evidence_id\nC,inquiry_received,2026-01-01T00:00:00Z,r,s,E\n";
  selectFile(doc, { name: "events.csv", size: Buffer.byteLength(csv), text: csv });
  confirmAndImport(doc);
  assert.equal(ControlledFileReader.reads, 1);
  ControlledFileReader.instances[0].succeed();
  await waitFor(() => control.getState().has_analysis, "local analysis");
  assert.equal(control.getState().has_analysis, true, JSON.stringify({
    state: control.getState(),
    error: get(doc, "error-box").textContent,
    status: get(doc, "status-line").textContent,
  }));
  assert.deepEqual(plain(control.getState().analysis), plain(analyzeCsvText(csv)));
  assert.equal(get(doc, "export-json").disabled, false);

  get(doc, "clear-session").dispatch("click");
  enableGrant(doc, "events.csv");
  assert.equal(control.getState().grant.grant_id, "session-2");
  get(doc, "arm-sample").dispatch("click");
  confirmAndImport(doc);
  await settle();
  assert.equal(get(doc, "error-box").textContent, "所选文件不在当前会话允许名单中。");
  assert.equal(control.getState().content_read_count, 1);

  get(doc, "clear-session").dispatch("click");
  enableGrant(doc, "synthetic-quotation-events.csv");
  get(doc, "arm-sample").dispatch("click");
  confirmAndImport(doc);
  await waitFor(() => control.getState().has_analysis, "embedded sample analysis");
  assert.equal(control.getState().has_analysis, true);
  assert.deepEqual(plain(control.getState().analysis), plain(analyzeCsvText(sampleCsv)));
  assert.equal(control.getState().content_read_count, 2);
});

test("new import disables old exports and stale success or failure cannot restore results", async (t) => {
  const { doc, control, restore } = mount();
  t.after(restore);
  enableGrant(doc, "synthetic-quotation-events.csv\na.csv\nb.csv\nc.csv");
  get(doc, "arm-sample").dispatch("click");
  confirmAndImport(doc);
  await waitFor(() => control.getState().has_analysis, "initial embedded sample analysis");
  assert.equal(get(doc, "export-json").disabled, false);

  selectFile(doc, { name: "a.csv", size: 10, text: "bad" });
  confirmAndImport(doc);
  const staleSuccess = ControlledFileReader.instances.at(-1);
  assert.equal(get(doc, "export-json").disabled, true);
  assert.equal(control.getState().has_analysis, false);
  selectFile(doc, { name: "b.csv", size: 10, text: "bad" });
  assert.equal(staleSuccess.aborted, true);
  const statusAfterSelection = get(doc, "status-line").textContent;
  staleSuccess.succeed();
  await settle();
  assert.equal(control.getState().has_analysis, false);
  assert.equal(get(doc, "status-line").textContent, statusAfterSelection);

  confirmAndImport(doc);
  const staleFailure = ControlledFileReader.instances.at(-1);
  get(doc, "revoke-session-grant").dispatch("click");
  assert.equal(staleFailure.aborted, true);
  assert.equal(control.getState().has_pending, false);
  assert.equal(get(doc, "confirm-rights").checked, false);
  assert.equal(get(doc, "import-button").disabled, true);
  const statusAfterRevoke = get(doc, "status-line").textContent;
  staleFailure.fail();
  await settle();
  assert.equal(control.getState().has_analysis, false);
  assert.equal(get(doc, "error-box").textContent, "");
  assert.equal(get(doc, "status-line").textContent, statusAfterRevoke);
  const countAfterRevoke = control.getState().content_read_count;
  selectFile(doc, { name: "b.csv", size: 10, text: "bad" });
  confirmAndImport(doc);
  await settle();
  assert.equal(control.getState().content_read_count, countAfterRevoke);

  get(doc, "clear-session").dispatch("click");
  enableGrant(doc, "c.csv");
  selectFile(doc, { name: "c.csv", size: 10, text: "bad" });
  confirmAndImport(doc);
  const staleAfterClear = ControlledFileReader.instances.at(-1);
  get(doc, "clear-session").dispatch("click");
  assert.equal(staleAfterClear.aborted, true);
  const statusAfterClear = get(doc, "status-line").textContent;
  staleAfterClear.fail();
  await settle();
  assert.equal(control.getState().has_analysis, false);
  assert.equal(get(doc, "error-box").textContent, "");
  assert.equal(get(doc, "status-line").textContent, statusAfterClear);
  assert.deepEqual(control.getState().derived_references, {
    observed_nodes: 0,
    proposal_nodes: 0,
    has_progress: false,
  });
});

test("successful authorized import renders the matching quality report and clearing removes it", async (t) => {
  const { doc, control, restore } = mount();
  t.after(restore);
  const filename = "alias-events.csv";
  const csv = "case_id,activity,time,role,source,evidence_id\nC,inquiry_received,2026-01-01T00:00:00Z,r,s,E\n";

  enableGrant(doc, filename);
  selectFile(doc, { name: filename, size: Buffer.byteLength(csv), text: csv });
  get(doc, "accept-time-alias").checked = true;
  confirmAndImport(doc);
  ControlledFileReader.instances.at(-1).succeed();
  await waitFor(() => control.getState().has_analysis, "quality report import analysis");

  const expected = await buildQualityReportFromText(csv, {
    filename,
    acceptTimeAlias: true,
  });
  const results = get(doc, "results");
  const qualityReport = get(doc, "quality-report");
  assert.equal(results.hidden, false);
  assert.equal(results.querySelector("#quality-report"), qualityReport);
  assert.equal(qualityReport.parentNode, results);
  assert.equal(qualityReport.querySelector("h2").textContent, "质量报告");
  const rendered = qualityReport.querySelector("pre").textContent;
  assert.equal(rendered, [
    ["report_id", expected.report_id],
    ["input.filename", expected.input.filename],
    ["input.accept_time_alias", expected.input.accept_time_alias],
    ["counts.submitted_row_count", expected.counts.submitted_row_count],
    ["counts.determined_process_count", expected.counts.determined_process_count],
    ["counts.rejected_or_isolated_count", expected.counts.rejected_or_isolated_count],
    ["counts.file_rejected", expected.counts.file_rejected],
    ["missing_fields.rate", expected.missing_fields.rate],
    ["coverage.coverage_rate", expected.coverage.coverage_rate],
    ["coverage.coverage_rate_reason", expected.coverage.coverage_rate_reason],
    ["reconstruction.cannot_reconstruct_complete_process", expected.reconstruction.cannot_reconstruct_complete_process],
    ["reconstruction.workflow_completeness_claim", expected.reconstruction.workflow_completeness_claim],
    ["elapsed_claim.labor_hours", expected.elapsed_claim.labor_hours],
    ["elapsed_claim.benefit", expected.elapsed_claim.benefit],
  ].map(([key, value]) => `${key}: ${String(value)}`).join("\n"));
  assert.equal(get(doc, "report-preview").hidden, true);
  assert.equal(get(doc, "report-preview").textContent, "");

  const drilldown = get(doc, "evidence-drilldown");
  assert.equal(qualityReport.querySelector("#evidence-drilldown"), drilldown);
  assert.equal(drilldown.parentNode, qualityReport);
  const rejectionSummary = get(doc, "evidence-drilldown-rejection");
  assert.match(rejectionSummary.textContent, /提交：1；确定：1；拒收或隔离：0；重复：0；缺字段率：0\/1/);
  rejectionSummary.dispatch("click");
  const rejectionDetailText = descendantText(get(doc, "evidence-drilldown-detail"));
  assert.match(rejectionDetailText, /被拒或隔离行未进入确定流程/);
  assert.doesNotMatch(rejectionDetailText, /record_index:/);
  const drilldownCases = get(doc, "evidence-drilldown-case-list");
  assert.equal(drilldownCases.children.length, 1);
  assert.match(drilldownCases.children[0].textContent, /C/);
  drilldownCases.children[0].dispatch("click");
  const drilldownDetail = get(doc, "evidence-drilldown-detail");
  const detailText = descendantText(drilldownDetail);
  for (const expectedText of [
    "record_index: 1",
    "case_id: C",
    "activity: inquiry_received",
    "timestamp: 2026-01-01T00:00:00Z",
    "role: r",
    "source: s",
    "evidence: E",
  ]) {
    assert.match(detailText, new RegExp(expectedText));
  }
  assert.match(get(doc, "evidence-drilldown-status").textContent, /无法重建完整流程/);

  get(doc, "clear-session").dispatch("click");
  assert.equal(results.hidden, true);
  assert.equal(qualityReport.children.length, 0);
  assert.equal(qualityReport.querySelector("pre"), null);
  assert.equal(doc.getElementById("evidence-drilldown"), null);
});

test("positive import renders and clears the independent evidenced bottleneck section", async (t) => {
  const { doc, control, restore } = mount();
  t.after(restore);
  const filename = "01_positive.csv";
  const csv = fs.readFileSync(path.join(qualityFixtures, filename), "utf8");

  enableGrant(doc, filename);
  selectFile(doc, { name: filename, size: Buffer.byteLength(csv), text: csv });
  confirmAndImport(doc);
  ControlledFileReader.instances.at(-1).succeed();
  await waitFor(() => control.getState().has_analysis, "evidenced bottleneck analysis");

  const results = get(doc, "results");
  const qualityReport = get(doc, "quality-report");
  const evidencedBottleneck = get(doc, "evidence-bottleneck");
  assert.equal(results.hidden, false);
  assert.equal(evidencedBottleneck.parentNode, results);
  assert.equal(qualityReport.parentNode, results);
  assert.equal(results.children.indexOf(evidencedBottleneck), results.children.indexOf(qualityReport) + 1);
  assert.notEqual(evidencedBottleneck, get(doc, "bottleneck"));
  assert.equal(get(doc, "bottleneck").parentNode === evidencedBottleneck, false);

  const statusText = descendantText(get(doc, "evidence-bottleneck-status"));
  assert.match(statusText, /仅报自然时长，未扣除休假\/班次，非人工工时/);
  assert.match(statusText, /不能把两个时间戳之差等同于人工工时/);
  assert.match(statusText, /本分布为描述性统计，不构成因果结论/);
  const intervalText = descendantText(get(doc, "evidence-bottleneck-intervals"));
  assert.match(intervalText, /1800000/);
  assert.match(intervalText, /15000000/);
  assert.match(intervalText, /case_id: SYN-QR-001/);
  const gapText = descendantText(get(doc, "evidence-bottleneck-gaps"));
  assert.match(gapText, /样本数不足，限制提示：不得外推/);

  get(doc, "clear-session").dispatch("click");
  assert.equal(results.hidden, true);
  assert.equal(evidencedBottleneck.children.length, 0);
  assert.doesNotMatch(descendantText(evidencedBottleneck), /1800000|15000000|SYN-QR-001/);
  assert.equal(qualityReport.children.length, 0);
  assert.equal(doc.getElementById("evidence-drilldown"), null);
});

test("positive import renders and clears recommendation cards after evidenced bottlenecks", async (t) => {
  const { doc, control, restore } = mount();
  t.after(restore);
  const filename = "01_positive.csv";
  const csv = fs.readFileSync(path.join(qualityFixtures, filename), "utf8");

  enableGrant(doc, filename);
  selectFile(doc, { name: filename, size: Buffer.byteLength(csv), text: csv });
  confirmAndImport(doc);
  ControlledFileReader.instances.at(-1).succeed();
  await waitFor(() => control.getState().has_analysis, "recommendation cards analysis");

  const report = await buildQualityReportFromText(csv, { filename, acceptTimeAlias: false });
  const expected = buildRecommendationCardsFromReport(report);
  const results = get(doc, "results");
  const qualityReport = get(doc, "quality-report");
  const evidencedBottleneck = get(doc, "evidence-bottleneck");
  const recommendationCards = get(doc, "recommendation-cards");
  const exportSection = get(doc, "export-json").parentNode.parentNode;
  assert.equal(results.hidden, false);
  assert.equal(recommendationCards.parentNode, results);
  assert.equal(
    results.children.indexOf(recommendationCards),
    results.children.indexOf(evidencedBottleneck) + 1,
  );
  assert.ok(results.children.indexOf(recommendationCards) < results.children.indexOf(exportSection));

  const statusText = descendantText(get(doc, "recommendation-cards-status"));
  assert.match(statusText, /待人审草案 \/ 未批准/);
  assert.match(statusText, /无因果证据，不承诺可节省工时或成本/);
  assert.match(statusText, /批准前只显示草案，不调用系统工具/);
  assert.match(statusText, /未应用客户约束/);
  assert.match(statusText, /未应用现行规则/);
  const listText = descendantText(get(doc, "recommendation-cards-list"));
  assert.match(listText, /待访谈问题卡 \/ 资料不足/);
  assert.match(listText, /case_id: SYN-QR-001/);
  assert.match(listText, /elapsed_ms: 1800000/);
  assert.match(listText, /elapsed_ms: 15000000/);
  for (const evidence of expected.cards.flatMap((card) => card.evidence)) {
    assert.match(listText, new RegExp(`case_id: ${evidence.case_id}`));
    assert.match(listText, new RegExp(`from_record_index: ${evidence.from_record_index}`));
    assert.match(listText, new RegExp(`to_record_index: ${evidence.to_record_index}`));
    assert.match(listText, new RegExp(`from_evidence: ${evidence.from_evidence}`));
    assert.match(listText, new RegExp(`to_evidence: ${evidence.to_evidence}`));
    assert.match(listText, new RegExp(`elapsed_ms: ${evidence.elapsed_ms}`));
  }
  assert.equal(qualityReport.querySelector("pre").textContent.split("\n").length, 14);
  assert.ok(get(doc, "evidence-bottleneck"));

  get(doc, "clear-session").dispatch("click");
  assert.equal(results.hidden, true);
  assert.equal(recommendationCards.children.length, 0);
  assert.doesNotMatch(descendantText(recommendationCards), /1800000|15000000|SYN-QR-001/);
  assert.equal(evidencedBottleneck.children.length, 0);
  assert.equal(qualityReport.children.length, 0);
});

test("quality report drilldown marks simultaneous events as partial order without invented edges", async (t) => {
  const { doc, control, restore } = mount();
  t.after(restore);
  const filename = "05_simultaneous.csv";
  const csv = fs.readFileSync(path.join(qualityFixtures, filename), "utf8");

  enableGrant(doc, filename);
  selectFile(doc, { name: filename, size: Buffer.byteLength(csv), text: csv });
  confirmAndImport(doc);
  ControlledFileReader.instances.at(-1).succeed();
  await waitFor(() => control.getState().has_analysis, "simultaneous quality report analysis");

  const drilldownCases = get(doc, "evidence-drilldown-case-list");
  assert.equal(drilldownCases.children.length, 1);
  assert.match(drilldownCases.children[0].textContent, /SYN-QR-005/);
  drilldownCases.children[0].dispatch("click");

  const statusText = get(doc, "evidence-drilldown-status").textContent;
  assert.match(statusText, /无法重建完整流程/);
  assert.match(statusText, /部分有序 \/ 同刻并发/);
  const detailText = descendantText(get(doc, "evidence-drilldown-detail"));
  assert.match(detailText, /并发组（1）/);
  assert.match(detailText, /record_indexes: 1, 2/);
  assert.match(detailText, /边（0）/);
  assert.doesNotMatch(detailText, /from_record_index:/);
  assert.doesNotMatch(detailText, /然后|下一步/);
});

test("quality report drilldown labels a single determined event as unable to reconstruct", async (t) => {
  const { doc, control, restore } = mount();
  t.after(restore);
  const filename = "03_empty_critical.csv";
  const csv = fs.readFileSync(path.join(qualityFixtures, filename), "utf8");

  enableGrant(doc, filename);
  selectFile(doc, { name: filename, size: Buffer.byteLength(csv), text: csv });
  confirmAndImport(doc);
  ControlledFileReader.instances.at(-1).succeed();
  await waitFor(() => control.getState().has_analysis, "single-event quality report analysis");

  assert.match(get(doc, "evidence-drilldown-status").textContent, /无法重建完整流程/);
  const drilldownCases = get(doc, "evidence-drilldown-case-list");
  assert.equal(drilldownCases.children.length, 1);
  drilldownCases.children[0].dispatch("click");
  assert.match(get(doc, "evidence-drilldown-status").textContent, /无法重建完整流程/);
  assert.match(descendantText(get(doc, "evidence-drilldown-detail")), /边（0）/);
});

test("successful import mounts the default-denied controlled export after local export and clearing removes it", async (t) => {
  const { doc, control, restore } = mount();
  t.after(restore);
  const initialControlledExport = get(doc, "controlled-export");
  assert.equal(get(doc, "controlled-export-status").parentNode, initialControlledExport);
  assert.equal(get(doc, "controlled-export-preview").parentNode, initialControlledExport);
  assert.equal(get(doc, "controlled-export-gate").parentNode, initialControlledExport);
  const filename = "01_positive.csv";
  const csv = fs.readFileSync(path.join(qualityFixtures, filename), "utf8");

  enableGrant(doc, filename);
  selectFile(doc, { name: filename, size: Buffer.byteLength(csv), text: csv });
  confirmAndImport(doc);
  ControlledFileReader.instances.at(-1).succeed();
  await waitFor(() => control.getState().has_analysis, "controlled export analysis");

  const results = get(doc, "results");
  const recommendationCards = get(doc, "recommendation-cards");
  const exportSection = get(doc, "export-json").parentNode.parentNode;
  const controlledExport = get(doc, "controlled-export");
  assert.equal(controlledExport.parentNode, results);
  assert.ok(results.children.indexOf(recommendationCards) < results.children.indexOf(exportSection));
  assert.ok(results.children.indexOf(exportSection) < results.children.indexOf(controlledExport));
  assert.equal(get(doc, "export-json").parentNode.parentNode, exportSection);
  assert.equal(exportSection.querySelector("#report-preview"), get(doc, "report-preview"));

  const statusText = descendantText(get(doc, "controlled-export-status"));
  const previewText = descendantText(get(doc, "controlled-export-preview"));
  const gateText = descendantText(get(doc, "controlled-export-gate"));
  assert.match(statusText, /package_hash: [0-9a-f]{64}/);
  assert.match(previewText, /quality_report_summary/);
  assert.match(gateText, /拒绝|export_forbidden|approval_missing/);
  assert.match(gateText, /无法技术保证已离箱副本远程擦除/);
  assert.doesNotMatch(gateText, /已放行|exported\s*===\s*true/);

  get(doc, "clear-session").dispatch("click");
  assert.equal(results.hidden, true);
  assert.equal(controlledExport.children.length, 0);
  const clearedText = descendantText(controlledExport);
  assert.doesNotMatch(clearedText, /package_hash|quality_report_summary|无法技术保证已离箱副本远程擦除|SYN-QR-001/);
});

test("rejected analysis preserves the existing error and never renders controlled export release state", async (t) => {
  const { doc, control, restore } = mount();
  t.after(restore);
  const filename = "invalid.csv";
  const csv = "not,a,valid,event,file\n";
  const expectedError = analyzeCsvText(csv).errors.map((item) => item.message).join("\n");

  enableGrant(doc, filename);
  selectFile(doc, { name: filename, size: Buffer.byteLength(csv), text: csv });
  confirmAndImport(doc);
  ControlledFileReader.instances.at(-1).succeed();
  await waitFor(() => control.getState().has_analysis, "rejected controlled export analysis");

  assert.equal(get(doc, "results").hidden, true);
  assert.equal(get(doc, "error-box").textContent, expectedError);
  const controlledExport = get(doc, "controlled-export");
  assert.equal(controlledExport.children.length, 0);
  assert.doesNotMatch(descendantText(controlledExport), /已放行|exported\s*===\s*true/);
});

test("local export keeps its button ancestry and states the controlled-export boundary", (t) => {
  const { doc, restore } = mount();
  t.after(restore);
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
  assert.equal(boundary.textContent, "仅本机工作副本，不等于已批准外传（受控外传请见 07 受控导出）");
  assert.equal(exportJson.textContent, "下载 JSON 报告");
  assert.equal(exportCsv.textContent, "下载消毒后的 CSV");
});

test("quote draft remains a visible sibling across sample, clear, and rejected import", async (t) => {
  const { doc, control, restore } = mount();
  t.after(restore);
  const results = get(doc, "results");
  const quoteDraft = get(doc, "quote-draft");
  const future = get(doc, "future-section");
  const sampleButton = get(doc, "quote-draft-prd-sample");
  const blockButton = get(doc, "quote-draft-block-examples");
  const output = get(doc, "quote-draft-output");
  const preview = get(doc, "quote-draft-preview");
  const siblings = results.parentNode.children;

  assert.equal(results.hidden, true);
  assert.equal(quoteDraft.hidden, false);
  assert.notEqual(quoteDraft.parentNode, results);
  assert.ok(siblings.indexOf(results) < siblings.indexOf(quoteDraft));
  assert.ok(siblings.indexOf(quoteDraft) < siblings.indexOf(future));
  assert.match(descendantText(quoteDraft), /08  确定性报价草稿/);
  assert.ok(sampleButton);
  assert.ok(blockButton);

  sampleButton.dispatch("click");
  assert.match(descendantText(output), /12107\.95/);
  const exportSection = get(doc, "export-json").parentNode.parentNode;
  const controlledExport = get(doc, "controlled-export");
  assert.equal(get(doc, "export-csv").parentNode.parentNode, exportSection);
  assert.equal(controlledExport.parentNode, results);

  control.clearSession();
  assert.match(output.textContent, /尚未验算/);
  assert.doesNotMatch(descendantText(output), /12107\.95/);
  assert.equal(preview.textContent, "");
  assert.equal(quoteDraft.hidden, false);
  assert.ok(get(doc, "quote-draft-prd-sample"));
  assert.ok(get(doc, "quote-draft-block-examples"));

  const filename = "invalid.csv";
  const csv = "not,a,valid,event,file\n";
  enableGrant(doc, filename);
  selectFile(doc, { name: filename, size: Buffer.byteLength(csv), text: csv });
  confirmAndImport(doc);
  ControlledFileReader.instances.at(-1).succeed();
  await waitFor(() => control.getState().has_analysis, "rejected quote draft sibling analysis");

  assert.equal(results.hidden, true);
  assert.equal(controlledExport.children.length, 0);
  assert.equal(quoteDraft.hidden, false);
  assert.ok(get(doc, "quote-draft-prd-sample"));
  assert.ok(get(doc, "quote-draft-block-examples"));
});
