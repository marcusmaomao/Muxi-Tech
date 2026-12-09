import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeCsvText } from "../src/engine.js";
import { buildBusinessDiscoveryFromReport } from "../src/business-discovery.js";
import {
  buildChoiceFeedbackDeck,
  createChoiceFeedbackSession,
  recordAttribution,
  recordDraftFeedback,
  recordPairChoice,
} from "../src/choice-feedback.js";
import { buildRuleInduction, buildRuleInductionExport } from "../src/rule-induction.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function reportFromSample(filename) {
  const text = fs.readFileSync(path.join(root, "samples", filename), "utf8");
  const analysis = analyzeCsvText(text);
  assert.equal(analysis.ok, true);
  const seen = new Set();
  const nodes = [];
  for (const row of analysis.rows) {
    const logical = {
      case_id: row.raw.case_id,
      activity: row.raw.activity,
      timestamp: row.raw.timestamp,
      role: row.raw.role,
      source: row.raw.source,
      evidence: row.raw.evidence_id,
    };
    const complete = Object.values(logical).every((value) => value !== "");
    const signature = JSON.stringify(Object.values(logical));
    const duplicate = complete && seen.has(signature);
    if (complete) seen.add(signature);
    if (!complete || duplicate || row.timestamp_ms == null) continue;
    nodes.push({ record_index: row.record_index, ...logical, timestamp_ms: row.timestamp_ms });
  }
  const byCase = new Map();
  for (const node of nodes) {
    if (!byCase.has(node.case_id)) byCase.set(node.case_id, []);
    byCase.get(node.case_id).push(node);
  }
  const cases = [...byCase.entries()].map(([caseId, caseNodes]) => {
    const ordered = [...caseNodes].sort(
      (left, right) => left.timestamp_ms - right.timestamp_ms
        || left.record_index - right.record_index,
    );
    const edges = [];
    for (let index = 0; index < ordered.length - 1; index += 1) {
      if (ordered[index].timestamp_ms === ordered[index + 1].timestamp_ms) continue;
      edges.push({
        from_activity: ordered[index].activity,
        to_activity: ordered[index + 1].activity,
      });
    }
    return { case_id: caseId, edges };
  });
  return {
    report_id: `rule-induction-${filename}`,
    counts: { file_rejected: false },
    nodes: nodes.map(({ timestamp_ms, ...node }) => node),
    cases,
  };
}

function sessionFromSample(filename) {
  const discovery = buildBusinessDiscoveryFromReport(reportFromSample(filename));
  return createChoiceFeedbackSession(buildChoiceFeedbackDeck(discovery));
}

function chooseWithReason(session, pairIndex, choice, reason) {
  const pairId = session.pairs[pairIndex].pair_id;
  const chosen = recordPairChoice(session, pairId, choice);
  return recordAttribution(chosen, pairId, "first_excluding_difference", reason);
}

function conflictSession() {
  let session = sessionFromSample("synthetic-quotation-events.csv");
  session = chooseWithReason(session, 0, "B", "activity_count_differs:quotation_drafted");
  session = chooseWithReason(session, 2, "A", "activity_count_differs:quotation_drafted");
  return session;
}

test("synthetic initial session retains eleven unanswered preference pairs and no inferred rules", () => {
  const session = sessionFromSample("synthetic-quotation-events.csv");
  const result = buildRuleInduction(session);
  assert.equal(result.preference_pairs.length, 11);
  assert.deepEqual(result.reason_codes, []);
  assert.deepEqual(result.rule_candidates, []);
  assert.equal(result.audit.pair_count, 11);
  assert.equal(result.audit.unanswered_count, 11);
  assert.equal(result.audit.answered_count, 0);
  assert.equal(result.audit.conflict_count, 0);
  assert.equal(JSON.stringify(result.preference_pairs).includes("case_count"), false);
});

test("positive-exact initial session retains three unanswered pairs and no inferred rules", () => {
  const result = buildRuleInduction(sessionFromSample("positive-exact.csv"));
  assert.equal(result.preference_pairs.length, 3);
  assert.deepEqual(result.rule_candidates, []);
  assert.equal(result.audit.unanswered_count, 3);
  assert.equal(result.audit.answered_count, 0);
});

test("opposing count directions remain as two conflict-suspended draft candidates", () => {
  const result = buildRuleInduction(conflictSession());
  assert.deepEqual(result.reason_codes, [{
    reason_code: "activity_count_differs:quotation_drafted",
    pair_count: 2,
  }]);
  assert.equal(result.rule_candidates.length, 2);
  const higher = result.rule_candidates.find((item) => item.direction === "prefer_higher_count");
  const lower = result.rule_candidates.find((item) => item.direction === "prefer_lower_count");
  for (const candidate of [higher, lower]) {
    assert.equal(candidate.reason_code, "activity_count_differs:quotation_drafted");
    assert.equal(candidate.support_count, 1);
    assert.equal(candidate.oppose_count, 1);
    assert.equal(candidate.conflict_suspended, true);
    assert.equal(candidate.status, "draft");
    assert.equal(candidate.auto_activated, false);
    assert.equal(candidate.customer_signed, false);
  }
  assert.deepEqual(higher.evidence_pair_ids, [conflictSession().pairs[2].pair_id]);
  assert.deepEqual(lower.evidence_pair_ids, [conflictSession().pairs[0].pair_id]);
  assert.equal(result.audit.conflict_count, 1);
});

test("one supported count direction produces one non-conflicting draft candidate", () => {
  const initial = sessionFromSample("synthetic-quotation-events.csv");
  const session = chooseWithReason(
    initial,
    2,
    "A",
    "activity_count_differs:quotation_drafted",
  );
  const result = buildRuleInduction(session);
  assert.equal(result.rule_candidates.length, 1);
  assert.deepEqual(result.rule_candidates[0], {
    rule_id: "rule:activity_count_differs:quotation_drafted:prefer_higher_count",
    reason_code: "activity_count_differs:quotation_drafted",
    direction: "prefer_higher_count",
    support_count: 1,
    oppose_count: 0,
    conflict_suspended: false,
    status: "draft",
    auto_activated: false,
    evidence_pair_ids: [session.pairs[2].pair_id],
    customer_signed: false,
  });
});

test("gap choices remain insufficient information and never become candidates", () => {
  let session = sessionFromSample("synthetic-quotation-events.csv");
  session = recordPairChoice(session, session.pairs[0].pair_id, "unable_to_judge");
  session = recordPairChoice(session, session.pairs[1].pair_id, "need_more_info");
  const result = buildRuleInduction(session);
  assert.equal(result.preference_pairs[0].choice, "unable_to_judge");
  assert.equal(result.preference_pairs[1].choice, "need_more_info");
  assert.equal(result.audit.retained_gap_count, 2);
  assert.equal(result.audit.insufficient_information_count, 2);
  assert.deepEqual(result.rule_candidates, []);
});

test("tie choices are counted without generating a candidate", () => {
  const initial = sessionFromSample("synthetic-quotation-events.csv");
  const session = recordPairChoice(initial, initial.pairs[0].pair_id, "tie");
  const result = buildRuleInduction(session);
  assert.equal(result.audit.tie_count, 1);
  assert.equal(result.audit.decisive_count, 0);
  assert.deepEqual(result.rule_candidates, []);
});

test("matching-observation feedback remains unsigned in the copied review draft", () => {
  const initial = sessionFromSample("positive-exact.csv");
  const session = recordDraftFeedback(
    initial,
    initial.draft_items[0].item_id,
    "matches_observation",
  );
  const result = buildRuleInduction(session);
  assert.equal(result.architecture_sop_review_draft.items[0].feedback, "matches_observation");
  assert.equal(result.architecture_sop_review_draft.items[0].customer_signed, false);
  assert.equal(result.architecture_sop_review_draft.customer_signed, false);
  assert.equal(result.architecture_sop_review_draft.feedback_counts.matches_observation, 1);
});

test("missing, rejected, and insufficient sessions fail closed", () => {
  for (const session of [
    undefined,
    null,
    {},
    { status: "rejected", pairs: [{ pair_id: "invented" }], draft_items: [{}] },
    { status: "insufficient_observation", pairs: [{ pair_id: "invented" }], draft_items: [{}] },
  ]) {
    const result = buildRuleInduction(session);
    assert.equal(result.status, "insufficient_observation");
    assert.deepEqual(result.preference_pairs, []);
    assert.deepEqual(result.reason_codes, []);
    assert.deepEqual(result.rule_candidates, []);
    assert.deepEqual(result.architecture_sop_review_draft.items, []);
    assert.deepEqual(result.trace.pair_records, []);
  }
});

test("induction and exports are deterministic and never mutate the input session", () => {
  const session = conflictSession();
  const before = JSON.stringify(session);
  const first = buildRuleInduction(session);
  const second = buildRuleInduction(session);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.equal(JSON.stringify(session), before);
  for (const format of ["json", "markdown"]) {
    const firstExport = buildRuleInductionExport(session, format);
    const secondExport = buildRuleInductionExport(session, format);
    assert.equal(firstExport.text, secondExport.text);
    assert.equal(JSON.stringify(session), before);
  }
});

test("JSON and Markdown exports carry frozen markers and conflict wording", () => {
  const session = conflictSession();
  const expected = buildRuleInduction(session);
  const json = buildRuleInductionExport(session, "json");
  assert.equal(json.allowed, true);
  assert.equal(json.filename, "pcai-review-draft.json");
  assert.deepEqual(JSON.parse(json.text), expected);
  assert.equal(JSON.parse(json.text).model_trained, false);
  assert.equal(JSON.parse(json.text).dpo_executed, false);
  assert.equal(JSON.parse(json.text).approved, false);

  const markdown = buildRuleInductionExport(session, "markdown");
  assert.equal(markdown.allowed, true);
  assert.equal(markdown.filename, "pcai-review-draft.md");
  for (const marker of [
    "未批准｜未训练模型｜不是客户现行 SOP",
    "model_trained: false",
    "dpo_executed: false",
    "## 偏好对",
    "## 原因编码",
    "## 规则候选",
    "## 架构/SOP 审阅稿",
    "## trace",
    "冲突悬置",
  ]) assert.equal(markdown.text.includes(marker), true, marker);

  const nonConflict = chooseWithReason(
    sessionFromSample("synthetic-quotation-events.csv"),
    2,
    "A",
    "activity_count_differs:quotation_drafted",
  );
  assert.equal(buildRuleInductionExport(nonConflict, "markdown").text.includes("冲突悬置"), false);
  assert.deepEqual(buildRuleInductionExport(session, "yaml"), {
    allowed: false,
    text: null,
    filename: null,
  });
});

test("fixed field orders, reason ordering, trace, and audit scope stay stable", () => {
  let session = sessionFromSample("synthetic-quotation-events.csv");
  session = chooseWithReason(session, 0, "A", "activity_count_differs:quotation_sent");
  session = chooseWithReason(session, 2, "A", "activity_count_differs:quotation_drafted");
  const result = buildRuleInduction(session);
  assert.deepEqual(Object.keys(result), [
    "schema", "watermark", "status", "method", "model_called", "model_trained",
    "dpo_executed", "approved", "customer_signed", "frequency_is_preference",
    "department_inference", "draft_label", "agents", "preference_pairs", "reason_codes",
    "rule_candidates", "architecture_sop_review_draft", "trace", "audit",
    "situation_schema", "evaluation_replay_list",
  ]);
  assert.deepEqual(Object.keys(result.preference_pairs[0]), [
    "pair_id", "option_a_path", "option_b_path", "presentation_order", "choice",
    "chosen_path", "retained_gap", "attribution_answers",
  ]);
  assert.deepEqual(Object.keys(result.preference_pairs[0].attribution_answers), [
    "first_excluding_difference", "reversal_if_condition_changes", "rule_kind",
    "applicability", "automation_ceiling",
  ]);
  assert.deepEqual(result.reason_codes.map((item) => item.reason_code), [
    "activity_count_differs:quotation_drafted",
    "activity_count_differs:quotation_sent",
  ]);
  assert.deepEqual(Object.keys(result.rule_candidates[0]), [
    "rule_id", "reason_code", "direction", "support_count", "oppose_count",
    "conflict_suspended", "status", "auto_activated", "evidence_pair_ids", "customer_signed",
  ]);
  assert.deepEqual(Object.keys(result.architecture_sop_review_draft), [
    "items", "feedback_counts", "customer_signed", "draft_label",
  ]);
  assert.deepEqual(Object.keys(result.architecture_sop_review_draft.feedback_counts), [
    "unconfirmed", "matches_observation", "does_not_match", "not_covered_by_data",
    "defer_judgment",
  ]);
  assert.deepEqual(Object.keys(result.trace), ["pair_records", "draft_feedback_records"]);
  assert.deepEqual(Object.keys(result.audit), [
    "pair_count", "answered_count", "unanswered_count", "decisive_count", "tie_count",
    "retained_gap_count", "reason_unrecorded_count", "insufficient_information_count",
    "conflict_count", "audit_scope", "historical_frequency_used_as_expert_accuracy",
  ]);
  assert.equal(result.audit.audit_scope, "coverage_only");
  assert.equal(result.audit.historical_frequency_used_as_expert_accuracy, false);
});

test("unrecorded and gap reasons are audited without creating rules", () => {
  const initial = sessionFromSample("synthetic-quotation-events.csv");
  const firstId = initial.pairs[0].pair_id;
  let session = recordPairChoice(initial, firstId, "A");
  session = chooseWithReason(session, 1, "A", "need_more_info");
  const result = buildRuleInduction(session);
  assert.equal(result.audit.decisive_count, 2);
  assert.equal(result.audit.reason_unrecorded_count, 1);
  assert.equal(result.audit.insufficient_information_count, 1);
  assert.deepEqual(result.rule_candidates, []);
  assert.deepEqual(result.reason_codes, [{ reason_code: "need_more_info", pair_count: 1 }]);
});

test("order differences encode the selected observed path without using frequency", () => {
  const session = {
    status: "observed_draft",
    pairs: [{
      pair_id: "pair:order",
      option_a: { path: ["a", "b"] },
      option_b: { path: ["b", "a"] },
      presentation_order: "AB",
      choice: "B",
      chosen_path: ["b", "a"],
      retained_gap: false,
      attribution_answers: {
        first_excluding_difference: "activity_order_differs",
        reversal_if_condition_changes: null,
        rule_kind: null,
        applicability: null,
        automation_ceiling: null,
      },
    }],
    draft_items: [],
  };
  const result = buildRuleInduction(session);
  assert.equal(result.rule_candidates.length, 1);
  assert.equal(result.rule_candidates[0].direction, 'prefer_path:["b","a"]');
  assert.equal(result.frequency_is_preference, false);
});

test("module and UI keep the offline safety boundary and append both review exports", () => {
  const moduleSource = fs.readFileSync(path.join(root, "src/rule-induction.js"), "utf8");
  const testSource = fs.readFileSync(fileURLToPath(import.meta.url), "utf8");
  const uiSource = fs.readFileSync(path.join(root, "src/ui.js"), "utf8");
  for (const source of [moduleSource, testSource]) {
    for (const token of [
      "inner" + "HTML",
      "fetch" + "(",
      "local" + "Storage",
      "session" + "Storage",
      "document." + "cookie",
      "expires" + "_at",
      "function format" + "Base",
      "buildQualityReportFromText" + "(",
      "buildEvidenceDrilldownFromReport" + "(",
    ]) assert.equal(source.includes(token), false, token);
  }
  assert.match(uiSource, /import \{ buildRuleInduction, buildRuleInductionExport \} from "\.\/rule-induction\.js";/);
  assert.ok(uiSource.indexOf('id: "choice-feedback-draft-items"') < uiSource.indexOf('id: "rule-induction-summary"'));
  assert.equal(uiSource.includes("导出规则归纳 JSON 审阅稿"), true);
  assert.equal(uiSource.includes("导出规则归纳 Markdown 审阅稿"), true);
});

test("exports observed situation schema and an unscored replay list without inventing handbook facts", () => {
  const session = {
    status: "observed_draft",
    pairs: [
      {
        pair_id: "pair:unanswered",
        option_a: { path: ["<script>alert(1)</script>", "verbal_discount"] },
        option_b: { path: ["+1+1"] },
        presentation_order: "AB",
        choice: null,
        chosen_path: null,
        retained_gap: false,
        attribution_answers: {},
      },
      {
        pair_id: "pair:tie",
        option_a: { path: ["draft"] },
        option_b: { path: ["review"] },
        presentation_order: "BA",
        choice: "tie",
        chosen_path: null,
        retained_gap: false,
        attribution_answers: { first_excluding_difference: "activity_order_differs" },
      },
      {
        pair_id: "pair:unable",
        option_a: { path: ["quote"] },
        option_b: { path: ["approve"] },
        presentation_order: "AB",
        choice: "unable_to_judge",
        chosen_path: null,
        retained_gap: true,
        attribution_answers: { first_excluding_difference: "need_more_info" },
      },
      {
        pair_id: "pair:more-info",
        option_a: { path: ["send"] },
        option_b: { path: ["archive"] },
        presentation_order: "BA",
        choice: "need_more_info",
        chosen_path: null,
        retained_gap: true,
        attribution_answers: {},
      },
    ],
    draft_items: [
      { item_kind: "sop_step", step_no: 1, activity: "<script>alert(1)</script>", item_id: "step:1", ignored: "x" },
      { item_kind: "architecture_lane", role: "+1+1", item_id: "lane:1", objective: "must not export" },
      { item_kind: "sop_variant", path: ["verbal_discount", "+1+1"], item_id: "path:1", case_count: 9 },
      { item_kind: "follows_edge", from_activity: "verbal_discount", to_activity: "+1+1", item_id: "follows:1" },
      { item_kind: "sop_step", step_no: 2, item_id: "step:2" },
      { item_kind: "sop_exception", case_id: "case:1", activity: "verbal_discount", item_id: "exception:1" },
      { item_kind: "handoff_edge", to_role: "<script>alert(1)</script>", item_id: "handoff:1" },
      { item_kind: "unknown", domain: "must not export", item_id: "unknown:1" },
    ],
  };

  const exported = buildRuleInductionExport(session, "json");
  const result = JSON.parse(exported.text);
  assert.equal(exported.allowed, true);
  assert.deepEqual(Object.keys(result).slice(0, 19), [
    "schema", "watermark", "status", "method", "model_called", "model_trained",
    "dpo_executed", "approved", "customer_signed", "frequency_is_preference",
    "department_inference", "draft_label", "agents", "preference_pairs", "reason_codes",
    "rule_candidates", "architecture_sop_review_draft", "trace", "audit",
  ]);
  assert.deepEqual(Object.keys(result).slice(19), [
    "situation_schema", "evaluation_replay_list",
  ]);
  assert.deepEqual(result.situation_schema, {
    schema_kind: "observed_situation_schema",
    status: "observed_draft",
    draft_label: "观测草案｜未签认｜不是客户现行 SOP",
    department_inference: "not_inferred",
    observed_sop_steps: [
      { step_no: 1, activity: "<script>alert(1)</script>", item_id: "step:1" },
      { step_no: 2, activity: null, item_id: "step:2" },
    ],
    observed_paths: [{ path: ["verbal_discount", "+1+1"], item_id: "path:1" }],
    observed_exceptions: [{ case_id: "case:1", activity: "verbal_discount", item_id: "exception:1" }],
    observed_role_lanes: [{ role: "+1+1", item_id: "lane:1" }],
    observed_follows_edges: [{
      from_activity: "verbal_discount",
      to_activity: "+1+1",
      item_id: "follows:1",
    }],
    observed_handoff_edges: [{
      from_role: null,
      to_role: "<script>alert(1)</script>",
      item_id: "handoff:1",
    }],
    absent_handbook_fields: [
      "domain", "objective", "available_facts", "evidence_refs", "missing_facts",
      "constraint_version", "captured_at",
    ],
  });
  assert.equal(Object.hasOwn(result.situation_schema, "domain"), false);
  assert.equal(Object.hasOwn(result.situation_schema, "objective"), false);

  assert.equal(result.evaluation_replay_list.length, session.pairs.length);
  assert.deepEqual(result.evaluation_replay_list.map((entry) => entry.pair_id), [
    "pair:unanswered", "pair:tie", "pair:unable", "pair:more-info",
  ]);
  const sharedKeys = [
    "pair_id", "option_a_path", "option_b_path", "presentation_order", "choice",
    "chosen_path", "retained_gap", "attribution_answers",
  ];
  for (let index = 0; index < result.preference_pairs.length; index += 1) {
    const preference = result.preference_pairs[index];
    const replay = result.evaluation_replay_list[index];
    assert.deepEqual(
      Object.fromEntries(sharedKeys.map((key) => [key, replay[key]])),
      preference,
    );
    assert.equal(replay.scored, false);
    assert.equal(replay.evaluation_note, "回放清单，不是评测得分");
    assert.equal(replay.replay_status, replay.choice === null ? "unanswered" : "recorded");
  }
  assert.deepEqual(result.evaluation_replay_list.map((entry) => entry.replay_status), [
    "unanswered", "recorded", "recorded", "recorded",
  ]);
  assert.deepEqual(result.evaluation_replay_list.map((entry) => entry.retained_gap), [
    false, false, true, true,
  ]);
  assert.equal(result.model_trained, false);
  assert.equal(result.dpo_executed, false);
  assert.equal(result.approved, false);
  assert.equal(result.customer_signed, false);

  const markdown = buildRuleInductionExport(session, "markdown").text;
  assert.equal(markdown.includes("## 情境 schema"), true);
  assert.equal(markdown.includes("## 评测用回放清单"), true);
  assert.equal(markdown.includes("未批准｜未训练模型｜不是客户现行 SOP"), true);
  assert.equal(session.draft_items[2].path[0], "verbal_discount");
});
