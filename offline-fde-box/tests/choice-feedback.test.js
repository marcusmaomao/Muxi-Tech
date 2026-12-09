import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeCsvText } from "../src/engine.js";
import { buildBusinessDiscoveryFromReport } from "../src/business-discovery.js";
import { buildHtml } from "../scripts/build-html.mjs";
import {
  buildChoiceFeedbackDeck,
  createChoiceFeedbackSession,
  recordAttribution,
  recordDraftFeedback,
  recordPairChoice,
} from "../src/choice-feedback.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function reportFromSample(filename) {
  const text = fs.readFileSync(path.join(root, "samples", filename), "utf8");
  const analysis = analyzeCsvText(text);
  assert.equal(analysis.ok, true);
  const seen = new Set();
  const determined = [];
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
    determined.push({ record_index: row.record_index, ...logical, timestamp_ms: row.timestamp_ms });
  }

  const byCase = new Map();
  for (const node of determined) {
    if (!byCase.has(node.case_id)) byCase.set(node.case_id, []);
    byCase.get(node.case_id).push(node);
  }
  const cases = [...byCase.entries()].map(([caseId, nodes]) => {
    const ordered = [...nodes].sort(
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
    report_id: `choice-feedback-${filename}`,
    counts: { file_rejected: false },
    nodes: determined.map(({ timestamp_ms, ...node }) => node),
    cases,
  };
}

function discoveryFromSample(filename) {
  return buildBusinessDiscoveryFromReport(reportFromSample(filename));
}

function discoveryFromPaths(paths) {
  let recordIndex = 0;
  const nodes = [];
  const cases = paths.map((observedPath, caseIndex) => {
    const caseId = `CASE-PATH-${caseIndex + 1}`;
    for (let activityIndex = 0; activityIndex < observedPath.length; activityIndex += 1) {
      recordIndex += 1;
      nodes.push({
        record_index: recordIndex,
        case_id: caseId,
        activity: observedPath[activityIndex],
        timestamp: `2026-01-${String(caseIndex + 1).padStart(2, "0")}T${String(activityIndex).padStart(2, "0")}:00:00Z`,
        role: `role_${caseIndex + 1}`,
        source: "fixture",
        evidence: `PATH-${recordIndex}`,
      });
    }
    return {
      case_id: caseId,
      edges: observedPath.slice(0, -1).map((activity, index) => ({
        from_activity: activity,
        to_activity: observedPath[index + 1],
      })),
    };
  });
  return buildBusinessDiscoveryFromReport({
    report_id: "choice-feedback-paths",
    counts: { file_rejected: false },
    nodes,
    cases,
  });
}

const syntheticPairs = [
  [
    ["inquiry_received", "requirements_logged", "quotation_drafted"],
    ["inquiry_received", "requirements_logged", "quotation_sent"],
  ],
  [
    ["inquiry_received", "requirements_logged", "quotation_drafted"],
    ["inquiry_received", "requirements_logged", "technical_clarification", "configuration_drafted", "cost_estimate_prepared", "quotation_drafted", "quotation_reviewed", "quotation_sent"],
  ],
  [
    ["inquiry_received", "requirements_logged", "quotation_drafted"],
    ["inquiry_received", "requirements_logged"],
  ],
  [
    ["inquiry_received", "requirements_logged", "quotation_drafted"],
    ["inquiry_received", "verbal_discount", "<script>alert(1)</script>"],
  ],
  [
    ["inquiry_received", "requirements_logged", "quotation_sent"],
    ["inquiry_received", "requirements_logged", "technical_clarification", "configuration_drafted", "cost_estimate_prepared", "quotation_drafted", "quotation_reviewed", "quotation_sent"],
  ],
  [
    ["inquiry_received", "requirements_logged", "quotation_sent"],
    ["inquiry_received", "requirements_logged"],
  ],
  [
    ["inquiry_received", "requirements_logged", "quotation_sent"],
    ["inquiry_received", "verbal_discount", "<script>alert(1)</script>"],
  ],
  [
    ["inquiry_received", "requirements_logged", "technical_clarification", "configuration_drafted", "cost_estimate_prepared", "quotation_drafted", "quotation_reviewed", "quotation_sent", "revision_requested", "quotation_revised", "quotation_reviewed", "quotation_sent", "quotation_accepted"],
    ["inquiry_received", "requirements_logged", "technical_clarification", "configuration_drafted", "cost_estimate_prepared", "quotation_drafted", "quotation_reviewed", "quotation_sent"],
  ],
  [
    ["inquiry_received", "requirements_logged"],
    ["inquiry_received", "verbal_discount", "<script>alert(1)</script>"],
  ],
  [
    ["inquiry_received", "requirements_logged"],
    ["inquiry_received"],
  ],
  [
    ["inquiry_received", "verbal_discount", "<script>alert(1)</script>"],
    ["inquiry_received"],
  ],
];

const positivePairs = [
  syntheticPairs[1],
  syntheticPairs[2],
  syntheticPairs[7],
];

function pairPaths(deck) {
  return deck.pairs.map((pair) => [pair.option_a.path, pair.option_b.path]);
}

test("synthetic discovery creates the eleven frozen nearest-neighbor pairs in lexical order", () => {
  const deck = buildChoiceFeedbackDeck(discoveryFromSample("synthetic-quotation-events.csv"));
  assert.equal(deck.status, "observed_draft");
  assert.equal(deck.pairs.length, 11);
  assert.deepEqual(pairPaths(deck), syntheticPairs);
  for (const pair of deck.pairs) {
    assert.equal(pair.pair_id, `pair:${JSON.stringify([pair.option_a.path, pair.option_b.path])}`);
    assert.equal(pair.presentation_order, "AB");
    assert.deepEqual(pair.choice_options, ["A", "B", "tie", "unable_to_judge", "need_more_info"]);
  }
});

test("pair presentation ignores frequency and never carries a preferred or correct side", () => {
  const deck = buildChoiceFeedbackDeck(discoveryFromSample("synthetic-quotation-events.csv"));
  const pair = deck.pairs[2];
  assert.deepEqual(pair.option_a.path, ["inquiry_received", "requirements_logged", "quotation_drafted"]);
  assert.deepEqual(pair.option_b.path, ["inquiry_received", "requirements_logged"]);
  assert.equal(pair.frequency_is_preference, false);
  assert.equal(pair.dominant_path_marked_correct, false);
  assert.equal(JSON.stringify(pair).includes("case_count"), false);
});

test("positive-exact discovery creates only the three frozen pairs", () => {
  const deck = buildChoiceFeedbackDeck(discoveryFromSample("positive-exact.csv"));
  assert.equal(deck.pairs.length, 3);
  assert.deepEqual(pairPaths(deck), positivePairs);
});

test("draft feedback items preserve the six source groups and frozen sample totals", () => {
  const synthetic = buildChoiceFeedbackDeck(discoveryFromSample("synthetic-quotation-events.csv"));
  const positive = buildChoiceFeedbackDeck(discoveryFromSample("positive-exact.csv"));
  const counts = (deck) => Object.fromEntries([
    "sop_step",
    "sop_variant",
    "sop_exception",
    "architecture_lane",
    "follows_edge",
    "handoff_edge",
  ].map((kind) => [kind, deck.draft_items.filter((item) => item.item_kind === kind).length]));
  assert.deepEqual(counts(synthetic), {
    sop_step: 2,
    sop_variant: 7,
    sop_exception: 2,
    architecture_lane: 7,
    follows_edge: 15,
    handoff_edge: 10,
  });
  assert.deepEqual(counts(positive), {
    sop_step: 3,
    sop_variant: 4,
    sop_exception: 2,
    architecture_lane: 6,
    follows_edge: 12,
    handoff_edge: 8,
  });
  assert.equal(synthetic.draft_items.length, 43);
  assert.equal(positive.draft_items.length, 35);
  assert.equal(synthetic.draft_items.every((item) => item.feedback === "unconfirmed" && item.customer_signed === false), true);
});

test("missing, rejected, and insufficient discoveries fail closed", () => {
  for (const discovery of [
    undefined,
    null,
    {},
    buildBusinessDiscoveryFromReport({
      report_id: "empty",
      counts: { file_rejected: false },
      nodes: [],
      cases: [],
    }),
  ]) {
    const deck = buildChoiceFeedbackDeck(discovery);
    assert.equal(deck.status, "insufficient_observation");
    assert.deepEqual(deck.pairs, []);
    assert.deepEqual(deck.draft_items, []);
  }
});

test("one distinct observed path reports a gap without inventing a pair", () => {
  const discovery = discoveryFromSample("positive-exact.csv");
  discovery.sop.variants = [discovery.sop.variants[0], {
    ...discovery.sop.variants[0],
    path: [...discovery.sop.variants[0].path],
  }];
  const deck = buildChoiceFeedbackDeck(discovery);
  assert.deepEqual(deck.pairs, []);
  assert.equal(deck.pair_gap, "fewer_than_two_observed_paths");
  assert.ok(deck.draft_items.length > 0);
});

test("gap choices remain explicit and all record operations are immutable", () => {
  const session = createChoiceFeedbackSession(
    buildChoiceFeedbackDeck(discoveryFromSample("positive-exact.csv")),
  );
  const before = JSON.stringify(session);
  const unable = recordPairChoice(session, session.pairs[0].pair_id, "unable_to_judge");
  const more = recordPairChoice(session, session.pairs[1].pair_id, "need_more_info");
  assert.equal(JSON.stringify(session), before);
  assert.equal(unable.pairs[0].choice, "unable_to_judge");
  assert.equal(unable.pairs[0].retained_gap, true);
  assert.equal(more.pairs[1].choice, "need_more_info");
  assert.equal(more.pairs[1].retained_gap, true);
  assert.equal(JSON.stringify(recordPairChoice(session, "pair:missing", "A")), before);
  assert.equal(JSON.stringify(recordPairChoice(session, session.pairs[0].pair_id, "invalid")), before);
});

test("attribution is gated by a main choice and changing that choice clears all five answers", () => {
  const initial = createChoiceFeedbackSession(
    buildChoiceFeedbackDeck(discoveryFromSample("positive-exact.csv")),
  );
  const pairId = initial.pairs[0].pair_id;
  const blocked = recordAttribution(
    initial,
    pairId,
    "automation_ceiling",
    "suggest_only",
  );
  assert.equal(JSON.stringify(blocked), JSON.stringify(initial));

  const chosen = recordPairChoice(initial, pairId, "A");
  const automation = chosen.pairs[0].attribution_questions.find(
    (question) => question.question_id === "automation_ceiling",
  );
  assert.deepEqual(automation.options.map((option) => option.option_id), [
    "suggest_only",
    "human_approval_required",
    "forbid_auto_execute",
  ]);
  let answered = chosen;
  for (const question of chosen.pairs[0].attribution_questions) {
    answered = recordAttribution(
      answered,
      pairId,
      question.question_id,
      question.options[0].option_id,
    );
  }
  assert.equal(Object.values(answered.pairs[0].attribution_answers).every(Boolean), true);
  const changed = recordPairChoice(answered, pairId, "B");
  assert.deepEqual(Object.values(changed.pairs[0].attribution_answers), [null, null, null, null, null]);
  assert.deepEqual(changed.pairs[0].chosen_path, changed.pairs[0].option_b.path);
});

test("matches-observation feedback never becomes customer sign-off", () => {
  const session = createChoiceFeedbackSession(
    buildChoiceFeedbackDeck(discoveryFromSample("positive-exact.csv")),
  );
  const before = JSON.stringify(session);
  const itemId = session.draft_items[0].item_id;
  const updated = recordDraftFeedback(session, itemId, "matches_observation");
  assert.equal(JSON.stringify(session), before);
  assert.equal(updated.draft_items[0].feedback, "matches_observation");
  assert.equal(updated.draft_items[0].customer_signed, false);
  assert.equal(updated.customer_signed, false);
  assert.equal(JSON.stringify(recordDraftFeedback(session, "missing", "matches_observation")), before);
  assert.equal(JSON.stringify(recordDraftFeedback(session, itemId, "signed")), before);
});

test("deck generation is deterministic and does not mutate discovery", () => {
  const discovery = discoveryFromSample("synthetic-quotation-events.csv");
  const before = JSON.stringify(discovery);
  const first = buildChoiceFeedbackDeck(discovery);
  const second = buildChoiceFeedbackDeck(discovery);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.equal(JSON.stringify(discovery), before);
});

test("first-difference attribution lists only observed count differences or the order difference", () => {
  const deck = buildChoiceFeedbackDeck(discoveryFromPaths([
    ["a", "b", "a"],
    ["a", "c"],
    ["x", "y"],
    ["y", "x"],
  ]));
  const countPair = deck.pairs.find((pair) => JSON.stringify(pair.option_a.path) === JSON.stringify(["a", "b", "a"]));
  const orderPair = deck.pairs.find((pair) => JSON.stringify(pair.option_a.path) === JSON.stringify(["x", "y"]));
  const options = (pair) => pair.attribution_questions[0].options.map((option) => option.option_id);
  assert.deepEqual(options(countPair), [
    "activity_count_differs:a",
    "activity_count_differs:b",
    "activity_count_differs:c",
    "unable_to_judge",
    "need_more_info",
  ]);
  assert.deepEqual(options(orderPair), [
    "activity_order_differs",
    "unable_to_judge",
    "need_more_info",
  ]);
});

test("deck and session carry deterministic no-model draft markers and the two local Agents", () => {
  const deck = buildChoiceFeedbackDeck(discoveryFromSample("positive-exact.csv"));
  const session = createChoiceFeedbackSession(deck);
  for (const value of [deck, session]) {
    assert.equal(value.method, "deterministic_rules");
    assert.equal(value.model_called, false);
    assert.equal(value.model_trained, false);
    assert.equal(value.dpo_executed, false);
    assert.equal(value.frequency_is_preference, false);
    assert.equal(value.customer_signed, false);
    assert.equal(value.department_inference, "not_inferred");
    assert.match(value.draft_label, /观测草案/);
    assert.match(value.draft_label, /未签认/);
    assert.match(value.draft_label, /不是客户现行 SOP/);
    assert.deepEqual(value.agents.map((agent) => agent.name), ["候选生成 Agent", "合作反馈 Agent"]);
    assert.equal(value.agents.every((agent) => agent.method === "deterministic_rules" && agent.model_called === false), true);
  }
});

test("offline artifact wires choice feedback after discovery and exposes the in-section controls", () => {
  const source = fs.readFileSync(path.join(root, "src/choice-feedback.js"), "utf8");
  for (const token of [
    "inner" + "HTML",
    "fetch" + "(",
    "local" + "Storage",
    "session" + "Storage",
    "document." + "cookie",
    "expires" + "_at",
    "function format" + "Base",
  ]) {
    assert.equal(source.includes(token), false, token);
  }

  const html = buildHtml();
  const markers = [
    "function createSessionGrantGate",
    "function ingestXlsxWorkbook",
    "function format" + "Base",
    "function parseQuoteWorkbenchInput",
    "function buildBusinessDiscoveryFromReport",
    "function buildChoiceFeedbackDeck",
    "function mountEvidenceBox",
  ];
  const positions = markers.map((marker) => html.indexOf(marker));
  assert.equal(positions.every((position) => position >= 0), true);
  assert.deepEqual(positions, [...positions].sort((left, right) => left - right));
  assert.match(html, /id: "choice-feedback"/);
  for (const label of [
    "候选生成 Agent",
    "合作反馈 Agent",
    "平局",
    "无法判断",
    "需要更多信息",
    "符合观测",
    "不符合",
    "本数据未覆盖",
    "暂不判断",
  ]) assert.equal(html.includes(label), true, label);
  assert.equal((html.match(new RegExp("buildQualityReportFromText\\(", "g")) || []).length, 2);
  assert.equal((html.match(new RegExp("buildEvidenceDrilldownFromReport\\(", "g")) || []).length, 2);
  assert.match(html, /connect-src 'none'/);
});

test("choice feedback screen maps observed activity labels without changing machine-coded records", () => {
  const ui = fs.readFileSync(path.join(root, "src/ui.js"), "utf8");
  assert.match(
    ui,
    /discovery\.architecture\.activity_nodes\.map\(\(node\) => \[node\.activity, node\.label\]\)/,
  );
  for (const sourcePath of [
    "formatPath(pair.option_a.path)",
    "formatPath(pair.option_b.path)",
    "formatAttributionOptionLabel(item)",
    "formatDraftItemScreenLabel(item)",
    "活动次数不同：",
    "SOP 步骤",
    "直接跟随：",
  ]) assert.equal(ui.includes(sourcePath), true, sourcePath);
  assert.equal(ui.includes('text: `A：${formatPath(pair.option_a.path)}`'), true);
  assert.equal(ui.includes('text: `B：${formatPath(pair.option_b.path)}`'), true);
});

test("rule induction screen uses Chinese audit fields and candidate main text", () => {
  const ui = fs.readFileSync(path.join(root, "src/ui.js"), "utf8");
  for (const label of [
    "配对题数",
    "已作答",
    "未作答",
    "明确选择",
    "平局",
    "保留缺口",
    "信息不足",
    "冲突数",
    "规则候选（草案）",
    "状态：",
    "冲突悬置",
  ]) assert.equal(ui.includes(label), true, label);
  assert.equal(ui.includes("formatRuleCandidateMainText(candidate)"), true);
  assert.equal(ui.includes('candidate.status === "draft" ? "草案"'), true);
});

test("customer-visible label UI preserves locked engines and textContent safety", async () => {
  const { createHash } = await import("node:crypto");
  const digest = (relativePath) => createHash("sha256")
    .update(fs.readFileSync(path.join(root, relativePath)))
    .digest("hex");
  assert.equal(
    digest("src/choice-feedback.js"),
    "713e70b5300b3d83e0b3b7aa9349f6d7b606d2a3d9895535fc9faa6e5c8bbf42",
  );
  assert.equal(
    digest("src/rule-induction.js"),
    "0bfabeb257848c4cb07a2af15880297784840fbc10511fe286c9e0c709897ca2",
  );
  const ui = fs.readFileSync(path.join(root, "src/ui.js"), "utf8");
  assert.equal(ui.includes("inner" + "HTML"), false);
});
