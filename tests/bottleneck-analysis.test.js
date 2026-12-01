import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { buildHtml } from "../scripts/build-html.mjs";
import { buildQualityReportFromText } from "../src/quality-report.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = path.join(root, "samples", "FM-CB1-P0-QR01_fixtures");
const fixtureSha256Entries = [
  ["f06cfa74923a5eeeebabad1440e2e77f44ec7eeadde39e670f2ec1d184a47dae", "expected/01_positive.csv.json"],
  ["8f610026cfc89e58fae769cb9efff4af14b6851d19e6c2d6f5221c95bd0bc682", "expected/01_positive.jsonl.json"],
  ["0e8eab0e229f5d90e0f633872061a0f13ffeeebfdc39a86e8bdacb2b9f8c343a", "expected/02_missing_column.csv.json"],
  ["7df372798952690471bd2961bcdfa02ecee988aca620f53e7b7a3d64a866573a", "expected/03_empty_critical.csv.json"],
  ["90c17fb8ca60099d551745d6e8b64874a9aa011b94bb24f6a124d985a3a02416", "expected/04_duplicates.csv.json"],
  ["d9d8354317f6794bb8fcd202fa6dcecfa2305912521612d0ff6d277d7e2bf298", "expected/05_simultaneous.csv.json"],
  ["45283f92f8d8530d48a397c43fedeeb1a591ffd86bc0b739997f6aa662b0da16", "expected/06_missing_key_event.csv.json"],
  ["488f8f7026b4855292ae2ec9ff93848194eb9bb3c5b3ba67e1759fb17074f91a", "expected/07_time_alias_opt_in.off.json"],
  ["aae290839513679484867b422d462fa32c384ae3863b6d4eae13798470976f86", "expected/07_time_alias_opt_in.on.json"],
  ["f0bcaf5f34f86784e17f0aded7d90aa4822cd8272dc88e2f6b83c0b06b0dd367", "inputs/01_positive.csv"],
  ["1b3c99ea85f31d0a4140ea80f180a43336236df0a253cdff4c097e84a3508835", "inputs/01_positive.jsonl"],
  ["877c8c94f3ce05b2d96508cb59147db7b280c1590a244ad504a3a8c4504cd3d5", "inputs/02_missing_column.csv"],
  ["270f8c809577e427e38cf3d6787fb3f3b65fbb6767a6f72b65e662f893808336", "inputs/03_empty_critical.csv"],
  ["7bb68615b3764ccf2cc8a4bf627081b171e06cbac5622ad24244a2bd7c5cdf80", "inputs/04_duplicates.csv"],
  ["62b4b1d5af788871abf7426c0d6f14c1d1f4dd9087c1b4428685961d90cea708", "inputs/05_simultaneous.csv"],
  ["737846935b64ec966fe29d2c6364dc6386fb2b8e60d17f3686fef9f2e00e034c", "inputs/06_missing_key_event.csv"],
  ["b2d5e7e7a67c8540bb87925307f641956603dc46535a5dd49790355e53d440a3", "inputs/07_time_alias_opt_in.csv"],
  ["a3b5e3464fb072688b66a15be742444627221bc8a16b4ec2f4a28420cb9937d7", "manifest.json"],
];
const fixtureSha256 = new Map(fixtureSha256Entries.map(([sha, rel]) => [rel, sha]));
const calendarNote = "仅报自然时长，未扣除休假/班次，非人工工时";
const smallSampleNote = "样本数不足，限制提示：不得外推";
const outlierNote = "存在离群值限制提示";

let buildBottleneckAnalysisFromReport;
try {
  ({ buildBottleneckAnalysisFromReport } = await import("../src/bottleneck-analysis.js"));
} catch {
  // The first TDD run reaches the assertion below before the module exists.
}

function digest(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

async function reportsByExpectedName() {
  const manifest = JSON.parse(fs.readFileSync(path.join(fixtures, "manifest.json"), "utf8"));
  const fixtureFiles = [
    "manifest.json",
    ...new Set(manifest.jobs.flatMap((job) => [
      `inputs/${job.input}`,
      `expected/${job.expected}`,
    ])),
  ].sort();
  assert.equal(fixtureFiles.length, 18);
  for (const relative of fixtureFiles) {
    const local = path.join(fixtures, relative);
    assert.equal(fs.lstatSync(local).isSymbolicLink(), false, `${relative} must not be a symlink`);
    assert.equal(digest(local), fixtureSha256.get(relative), `${relative} must match the official fixture`);
  }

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

function node(caseId, recordIndex, activity, timestamp) {
  return {
    record_index: recordIndex,
    case_id: caseId,
    activity,
    timestamp,
    role: `${activity}-role`,
    source: `${caseId}-source`,
    evidence: `${caseId}-${activity}-evidence`,
  };
}

function edge(from, to, elapsedMs) {
  return {
    from_record_index: from.record_index,
    to_record_index: to.record_index,
    from_activity: from.activity,
    to_activity: to.activity,
    from_evidence: from.evidence,
    to_evidence: to.evidence,
    elapsed_ms: elapsedMs,
    elapsed_kind: "natural_elapsed",
    not_labor_hours: true,
    not_benefit: true,
  };
}

function syntheticReport() {
  const definitions = [
    ["C1", "2026-01-01T00:00:00Z", "2026-01-01T00:00:01Z", 1000],
    ["C2", "2026-01-01T00:00:10Z", "2026-01-01T00:00:12Z", 2000],
    ["C3", "2026-01-01T00:00:20Z", "2026-01-01T00:00:23Z", 3000],
    ["C4", "2026-01-01T00:00:30Z", "2026-01-01T00:00:50Z", 20000],
  ];
  const nodes = [];
  const cases = [];
  for (const [caseId, fromTimestamp, toTimestamp, elapsedMs] of definitions) {
    const from = node(caseId, 1, "from", fromTimestamp);
    const to = node(caseId, 2, "to", toTimestamp);
    const caseEdge = edge(from, to, elapsedMs);
    nodes.push(from, to);
    cases.push({
      case_id: caseId,
      determined_event_count: 2,
      simultaneous_timestamps: false,
      missing_declared_activities: [],
      reconstruction_status: "reconstructed_declared_sequence",
      invented_nodes: [],
      edges: [caseEdge],
    });
  }
  return {
    report_id: "qr01-synthetic-bottleneck",
    counts: {
      file_rejected: false,
      determined_process_count: 8,
    },
    cases,
    nodes,
    edges: cases.flatMap((item) => item.edges),
  };
}

function findInterval(result, fromActivity, toActivity) {
  return result.intervals.find(
    (item) => item.from_activity === fromActivity && item.to_activity === toActivity,
  );
}

test("exports the frozen bottleneck analysis entry point", () => {
  assert.equal(typeof buildBottleneckAnalysisFromReport, "function");
});

test("all frozen fixture jobs preserve reports and expose only evidenced natural elapsed samples", async () => {
  const reports = await reportsByExpectedName();

  for (const [name, report] of reports) {
    const before = JSON.parse(JSON.stringify(report));
    const first = buildBottleneckAnalysisFromReport(report);
    const second = buildBottleneckAnalysisFromReport(report);
    assert.deepStrictEqual(first, second, `${name} must be deterministic`);
    assert.deepStrictEqual(report, before, `${name} must not mutate its report`);
    assert.equal(first.report_id, report.report_id, name);
    assert.equal(first.calendar_applied, false, name);
    assert.equal(first.time_window_applied, false, name);
    assert.equal(first.small_sample_threshold, 3, name);
    assert.equal(first.elapsed_claim.labor_hours, false, name);
    assert.equal(first.elapsed_claim.causal, false, name);
    assert.equal(first.elapsed_claim.benefit, false, name);
    assert.equal(first.elapsed_claim.kind, "natural_elapsed", name);
    assert.equal(first.elapsed_claim.calendar_note, calendarNote, name);
    assert.equal(first.elapsed_claim.not_labor_hours_note, "不能把两个时间戳之差等同于人工工时", name);
    assert.equal(first.elapsed_claim.not_causal_note, "本分布为描述性统计，不构成因果结论", name);
    assert.equal(first.gaps_and_counterevidence.some((gap) => gap.kind === "missing_calendar"), true, name);
    assert.equal(
      first.counts.valid_hop_count,
      first.intervals.reduce((sum, interval) => sum + interval.sampleCount, 0),
      name,
    );
  }

  for (const name of [
    "01_positive.csv.json",
    "01_positive.jsonl.json",
    "07_time_alias_opt_in.on.json",
  ]) {
    const report = reports.get(name);
    const result = buildBottleneckAnalysisFromReport(report);
    const first = findInterval(result, "inquiry_received", "review_started");
    const second = findInterval(result, "review_started", "review_completed");
    assert.equal(first.sampleCount, 1, name);
    assert.equal(first.denominator, 1, name);
    assert.equal(first.samples[0].elapsed_ms, 1800000, name);
    assert.equal(
      Date.parse(first.samples[0].to_timestamp) - Date.parse(first.samples[0].from_timestamp),
      1800000,
      name,
    );
    assert.equal(report.edges[0].elapsed_ms, 1800000, name);
    assert.equal(second.samples[0].elapsed_ms, 15000000, name);
    assert.equal(
      Date.parse(second.samples[0].to_timestamp) - Date.parse(second.samples[0].from_timestamp),
      15000000,
      name,
    );
    assert.equal(report.edges[1].elapsed_ms, 15000000, name);
    for (const interval of [first, second]) {
      assert.equal(interval.elapsed_kind, "natural_elapsed", name);
      assert.equal(interval.small_sample, true, name);
      assert.equal(interval.small_sample_note, smallSampleNote, name);
      assert.equal(interval.outlier, false, name);
      assert.equal(interval.outlier_note, null, name);
      assert.equal(interval.gaps_and_counterevidence.some(
        (gap) => gap.kind === "small_sample" && gap.note === smallSampleNote,
      ), true, name);
    }
  }

  const duplicate = buildBottleneckAnalysisFromReport(reports.get("04_duplicates.csv.json"));
  assert.equal(duplicate.counts.valid_hop_count, 1);
  assert.equal(duplicate.intervals[0].samples[0].elapsed_ms, 3600000);
  assert.deepStrictEqual(
    duplicate.intervals[0].samples.map((sample) => [sample.from_record_index, sample.to_record_index]),
    [[1, 3]],
  );

  const simultaneous = buildBottleneckAnalysisFromReport(reports.get("05_simultaneous.csv.json"));
  assert.deepStrictEqual(simultaneous.intervals, []);
  assert.equal(simultaneous.counts.excluded_concurrent_ties >= 1, true);
  assert.equal(JSON.stringify(simultaneous).includes('"elapsed_ms":0'), false);

  const missing = buildBottleneckAnalysisFromReport(reports.get("06_missing_key_event.csv.json"));
  assert.deepStrictEqual(missing.intervals, []);
  assert.equal(missing.counts.excluded_missing_boundary >= 1, true);
  assert.equal(JSON.stringify(missing).includes("16800000"), false);

  for (const name of [
    "02_missing_column.csv.json",
    "03_empty_critical.csv.json",
    "07_time_alias_opt_in.off.json",
  ]) {
    const result = buildBottleneckAnalysisFromReport(reports.get(name));
    assert.deepStrictEqual(result.intervals, [], name);
    assert.equal(result.gaps_and_counterevidence.some((gap) => gap.kind === "no_valid_hops"), true, name);
  }
});

test("nearest-rank statistics and integer outlier rule are hand-recomputable", () => {
  const report = syntheticReport();
  const result = buildBottleneckAnalysisFromReport(report);
  const interval = result.intervals[0];
  assert.deepStrictEqual(
    [interval.min_ms, interval.median_ms, interval.p90_ms, interval.max_ms],
    [1000, 2000, 20000, 20000],
  );
  assert.equal(interval.sampleCount, 4);
  assert.equal(interval.denominator, 4);
  assert.equal(interval.small_sample, false);
  assert.equal(interval.small_sample_note, null);
  assert.equal(interval.outlier, true);
  assert.equal(interval.outlier_note, outlierNote);
  assert.equal(interval.gaps_and_counterevidence.some(
    (gap) => gap.kind === "outlier" && gap.note === outlierNote,
  ), true);

  const small = buildBottleneckAnalysisFromReport({
    ...report,
    report_id: "qr01-small-sample",
    nodes: report.nodes.slice(0, 4),
    cases: report.cases.slice(0, 2),
    edges: report.edges.slice(0, 2),
  });
  assert.equal(small.intervals[0].sampleCount, 2);
  assert.equal(small.intervals[0].max_ms > 3 * small.intervals[0].median_ms, false);
  const wideSmallReport = syntheticReport();
  wideSmallReport.nodes = [wideSmallReport.nodes[0], wideSmallReport.nodes[1], ...wideSmallReport.nodes.slice(6, 8)];
  wideSmallReport.cases = [wideSmallReport.cases[0], wideSmallReport.cases[3]];
  wideSmallReport.edges = wideSmallReport.cases.flatMap((item) => item.edges);
  const wideSmall = buildBottleneckAnalysisFromReport(wideSmallReport);
  assert.equal(wideSmall.intervals[0].median_ms, 1000);
  assert.equal(wideSmall.intervals[0].max_ms, 20000);
  assert.equal(wideSmall.intervals[0].outlier, false);
  assert.equal(wideSmall.intervals[0].outlier_note, null);

  const customThreshold = buildBottleneckAnalysisFromReport(report, { smallSampleThreshold: 5 });
  assert.equal(customThreshold.small_sample_threshold, 5);
  assert.equal(customThreshold.intervals[0].small_sample, true);
  assert.equal(customThreshold.intervals[0].outlier, false);
});

test("file rejection cannot expose intervals even if inconsistent residual cases are present", () => {
  const report = syntheticReport();
  report.counts.file_rejected = true;
  const result = buildBottleneckAnalysisFromReport(report);
  assert.deepStrictEqual(result.intervals, []);
  assert.equal(result.counts.valid_hop_count, 0);
  assert.equal(result.gaps_and_counterevidence.some((gap) => gap.kind === "no_valid_hops"), true);
});

test("calendar remains unapplied and valid or invalid time windows are explicit", () => {
  const report = syntheticReport();
  const missingCalendar = buildBottleneckAnalysisFromReport(report);
  assert.equal(missingCalendar.calendar_applied, false);
  assert.equal(missingCalendar.elapsed_claim.calendar_note, calendarNote);
  assert.equal(missingCalendar.gaps_and_counterevidence.some(
    (gap) => gap.kind === "missing_calendar" && gap.note === calendarNote,
  ), true);

  const providedCalendar = buildBottleneckAnalysisFromReport(report, { calendar: { shifts: [] } });
  assert.equal(providedCalendar.calendar_applied, false);
  assert.equal(providedCalendar.elapsed_claim.kind, "natural_elapsed");
  assert.equal(providedCalendar.gaps_and_counterevidence.some(
    (gap) => gap.kind === "calendar_provided_but_not_applied",
  ), true);

  const windowed = buildBottleneckAnalysisFromReport(report, {
    timeWindow: {
      start: "2026-01-01T00:00:10Z",
      end: "2026-01-01T00:00:23Z",
    },
  });
  assert.equal(windowed.time_window_applied, true);
  assert.equal(windowed.counts.valid_hop_count, 2);
  assert.equal(windowed.counts.excluded_outside_time_window, 2);
  assert.equal(windowed.intervals[0].sampleCount, 2);
  assert.equal(windowed.intervals[0].denominator, 4);
  assert.deepStrictEqual(windowed.intervals[0].samples.map((sample) => sample.case_id), ["C2", "C3"]);

  const integerWindow = buildBottleneckAnalysisFromReport(report, {
    timeWindow: {
      start: Date.parse("2026-01-01T00:00:10Z"),
      end: Date.parse("2026-01-01T00:00:23Z"),
    },
  });
  assert.deepStrictEqual(integerWindow, windowed);

  const invalid = buildBottleneckAnalysisFromReport(report, {
    timeWindow: { start: "not-a-time", end: "2026-01-01T00:00:23Z" },
  });
  assert.equal(invalid.time_window_applied, false);
  assert.equal(invalid.counts.valid_hop_count, 4);
  assert.equal(invalid.counts.excluded_outside_time_window, 0);
  assert.equal(invalid.gaps_and_counterevidence.some(
    (gap) => gap.kind === "time_window_invalid_not_applied",
  ), true);
});

test("built single page exposes the same positive bottleneck analysis as the source module", async () => {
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

  assert.equal(typeof sandbox.buildBottleneckAnalysisFromReport, "function");
  const inputText = fs.readFileSync(path.join(fixtures, "inputs/01_positive.csv"), "utf8");
  const report = await buildQualityReportFromText(inputText, {
    filename: "01_positive.csv",
    declared_required_activities: [
      "inquiry_received",
      "review_started",
      "review_completed",
    ],
  });
  const sourceResult = buildBottleneckAnalysisFromReport(report);
  const artifactResult = sandbox.buildBottleneckAnalysisFromReport(report);
  assert.deepStrictEqual(
    JSON.parse(JSON.stringify(artifactResult)),
    JSON.parse(JSON.stringify(sourceResult)),
  );
});
