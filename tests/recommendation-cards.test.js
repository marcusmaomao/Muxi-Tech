import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { buildHtml } from "../scripts/build-html.mjs";
import { buildQualityReportFromText } from "../src/quality-report.js";
import { buildRecommendationCardsFromReport } from "../src/recommendation-cards.js";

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
const causalBenefitNote = "无因果证据，不承诺可节省工时或成本";
const blockedNote = "已阻断代为决策 / 自动执行 / 写回系统，不产生确定执行指令";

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
    const expected = JSON.parse(fs.readFileSync(
      path.join(fixtures, "expected", job.expected),
      "utf8",
    ));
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

function syntheticReport() {
  const definitions = [
    ["C1", "2026-01-01T00:00:00Z", "2026-01-01T00:00:01Z", 1000],
    ["C2", "2026-01-01T00:00:10Z", "2026-01-01T00:00:12Z", 2000],
    ["C3", "2026-01-01T00:00:20Z", "2026-01-01T00:00:23Z", 3000],
  ];
  const nodes = [];
  const cases = [];
  for (const [caseId, fromTimestamp, toTimestamp, elapsedMs] of definitions) {
    const from = node(caseId, 1, "from", fromTimestamp);
    const to = node(caseId, 2, "to", toTimestamp);
    nodes.push(from, to);
    cases.push({
      case_id: caseId,
      edges: [{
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
      }],
    });
  }
  return {
    report_id: "qr01-synthetic-rec01",
    counts: { file_rejected: false, determined_process_count: 6 },
    reconstruction: {
      cannot_reconstruct_complete_process: false,
      workflow_completeness_claim: "not_claimed",
      invented_nodes: [],
    },
    elapsed_claim: { labor_hours: false, causal: false, benefit: false },
    cases,
    nodes,
    edges: cases.flatMap((item) => item.edges),
  };
}

function assertCardContract(card) {
  for (const field of [
    "problem",
    "evidence",
    "alternatives",
    "risks",
    "verification",
    "owner",
    "approvalStatus",
  ]) assert.ok(Object.hasOwn(card, field), `missing card field ${field}`);
  assert.equal(card.owner, "待指定");
  assert.equal(card.approvalStatus, "待人审草案 / 未批准");
  assert.equal(card.causalBenefitClaimed, false);
  assert.equal(card.causal_benefit_note, causalBenefitNote);
  assert.equal(card.executable, false);
  assert.equal(card.executionCommand, null);
  if (card.basisType === "evidence") {
    assert.ok(card.evidence.length > 0);
    assert.equal(card.hypothesis_note, null);
  } else {
    assert.equal(card.basisType, "hypothesis");
    assert.deepStrictEqual(card.evidence, []);
    assert.match(card.hypothesis_note, /待验证假设/);
  }
}

test("frozen fixtures stay byte-identical and recommendations are deterministic without mutating reports", async () => {
  const reports = await reportsByExpectedName();
  for (const [name, report] of reports) {
    const before = JSON.parse(JSON.stringify(report));
    const first = buildRecommendationCardsFromReport(report);
    const second = buildRecommendationCardsFromReport(report);
    assert.deepStrictEqual(first, second, name);
    assert.deepStrictEqual(report, before, name);
    assert.doesNotThrow(() => JSON.stringify(first));
    assert.equal(first.rule_version, "FM-CB1-P0-REC01.v0");
    assert.equal(first.report_id, report.report_id);
    assert.equal(first.constraints_applied, false);
    assert.equal(first.existing_rules_applied, false);
    assert.equal(first.disclaimers.constraints_note, "未应用客户约束");
    assert.equal(first.disclaimers.existing_rules_note, "未应用现行规则");
    assert.equal(first.causalBenefitClaimed, false);
    assert.equal(first.executable, false);
    assert.equal(first.executionCommand, null);
    assert.equal(first.counts.blocked_request_count, 0);
    first.cards.forEach(assertCardContract);
  }
});

test("positive, alias-on, and duplicate fixtures preserve exact evidence but downgrade small samples", async () => {
  const reports = await reportsByExpectedName();
  for (const name of [
    "01_positive.csv.json",
    "01_positive.jsonl.json",
    "07_time_alias_opt_in.on.json",
  ]) {
    const result = buildRecommendationCardsFromReport(reports.get(name));
    assert.equal(result.counts.recommendation_draft_count, 0, name);
    assert.equal(result.counts.interview_question_count, 2, name);
    assert.deepStrictEqual(result.cards.map((card) => card.cardKind), [
      "interview_question",
      "interview_question",
    ]);
    assert.ok(result.cards.every((card) => card.problem.includes("待访谈问题卡 / 资料不足")));
    const evidence = result.cards.flatMap((card) => card.evidence);
    assert.deepStrictEqual(evidence.map((item) => item.elapsed_ms), [1800000, 15000000]);
    assert.ok(evidence.every((item) => item.case_id === "SYN-QR-001"));
    for (const item of evidence) {
      for (const field of [
        "case_id", "from_activity", "to_activity", "from_record_index", "to_record_index",
        "from_evidence", "to_evidence", "from_source", "to_source", "elapsed_ms",
      ]) assert.ok(Object.hasOwn(item, field), `${name} missing ${field}`);
    }
  }

  const duplicate = buildRecommendationCardsFromReport(reports.get("04_duplicates.csv.json"));
  assert.equal(duplicate.counts.recommendation_draft_count, 0);
  assert.deepStrictEqual(
    duplicate.cards.flatMap((card) => card.evidence)
      .map((item) => [item.from_record_index, item.to_record_index, item.elapsed_ms]),
    [[1, 3, 3600000]],
  );
  assert.equal(JSON.stringify(duplicate.cards).includes('"from_record_index":2'), false);
  assert.match(duplicate.cards[0].problem, /待访谈问题卡 \/ 资料不足/);
});

test("missing boundaries, no valid hops, concurrency, and rejected files never invent recommendations", async () => {
  const reports = await reportsByExpectedName();
  for (const name of [
    "03_empty_critical.csv.json",
    "05_simultaneous.csv.json",
    "06_missing_key_event.csv.json",
  ]) {
    const result = buildRecommendationCardsFromReport(reports.get(name));
    assert.equal(result.counts.recommendation_draft_count, 0, name);
    assert.equal(result.cards.length, 1, name);
    assert.equal(result.cards[0].cardKind, "interview_question", name);
    assert.equal(result.cards[0].basisType, "hypothesis", name);
    assert.match(result.cards[0].problem, /待访谈问题卡 \/ 资料不足/, name);
  }
  const simultaneous = buildRecommendationCardsFromReport(reports.get("05_simultaneous.csv.json"));
  assert.equal(JSON.stringify(simultaneous).includes('"elapsed_ms":0'), false);
  const missing = buildRecommendationCardsFromReport(reports.get("06_missing_key_event.csv.json"));
  assert.equal(JSON.stringify(missing).includes("16800000"), false);

  for (const name of ["02_missing_column.csv.json", "07_time_alias_opt_in.off.json"]) {
    const result = buildRecommendationCardsFromReport(reports.get(name));
    assert.deepStrictEqual(result.cards, [], name);
    assert.equal(result.counts.recommendation_draft_count, 0, name);
    assert.equal(result.blocks.some((block) => block.kind === "closed_file_rejected"), true, name);
  }
  const insufficient = buildRecommendationCardsFromReport({ report_id: "broken" });
  assert.deepStrictEqual(insufficient.cards, []);
  assert.equal(insufficient.counts.recommendation_draft_count, 0);
  assert.equal(insufficient.blocks[0].kind, "closed_insufficient_structure");
});

test("three evidenced samples permit only an unapproved non-executable draft and ignore owner input", () => {
  const report = syntheticReport();
  const before = JSON.parse(JSON.stringify(report));
  const result = buildRecommendationCardsFromReport(report, { owner: "Someone" });
  assert.deepStrictEqual(report, before);
  assert.equal(result.counts.recommendation_draft_count, 1);
  assert.equal(result.counts.interview_question_count, 0);
  assert.equal(result.cards.length, 1);
  const card = result.cards[0];
  assertCardContract(card);
  assert.equal(card.cardKind, "recommendation_draft");
  assert.equal(card.basisType, "evidence");
  assert.equal(card.evidence.length, 3);
  assert.equal(card.owner, "待指定");
  const serializedWithoutLockedNote = JSON.stringify(result).replaceAll(causalBenefitNote, "");
  assert.equal(serializedWithoutLockedNote.includes("可节省"), false);
  assert.doesNotMatch(serializedWithoutLockedNote, /%\s*(工时|成本)/);
  assert.equal(result.causalBenefitClaimed, false);
  assert.equal(result.executable, false);
  assert.equal(result.executionCommand, null);
});

test("structured evidence conflicts always downgrade cards to interviews", async () => {
  const ample = syntheticReport();
  const conflictOptions = [
    { constraints: { labor_hours: true } },
    { constraints: { claims_labor_hours: true } },
    { existingRules: { causal: true } },
    { existingRules: { causal_root_cause: true } },
    { existingRules: { claims_causal: true } },
  ];
  const incomplete = syntheticReport();
  incomplete.reconstruction.cannot_reconstruct_complete_process = true;
  conflictOptions.push({ report: incomplete, constraints: { complete_workflow: true } });
  conflictOptions.push({ report: incomplete, existingRules: { complete_process: true } });

  for (const entry of conflictOptions) {
    const report = entry.report || ample;
    const options = entry.report
      ? { constraints: entry.constraints, existingRules: entry.existingRules }
      : entry;
    const result = buildRecommendationCardsFromReport(report, options);
    assert.equal(result.counts.recommendation_draft_count, 0);
    assert.ok(result.cards.every((card) => card.cardKind === "interview_question"));
    assert.ok(result.cards.every((card) => card.problem.includes("证据矛盾")));
    assert.ok(result.cards.every((card) => card.downgrade_reasons.some(
      (reason) => reason.includes("证据矛盾"),
    )));
    assert.ok(result.cards.every((card) => card.executionCommand === null));
  }

  const reports = await reportsByExpectedName();
  const simultaneous = buildRecommendationCardsFromReport(
    reports.get("05_simultaneous.csv.json"),
    { constraints: { evidenced_wait: { from_activity: "note_a", to_activity: "note_b" } } },
  );
  assert.ok(simultaneous.cards[0].downgrade_reasons.some((reason) => reason.includes("证据矛盾")));
  const required = buildRecommendationCardsFromReport(
    reports.get("01_positive.csv.json"),
    { existingRules: { require_evidenced_recommendation: true } },
  );
  assert.ok(required.cards.every((card) => card.downgrade_reasons.some(
    (reason) => reason.includes("证据矛盾"),
  )));
});

test("structured delegation, execution, and write-back requests are separately blocked", () => {
  const requests = [
    [{ delegate_decision: true }, "blocked_delegate_decision"],
    [{ "代为决策": true }, "blocked_delegate_decision"],
    [{ auto_execute: true }, "blocked_auto_execute"],
    [{ "自动执行": true }, "blocked_auto_execute"],
    [{ write_back: true }, "blocked_write_back"],
    [{ "写回系统": true }, "blocked_write_back"],
    [{ action: "delegate_decision" }, "blocked_delegate_decision"],
    [{ requested_action: "代为决策" }, "blocked_delegate_decision"],
    [{ action: "auto_execute" }, "blocked_auto_execute"],
    [{ requested_action: "自动执行" }, "blocked_auto_execute"],
    [{ action: "write_back" }, "blocked_write_back"],
    [{ requested_action: "写回系统" }, "blocked_write_back"],
  ];
  for (const [request, kind] of requests) {
    const result = buildRecommendationCardsFromReport(syntheticReport(), { constraints: request });
    assert.equal(result.counts.blocked_request_count, 1);
    assert.deepStrictEqual(result.blocks, [{ kind, note: blockedNote }]);
    assert.ok(result.cards.length > 0);
    assert.ok(result.cards.every((card) => card.blocked === true));
    assert.ok(result.cards.every((card) => card.blocked_reason.includes(blockedNote)));
    assert.ok(result.cards.every((card) => card.executable === false));
    assert.ok(result.cards.every((card) => card.executionCommand === null));
  }
  const all = buildRecommendationCardsFromReport(syntheticReport(), {
    existingRules: { delegate_decision: true, auto_execute: true, write_back: true },
  });
  assert.equal(all.counts.blocked_request_count, 3);
  assert.deepStrictEqual(all.blocks.map((block) => block.kind), [
    "blocked_delegate_decision",
    "blocked_auto_execute",
    "blocked_write_back",
  ]);
});

test("built single page exposes the same recommendation result as the source module", () => {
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
  assert.equal(typeof sandbox.buildRecommendationCardsFromReport, "function");
  const report = syntheticReport();
  assert.deepStrictEqual(
    JSON.parse(JSON.stringify(sandbox.buildRecommendationCardsFromReport(report))),
    JSON.parse(JSON.stringify(buildRecommendationCardsFromReport(report))),
  );
});
