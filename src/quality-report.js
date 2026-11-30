import { analyzeText, digestSha256, parseCsv } from "./engine.js";

const RULE_VERSION = "FM-CB1-P0-QR01.v0";
const ALGORITHM_VERSION_LITERAL = "box-w01.1.1";
const PACKAGE_VERSION = "0.1.0";
const PERMISSION_VERSION = "synthetic-no-grant";
const ELAPSED_NOTE = "窗口内时间差若出现在边的 elapsed_ms，仅为自然历时，不是人工工时或收益。";
const LOGICAL_FIELDS = Object.freeze([
  "case_id",
  "activity",
  "timestamp",
  "role",
  "source",
  "evidence",
]);

function inputKind(text, filename) {
  const basename = typeof filename === "string" ? filename.split(/[\\/]/).at(-1) : "";
  const source = typeof text === "string" ? text.replace(/^\uFEFF/, "").replace(/^\s+/, "") : "";
  return /\.jsonl$/i.test(basename) || source.startsWith("{") ? "jsonl" : "csv";
}

function submittedRowCount(text, kind) {
  if (kind === "jsonl") {
    return String(text ?? "")
      .replace(/^\uFEFF/, "")
      .split(/\r?\n/)
      .filter((line) => line.trim() !== "").length;
  }
  const parsed = parseCsv(text);
  return parsed.ok ? Math.max(0, parsed.records.length - 1) : 0;
}

function logicalRow(row) {
  return {
    case_id: row.raw.case_id,
    activity: row.raw.activity,
    timestamp: row.raw.timestamp,
    role: row.raw.role,
    source: row.raw.source,
    evidence: row.raw.evidence_id,
  };
}

function rowSignature(row) {
  return JSON.stringify(LOGICAL_FIELDS.map((field) => row[field]));
}

function makeEdge(from, to) {
  return {
    from_record_index: from.record_index,
    to_record_index: to.record_index,
    from_activity: from.activity,
    to_activity: to.activity,
    from_evidence: from.evidence,
    to_evidence: to.evidence,
    elapsed_ms: to.timestamp_ms - from.timestamp_ms,
    elapsed_kind: "natural_elapsed",
    not_labor_hours: true,
    not_benefit: true,
  };
}

function crossesMissingDeclaredActivity(from, to, declared, missing) {
  const fromIndex = declared.indexOf(from.activity);
  const toIndex = declared.indexOf(to.activity);
  if (fromIndex < 0 || toIndex < 0) return false;
  const lower = Math.min(fromIndex, toIndex);
  const upper = Math.max(fromIndex, toIndex);
  for (let index = lower + 1; index < upper; index += 1) {
    if (missing.has(declared[index])) return true;
  }
  return false;
}

function buildCases(determined, declared) {
  const rowsByCase = new Map();
  for (const row of determined) {
    if (!rowsByCase.has(row.case_id)) rowsByCase.set(row.case_id, []);
    rowsByCase.get(row.case_id).push(row);
  }

  return [...rowsByCase.entries()].map(([caseId, caseRows]) => {
    const ordered = [...caseRows].sort(
      (left, right) => left.timestamp_ms - right.timestamp_ms || left.record_index - right.record_index,
    );
    const presentActivities = new Set(ordered.map((row) => row.activity));
    const missingDeclared = declared.filter((activity) => !presentActivities.has(activity));
    const missingSet = new Set(missingDeclared);
    const simultaneous = ordered.some(
      (row, index) => index > 0 && row.timestamp_ms === ordered[index - 1].timestamp_ms,
    );
    const edges = [];
    for (let index = 0; index < ordered.length - 1; index += 1) {
      const from = ordered[index];
      const to = ordered[index + 1];
      if (from.timestamp_ms === to.timestamp_ms) continue;
      if (crossesMissingDeclaredActivity(from, to, declared, missingSet)) continue;
      edges.push(makeEdge(from, to));
    }
    const cannotReconstruct = ordered.length < 2 || simultaneous || missingDeclared.length > 0;
    return {
      case_id: caseId,
      determined_event_count: ordered.length,
      simultaneous_timestamps: simultaneous,
      missing_declared_activities: missingDeclared,
      reconstruction_status: cannotReconstruct
        ? "cannot_reconstruct_complete_process"
        : "reconstructed_declared_sequence",
      invented_nodes: [],
      edges,
    };
  });
}

function baseReport({ filename, sha256, kind, acceptTimeAlias, processPopulation }) {
  return {
    report_id: `qr01-${sha256.slice(0, 16)}`,
    rule_version: RULE_VERSION,
    algorithm_version: ALGORITHM_VERSION_LITERAL,
    package_version: PACKAGE_VERSION,
    permission_version: PERMISSION_VERSION,
    input: {
      filename,
      sha256,
      kind,
      accept_time_alias: acceptTimeAlias,
    },
    observation_window: null,
    counts: null,
    missing_fields: null,
    coverage: {
      process_population: processPopulation,
      visible_sample_count: 0,
      coverage_rate: null,
      coverage_rate_reason: "no_process_population",
    },
    reconstruction: {
      cannot_reconstruct_complete_process: true,
      workflow_completeness_claim: "not_claimed",
      invented_nodes: [],
    },
    file_error: null,
    cases: [],
    nodes: [],
    edges: [],
    elapsed_claim: {
      labor_hours: false,
      benefit: false,
      note: ELAPSED_NOTE,
    },
  };
}

export async function buildQualityReportFromText(text, options = {}) {
  const filename = typeof options.filename === "string" ? options.filename : "";
  const acceptTimeAlias = options.acceptTimeAlias === true;
  const declared = Array.isArray(options.declared_required_activities)
    ? [...options.declared_required_activities]
    : [];
  const processPopulation = options.process_population ?? null;
  const bytes = new TextEncoder().encode(String(text ?? ""));
  const digest = await digestSha256(bytes);
  if (digest.status !== "computed") {
    throw new Error(`SHA-256 unavailable: ${digest.reason || "unknown reason"}`);
  }

  const kind = inputKind(text, filename);
  const submitted = submittedRowCount(text, kind);
  const analysis = analyzeText(text, { filename, acceptTimeAlias, byteLength: bytes.byteLength });
  const report = baseReport({
    filename,
    sha256: digest.hex,
    kind,
    acceptTimeAlias,
    processPopulation,
  });

  if (!analysis.ok) {
    report.counts = {
      submitted_row_count: submitted,
      determined_process_count: 0,
      rejected_or_isolated_count: submitted,
      duplicate_row_count: 0,
      file_rejected: true,
      submitted_row_denominator: submitted,
      determined_process_denominator: submitted,
      rejected_or_isolated_denominator: submitted,
      duplicate_row_denominator: submitted,
    };
    report.missing_fields = {
      numerator: null,
      denominator: null,
      rate: null,
      rate_reason: "file_rejected",
    };
    report.file_error = analysis.errors[0] ? { ...analysis.errors[0] } : null;
    return report;
  }

  const seenCompleteSignatures = new Set();
  const determined = [];
  let missingFieldRows = 0;
  let duplicateRows = 0;
  for (const row of analysis.rows) {
    const logical = logicalRow(row);
    const complete = LOGICAL_FIELDS.every((field) => logical[field] !== "");
    if (!complete) missingFieldRows += 1;
    const signature = rowSignature(logical);
    const duplicate = complete && seenCompleteSignatures.has(signature);
    if (complete) seenCompleteSignatures.add(signature);
    if (duplicate) duplicateRows += 1;
    if (!complete || duplicate || row.timestamp_ms == null) continue;
    determined.push({
      record_index: row.record_index,
      ...logical,
      timestamp_ms: row.timestamp_ms,
    });
  }

  const nodes = determined.map(({ timestamp_ms, ...node }) => node);
  const cases = buildCases(determined, declared);
  const edges = cases.flatMap((caseItem) => caseItem.edges);
  const rejected = submitted - determined.length;
  const visibleSampleCount = new Set(
    analysis.rows.map((row) => row.raw.case_id).filter((caseId) => caseId !== ""),
  ).size;

  report.counts = {
    submitted_row_count: submitted,
    determined_process_count: determined.length,
    rejected_or_isolated_count: rejected,
    duplicate_row_count: duplicateRows,
    file_rejected: false,
    submitted_row_denominator: submitted,
    determined_process_denominator: submitted,
    rejected_or_isolated_denominator: submitted,
    duplicate_row_denominator: submitted,
  };
  report.missing_fields = {
    numerator: missingFieldRows,
    denominator: submitted,
    rate: `${missingFieldRows}/${submitted}`,
  };
  report.coverage.visible_sample_count = visibleSampleCount;
  if (processPopulation != null) {
    report.coverage.coverage_rate = processPopulation > 0
      ? visibleSampleCount / processPopulation
      : null;
    report.coverage.coverage_rate_reason = null;
  }
  if (determined.length > 0) {
    const ordered = [...determined].sort(
      (left, right) => left.timestamp_ms - right.timestamp_ms || left.record_index - right.record_index,
    );
    report.observation_window = {
      start: ordered[0].timestamp,
      end: ordered[ordered.length - 1].timestamp,
      timezone_display: "Asia/Shanghai",
      source: "determined_process_timestamps",
    };
  }
  report.cases = cases;
  report.nodes = nodes;
  report.edges = edges;
  report.reconstruction.cannot_reconstruct_complete_process = determined.length === 0
    || cases.some((caseItem) => caseItem.reconstruction_status === "cannot_reconstruct_complete_process");
  return report;
}
