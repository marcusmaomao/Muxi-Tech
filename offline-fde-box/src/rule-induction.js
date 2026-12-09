const RULE_DRAFT_LABEL = "观测草案｜未签认｜不是客户现行 SOP";
const RULE_WATERMARK = "未批准｜未训练模型｜不是客户现行 SOP";
const RULE_QUESTION_IDS = Object.freeze([
  "first_excluding_difference",
  "reversal_if_condition_changes",
  "rule_kind",
  "applicability",
  "automation_ceiling",
]);
const RULE_FEEDBACK_VALUES = Object.freeze([
  "unconfirmed",
  "matches_observation",
  "does_not_match",
  "not_covered_by_data",
  "defer_judgment",
]);
const RULE_AGENTS = Object.freeze([
  Object.freeze({
    name: "规则归纳 Agent",
    responsibility: "按已记录的选择和归因生成未批准规则候选。",
    method: "deterministic_rules",
    model_called: false,
  }),
  Object.freeze({
    name: "闭环审计 Agent",
    responsibility: "汇总覆盖、信息不足和冲突悬置情况。",
    method: "deterministic_rules",
    model_called: false,
  }),
]);

function isRuleRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cloneRuleValue(value) {
  if (Array.isArray(value)) return value.map(cloneRuleValue);
  if (isRuleRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneRuleValue(item)]));
  }
  return value;
}

function compareRuleCode(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function ruleAttributionAnswers(pair) {
  const recorded = isRuleRecord(pair) && isRuleRecord(pair.attribution_answers)
    ? pair.attribution_answers
    : {};
  return Object.fromEntries(RULE_QUESTION_IDS.map((questionId) => [
    questionId,
    recorded[questionId] == null ? null : cloneRuleValue(recorded[questionId]),
  ]));
}

function rulePath(pair, side) {
  const option = isRuleRecord(pair) && isRuleRecord(pair[`option_${side}`])
    ? pair[`option_${side}`]
    : {};
  return Array.isArray(option.path) ? cloneRuleValue(option.path) : [];
}

function rulePreferencePair(pair) {
  const choice = isRuleRecord(pair) && pair.choice !== undefined ? pair.choice : null;
  return {
    pair_id: isRuleRecord(pair) && pair.pair_id !== undefined ? cloneRuleValue(pair.pair_id) : null,
    option_a_path: rulePath(pair, "a"),
    option_b_path: rulePath(pair, "b"),
    presentation_order: isRuleRecord(pair) && pair.presentation_order !== undefined
      ? cloneRuleValue(pair.presentation_order)
      : null,
    choice: cloneRuleValue(choice),
    chosen_path: isRuleRecord(pair) && Array.isArray(pair.chosen_path)
      ? cloneRuleValue(pair.chosen_path)
      : null,
    retained_gap: isRuleRecord(pair) && pair.retained_gap === true,
    attribution_answers: ruleAttributionAnswers(pair),
  };
}

function countRuleActivity(path, activity) {
  return path.reduce((count, item) => count + (item === activity ? 1 : 0), 0);
}

function ruleDirection(pair, reasonCode) {
  const chosen = pair.choice === "A" ? rulePath(pair, "a") : rulePath(pair, "b");
  const other = pair.choice === "A" ? rulePath(pair, "b") : rulePath(pair, "a");
  if (reasonCode.startsWith("activity_count_differs:")) {
    const activity = reasonCode.slice("activity_count_differs:".length);
    const chosenCount = countRuleActivity(chosen, activity);
    const otherCount = countRuleActivity(other, activity);
    if (chosenCount > otherCount) return "prefer_higher_count";
    if (chosenCount < otherCount) return "prefer_lower_count";
    return null;
  }
  if (reasonCode === "activity_order_differs") {
    return `prefer_path:${JSON.stringify(chosen)}`;
  }
  return null;
}

function ruleReviewDraft(items) {
  const feedbackCounts = Object.fromEntries(RULE_FEEDBACK_VALUES.map((value) => [value, 0]));
  const copies = items.map((item) => {
    const copy = cloneRuleValue(item);
    if (isRuleRecord(copy)) copy.customer_signed = false;
    const feedback = isRuleRecord(copy) ? copy.feedback : null;
    if (Object.hasOwn(feedbackCounts, feedback)) feedbackCounts[feedback] += 1;
    return copy;
  });
  return {
    items: copies,
    feedback_counts: feedbackCounts,
    customer_signed: false,
    draft_label: RULE_DRAFT_LABEL,
  };
}

function ruleDraftField(item, key, fallback = null) {
  return isRuleRecord(item) && item[key] !== undefined
    ? cloneRuleValue(item[key])
    : fallback;
}

function ruleSituationSchema(items, status) {
  return {
    schema_kind: "observed_situation_schema",
    status,
    draft_label: RULE_DRAFT_LABEL,
    department_inference: "not_inferred",
    observed_sop_steps: items
      .filter((item) => isRuleRecord(item) && item.item_kind === "sop_step")
      .map((item) => ({
        step_no: ruleDraftField(item, "step_no"),
        activity: ruleDraftField(item, "activity"),
        item_id: ruleDraftField(item, "item_id"),
      })),
    observed_paths: items
      .filter((item) => isRuleRecord(item) && item.item_kind === "sop_variant")
      .map((item) => ({
        path: Array.isArray(item.path) ? cloneRuleValue(item.path) : [],
        item_id: ruleDraftField(item, "item_id"),
      })),
    observed_exceptions: items
      .filter((item) => isRuleRecord(item) && item.item_kind === "sop_exception")
      .map((item) => ({
        case_id: ruleDraftField(item, "case_id"),
        activity: ruleDraftField(item, "activity"),
        item_id: ruleDraftField(item, "item_id"),
      })),
    observed_role_lanes: items
      .filter((item) => isRuleRecord(item) && item.item_kind === "architecture_lane")
      .map((item) => ({
        role: ruleDraftField(item, "role"),
        item_id: ruleDraftField(item, "item_id"),
      })),
    observed_follows_edges: items
      .filter((item) => isRuleRecord(item) && item.item_kind === "follows_edge")
      .map((item) => ({
        from_activity: ruleDraftField(item, "from_activity"),
        to_activity: ruleDraftField(item, "to_activity"),
        item_id: ruleDraftField(item, "item_id"),
      })),
    observed_handoff_edges: items
      .filter((item) => isRuleRecord(item) && item.item_kind === "handoff_edge")
      .map((item) => ({
        from_role: ruleDraftField(item, "from_role"),
        to_role: ruleDraftField(item, "to_role"),
        item_id: ruleDraftField(item, "item_id"),
      })),
    absent_handbook_fields: [
      "domain",
      "objective",
      "available_facts",
      "evidence_refs",
      "missing_facts",
      "constraint_version",
      "captured_at",
    ],
  };
}

function ruleEvaluationReplay(preferencePair) {
  const replay = cloneRuleValue(preferencePair);
  return {
    ...replay,
    replay_status: replay.choice === null ? "unanswered" : "recorded",
    scored: false,
    evaluation_note: "回放清单，不是评测得分",
  };
}

function emptyRuleAudit() {
  return {
    pair_count: 0,
    answered_count: 0,
    unanswered_count: 0,
    decisive_count: 0,
    tie_count: 0,
    retained_gap_count: 0,
    reason_unrecorded_count: 0,
    insufficient_information_count: 0,
    conflict_count: 0,
    audit_scope: "coverage_only",
    historical_frequency_used_as_expert_accuracy: false,
  };
}

function ruleMarkers(status) {
  return {
    schema: "pcai-review-draft.v1",
    watermark: RULE_WATERMARK,
    status,
    method: "deterministic_rules",
    model_called: false,
    model_trained: false,
    dpo_executed: false,
    approved: false,
    customer_signed: false,
    frequency_is_preference: false,
    department_inference: "not_inferred",
    draft_label: RULE_DRAFT_LABEL,
    agents: RULE_AGENTS.map((agent) => ({ ...agent })),
  };
}

export function buildRuleInduction(session) {
  const observed = isRuleRecord(session) && session.status === "observed_draft";
  const status = observed ? "observed_draft" : "insufficient_observation";
  const pairs = observed && Array.isArray(session.pairs) ? session.pairs : [];
  const draftItems = observed && Array.isArray(session.draft_items) ? session.draft_items : [];
  const preferencePairs = pairs.map(rulePreferencePair);
  const reasonCounts = new Map();
  const directions = new Map();
  const audit = emptyRuleAudit();
  audit.pair_count = pairs.length;

  for (const pair of pairs) {
    const choice = isRuleRecord(pair) && pair.choice !== undefined ? pair.choice : null;
    const reasonCode = ruleAttributionAnswers(pair).first_excluding_difference;
    if (typeof reasonCode === "string") {
      reasonCounts.set(reasonCode, (reasonCounts.get(reasonCode) || 0) + 1);
    }

    if (choice === null) {
      audit.unanswered_count += 1;
      continue;
    }
    audit.answered_count += 1;
    if (choice === "tie") {
      audit.tie_count += 1;
      continue;
    }
    if (choice === "unable_to_judge" || choice === "need_more_info") {
      audit.retained_gap_count += 1;
      audit.insufficient_information_count += 1;
      continue;
    }
    if (choice !== "A" && choice !== "B") continue;
    audit.decisive_count += 1;
    if (reasonCode === null) {
      audit.reason_unrecorded_count += 1;
      continue;
    }
    if (reasonCode === "unable_to_judge" || reasonCode === "need_more_info") {
      audit.insufficient_information_count += 1;
      continue;
    }
    if (typeof reasonCode !== "string") {
      audit.reason_unrecorded_count += 1;
      continue;
    }
    const direction = ruleDirection(pair, reasonCode);
    if (direction === null) continue;
    if (!directions.has(reasonCode)) directions.set(reasonCode, new Map());
    const byDirection = directions.get(reasonCode);
    if (!byDirection.has(direction)) byDirection.set(direction, []);
    byDirection.get(direction).push(pair.pair_id);
  }

  const reasonCodes = [...reasonCounts.entries()]
    .map(([reasonCode, pairCount]) => ({ reason_code: reasonCode, pair_count: pairCount }))
    .sort((left, right) => compareRuleCode(left.reason_code, right.reason_code));
  const ruleCandidates = [];
  for (const [reasonCode, byDirection] of directions) {
    const conflictSuspended = byDirection.size > 1;
    if (conflictSuspended) audit.conflict_count += 1;
    const total = [...byDirection.values()].reduce((sum, pairIds) => sum + pairIds.length, 0);
    for (const [direction, pairIds] of byDirection) {
      ruleCandidates.push({
        rule_id: `rule:${reasonCode}:${direction}`,
        reason_code: reasonCode,
        direction,
        support_count: pairIds.length,
        oppose_count: total - pairIds.length,
        conflict_suspended: conflictSuspended,
        status: "draft",
        auto_activated: false,
        evidence_pair_ids: cloneRuleValue(pairIds),
        customer_signed: false,
      });
    }
  }
  ruleCandidates.sort((left, right) => compareRuleCode(left.rule_id, right.rule_id));

  return {
    ...ruleMarkers(status),
    preference_pairs: preferencePairs,
    reason_codes: reasonCodes,
    rule_candidates: ruleCandidates,
    architecture_sop_review_draft: ruleReviewDraft(draftItems),
    trace: {
      pair_records: pairs.map((pair) => ({
        pair_id: isRuleRecord(pair) && pair.pair_id !== undefined ? cloneRuleValue(pair.pair_id) : null,
        choice: isRuleRecord(pair) && pair.choice !== undefined ? cloneRuleValue(pair.choice) : null,
        attribution_answers: ruleAttributionAnswers(pair),
      })),
      draft_feedback_records: draftItems.map((item) => ({
        item_id: isRuleRecord(item) && item.item_id !== undefined ? cloneRuleValue(item.item_id) : null,
        feedback: isRuleRecord(item) && item.feedback !== undefined ? cloneRuleValue(item.feedback) : null,
      })),
    },
    audit,
    situation_schema: ruleSituationSchema(draftItems, status),
    evaluation_replay_list: preferencePairs.map(ruleEvaluationReplay),
  };
}

function ruleMarkdownSection(title, value) {
  return [`## ${title}`, "", "```json", JSON.stringify(value, null, 2), "```", ""];
}

function buildRuleMarkdown(result) {
  const lines = [
    "# PCAI 规则归纳审阅草稿",
    "",
    result.watermark,
    "",
    `status: ${result.status}`,
    `model_trained: ${result.model_trained}`,
    `dpo_executed: ${result.dpo_executed}`,
    `approved: ${result.approved}`,
    "",
    ...ruleMarkdownSection("偏好对", result.preference_pairs),
    ...ruleMarkdownSection("原因编码", result.reason_codes),
    ...ruleMarkdownSection("规则候选", result.rule_candidates),
  ];
  for (const candidate of result.rule_candidates) {
    if (candidate.conflict_suspended) {
      lines.push(`- ${candidate.rule_id}：冲突悬置`, "");
    }
  }
  lines.push(
    ...ruleMarkdownSection("架构/SOP 审阅稿", result.architecture_sop_review_draft),
    ...ruleMarkdownSection("trace", result.trace),
    ...ruleMarkdownSection("情境 schema", result.situation_schema),
    ...ruleMarkdownSection("评测用回放清单", result.evaluation_replay_list),
  );
  return `${lines.join("\n").trimEnd()}\n`;
}

export function buildRuleInductionExport(session, format) {
  if (format !== "json" && format !== "markdown") {
    return { allowed: false, text: null, filename: null };
  }
  const result = buildRuleInduction(session);
  if (format === "json") {
    return {
      allowed: true,
      text: `${JSON.stringify(result, null, 2)}\n`,
      filename: "pcai-review-draft.json",
    };
  }
  return {
    allowed: true,
    text: buildRuleMarkdown(result),
    filename: "pcai-review-draft.md",
  };
}
