import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { buildHtml } from "../scripts/build-html.mjs";
import { buildQualityReportFromText } from "../src/quality-report.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = path.resolve(
  root,
  "../..",
  "工程准入/FM-CB1-P0-QR01_fixtures",
);

test("quality report matches all nine frozen fixture jobs", async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(fixtures, "manifest.json"), "utf8"));
  assert.equal(manifest.jobs.length, 9);

  const reports = new Map();
  for (const job of manifest.jobs) {
    const inputText = fs.readFileSync(path.join(fixtures, "inputs", job.input), "utf8");
    const expected = JSON.parse(
      fs.readFileSync(path.join(fixtures, "expected", job.expected), "utf8"),
    );
    const actual = await buildQualityReportFromText(inputText, {
      filename: job.input,
      acceptTimeAlias: job.accept_time_alias,
      declared_required_activities: job.declared_required_activities,
      process_population: job.process_population,
    });

    assert.deepStrictEqual(actual, expected, job.expected);
    assert.equal(actual.coverage.coverage_rate, null, job.expected);
    assert.deepStrictEqual(actual.reconstruction.invented_nodes, [], job.expected);
    assert.equal(actual.elapsed_claim.labor_hours, false, job.expected);
    assert.equal(actual.elapsed_claim.benefit, false, job.expected);
    assert.equal(actual.reconstruction.workflow_completeness_claim, "not_claimed", job.expected);
    reports.set(job.expected, actual);
  }

  assert.equal(reports.get("05_simultaneous.csv.json").edges.length, 0);
  assert.equal(
    reports.get("06_missing_key_event.csv.json").nodes.some(
      (node) => node.activity === "review_started",
    ),
    false,
  );
  assert.equal(
    reports.get("07_time_alias_opt_in.off.json").file_error.column,
    "timestamp",
  );
});

test("time alias remains disabled unless acceptTimeAlias is strictly true", async () => {
  const inputText = fs.readFileSync(
    path.join(fixtures, "inputs/07_time_alias_opt_in.csv"),
    "utf8",
  );
  const report = await buildQualityReportFromText(inputText, {
    filename: "07_time_alias_opt_in.csv",
    acceptTimeAlias: 1,
    declared_required_activities: [
      "inquiry_received",
      "review_started",
      "review_completed",
    ],
  });

  assert.equal(report.counts.file_rejected, true);
  assert.equal(report.file_error.column, "timestamp");
});

test("known process population preserves the complete coverage field shape", async () => {
  const inputText = fs.readFileSync(path.join(fixtures, "inputs/01_positive.csv"), "utf8");
  const report = await buildQualityReportFromText(inputText, {
    filename: "01_positive.csv",
    declared_required_activities: [
      "inquiry_received",
      "review_started",
      "review_completed",
    ],
    process_population: 10,
  });

  assert.equal(Object.hasOwn(report.coverage, "coverage_rate_reason"), true);
  assert.equal(report.coverage.coverage_rate_reason, null);
});

test("built single page exposes the same quality report with WebCrypto hashing", async () => {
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

  assert.equal(typeof sandbox.buildQualityReportFromText, "function");
  const inputText = fs.readFileSync(path.join(fixtures, "inputs/01_positive.csv"), "utf8");
  const expected = JSON.parse(
    fs.readFileSync(path.join(fixtures, "expected/01_positive.csv.json"), "utf8"),
  );
  const actual = await sandbox.buildQualityReportFromText(inputText, {
    filename: "01_positive.csv",
    declared_required_activities: [
      "inquiry_received",
      "review_started",
      "review_completed",
    ],
  });

  assert.deepStrictEqual(JSON.parse(JSON.stringify(actual)), expected);
});
