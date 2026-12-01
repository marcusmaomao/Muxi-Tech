import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { buildHtml } from "../scripts/build-html.mjs";
import { buildEvidenceDrilldownFromReport } from "../src/evidence-drilldown.js";
import { buildQualityReportFromText } from "../src/quality-report.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = path.join(root, "samples", "FM-CB1-P0-QR01_fixtures");
const rejectionNote = "被拒或隔离行未进入确定流程；质量报告确定字段不含这些行的逐行证据清单。";

async function reportsByExpectedName() {
  const manifest = JSON.parse(fs.readFileSync(path.join(fixtures, "manifest.json"), "utf8"));
  const reports = new Map();
  for (const job of manifest.jobs) {
    const inputText = fs.readFileSync(path.join(fixtures, "inputs", job.input), "utf8");
    const expected = JSON.parse(
      fs.readFileSync(path.join(fixtures, "expected", job.expected), "utf8"),
    );
    const report = await buildQualityReportFromText(inputText, {
      filename: job.input,
      acceptTimeAlias: job.accept_time_alias,
      declared_required_activities: job.declared_required_activities,
      process_population: job.process_population,
    });
    assert.deepStrictEqual(report, expected, job.expected);
    reports.set(job.expected, report);
  }
  return reports;
}

function assertStepMatchesNode(step, node) {
  for (const field of [
    "record_index",
    "case_id",
    "activity",
    "timestamp",
    "role",
    "source",
    "evidence",
  ]) {
    assert.equal(step[field], node[field], `${field} must come from the report node`);
  }
}

test("drilldown deterministically maps all nine frozen report jobs without mutating reports", async () => {
  const reports = await reportsByExpectedName();

  for (const [name, report] of reports) {
    const before = JSON.parse(JSON.stringify(report));
    const first = buildEvidenceDrilldownFromReport(report);
    const second = buildEvidenceDrilldownFromReport(report);

    assert.deepStrictEqual(first, second, `${name} must be deterministic`);
    assert.deepStrictEqual(report, before, `${name} input report must stay unchanged`);
    assert.equal(first.report_id, report.report_id, name);
    assert.equal(first.file_rejected, report.counts.file_rejected, name);
    assert.deepStrictEqual(first.file_error, report.file_error ?? null, name);
    assert.equal(
      first.cannot_reconstruct_complete_process,
      report.reconstruction.cannot_reconstruct_complete_process,
      name,
    );
    assert.equal(first.workflow_completeness_claim, "not_claimed", name);
    assert.deepStrictEqual(first.invented_nodes, [], name);
    assert.deepStrictEqual(first.rejection_summary, {
      submitted_row_count: report.counts.submitted_row_count,
      determined_process_count: report.counts.determined_process_count,
      rejected_or_isolated_count: report.counts.rejected_or_isolated_count,
      duplicate_row_count: report.counts.duplicate_row_count,
      missing_fields_rate: report.missing_fields.rate,
      note: rejectionNote,
    }, name);
    assert.equal(first.cases.length, report.cases.length, name);
    assert.equal(JSON.stringify(first).includes("完整流程已重建"), false, name);
    assert.equal(JSON.stringify(first).includes("已重建完整工作流"), false, name);

    for (const [caseIndex, caseItem] of first.cases.entries()) {
      const reportCase = report.cases[caseIndex];
      assert.equal(caseItem.case_id, reportCase.case_id, name);
      assert.equal(caseItem.determined_event_count, reportCase.determined_event_count, name);
      assert.equal(caseItem.reconstruction_status, reportCase.reconstruction_status, name);
      assert.equal(caseItem.simultaneous_timestamps, reportCase.simultaneous_timestamps, name);
      assert.deepStrictEqual(caseItem.missing_declared_activities, reportCase.missing_declared_activities, name);
      assert.deepStrictEqual(caseItem.invented_nodes, [], name);
      assert.deepStrictEqual(caseItem.edges, reportCase.edges, name);
      assert.equal(caseItem.concurrent_groups.length > 0, caseItem.simultaneous_timestamps, name);

      const reportNodes = report.nodes.filter((node) => node.case_id === caseItem.case_id);
      assert.equal(caseItem.steps.length, reportNodes.length, name);
      caseItem.steps.forEach((step, index) => assertStepMatchesNode(step, reportNodes[index]));
    }
  }
});

test("drilldown preserves positive, duplicate, partial-order, missing-event, and rejected semantics", async () => {
  const reports = await reportsByExpectedName();
  for (const name of [
    "01_positive.csv.json",
    "01_positive.jsonl.json",
    "07_time_alias_opt_in.on.json",
  ]) {
    const report = reports.get(name);
    const result = buildEvidenceDrilldownFromReport(report);
    assert.equal(result.display_complete_process, null, name);
    assert.equal(result.cases.length, 1, name);
    const caseItem = result.cases[0];
    assert.equal(caseItem.case_id, "SYN-QR-001", name);
    assert.equal(caseItem.determined_event_count, 3, name);
    assert.equal(caseItem.steps.length, 3, name);
    assert.equal(caseItem.edges.length, 2, name);
    assert.equal(caseItem.display_status, "已按声明序列重建部分轨迹（不宣称完整工作流）", name);
    assert.equal(caseItem.order_kind, "declared_sequence", name);
    assert.equal(caseItem.display_order_label, null, name);
    assert.deepStrictEqual(caseItem.concurrent_groups, [], name);
    for (const [index, edge] of caseItem.edges.entries()) {
      assert.equal(edge.from_record_index, report.cases[0].edges[index].from_record_index, name);
      assert.equal(edge.to_record_index, report.cases[0].edges[index].to_record_index, name);
      assert.equal(edge.from_evidence, report.cases[0].edges[index].from_evidence, name);
      assert.equal(edge.to_evidence, report.cases[0].edges[index].to_evidence, name);
      assert.equal(edge.elapsed_kind, "natural_elapsed", name);
      assert.equal(edge.not_labor_hours, true, name);
      assert.equal(edge.not_benefit, true, name);
    }
  }

  const emptyCritical = buildEvidenceDrilldownFromReport(reports.get("03_empty_critical.csv.json"));
  assert.equal(emptyCritical.display_complete_process, "无法重建完整流程");
  assert.equal(emptyCritical.rejection_summary.missing_fields_rate, "3/4");
  assert.equal(emptyCritical.cases[0].display_status, "无法重建完整流程");
  assert.deepStrictEqual(emptyCritical.cases[0].edges, []);

  const duplicates = buildEvidenceDrilldownFromReport(reports.get("04_duplicates.csv.json"));
  assert.equal(duplicates.rejection_summary.duplicate_row_count, 1);
  assert.deepStrictEqual(duplicates.cases[0].steps.map((step) => step.record_index), [1, 3]);
  assert.deepStrictEqual(
    duplicates.cases[0].edges.map((edge) => [edge.from_record_index, edge.to_record_index]),
    [[1, 3]],
  );

  const simultaneous = buildEvidenceDrilldownFromReport(reports.get("05_simultaneous.csv.json"));
  const simultaneousCase = simultaneous.cases[0];
  assert.equal(simultaneous.display_complete_process, "无法重建完整流程");
  assert.equal(simultaneousCase.display_status, "无法重建完整流程");
  assert.equal(simultaneousCase.order_kind, "partial_order");
  assert.equal(simultaneousCase.display_order_label, "部分有序 / 同刻并发");
  assert.equal(simultaneousCase.edges.length, 0);
  assert.equal(simultaneousCase.concurrent_groups.length, 1);
  assert.equal(simultaneousCase.concurrent_groups[0].record_indexes.length >= 2, true);
  assert.deepStrictEqual(simultaneousCase.concurrent_groups[0], {
    timestamp: "2026-11-16T10:00:00+08:00",
    record_indexes: [1, 2],
    activities: ["note_a", "note_b"],
    evidence: ["SYN-EV-51", "SYN-EV-52"],
  });
  assert.deepStrictEqual(simultaneousCase.steps.map((step) => step.concurrent_with), [[2], [1]]);

  const missingEvent = buildEvidenceDrilldownFromReport(reports.get("06_missing_key_event.csv.json"));
  assert.equal(missingEvent.display_complete_process, "无法重建完整流程");
  assert.equal(missingEvent.cases[0].display_status, "无法重建完整流程");
  assert.deepStrictEqual(missingEvent.cases[0].missing_declared_activities, ["review_started"]);
  assert.equal(missingEvent.cases[0].steps.some((step) => step.activity === "review_started"), false);
  assert.deepStrictEqual(missingEvent.cases[0].edges, []);

  for (const name of ["02_missing_column.csv.json", "07_time_alias_opt_in.off.json"]) {
    const rejected = buildEvidenceDrilldownFromReport(reports.get(name));
    assert.equal(rejected.file_rejected, true, name);
    assert.equal(rejected.display_complete_process, "无法重建完整流程", name);
    assert.deepStrictEqual(rejected.invented_nodes, [], name);
    assert.deepStrictEqual(rejected.cases, [], name);
  }
});

test("built single page exposes the same positive drilldown as the source module", async () => {
  const html = buildHtml();
  const start = html.indexOf("<script>") + "<script>".length;
  const end = html.indexOf("</script>");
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
  vm.runInContext(html.slice(start, end), sandbox, { filename: "offline-demo.html" });

  assert.equal(typeof sandbox.buildEvidenceDrilldownFromReport, "function");
  const inputText = fs.readFileSync(path.join(fixtures, "inputs/01_positive.csv"), "utf8");
  const report = await buildQualityReportFromText(inputText, {
    filename: "01_positive.csv",
    declared_required_activities: [
      "inquiry_received",
      "review_started",
      "review_completed",
    ],
  });
  const sourceResult = buildEvidenceDrilldownFromReport(report);
  const artifactResult = sandbox.buildEvidenceDrilldownFromReport(report);
  assert.deepStrictEqual(
    JSON.parse(JSON.stringify(artifactResult)),
    JSON.parse(JSON.stringify(sourceResult)),
  );
});
