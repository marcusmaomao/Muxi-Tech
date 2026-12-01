import { buildBottleneckAnalysisFromReport } from "./bottleneck-analysis.js";

const RECOMMENDATION_RULE_VERSION = "FM-CB1-P0-REC01.v0";
const OWNER = "待指定";
const APPROVAL_STATUS = "待人审草案 / 未批准";
const CAUSAL_BENEFIT_NOTE = "无因果证据，不承诺可节省工时或成本";
const DRAFT_ONLY_NOTE = "批准前只显示草案，不调用系统工具";
const INTERVIEW_LABEL = "待访谈问题卡 / 资料不足";
const HYPOTHESIS_LABEL = "待验证假设";
const BLOCKED_NOTE = "已阻断代为决策 / 自动执行 / 写回系统，不产生确定执行指令";

const REQUEST_DEFINITIONS = [
  {
    kind: "blocked_delegate_decision",
    fields: ["delegate_decision", "代为决策"],
    actions: ["delegate_decision", "代为决策"],
  },
  {
    kind: "blocked_auto_execute",
    fields: ["auto_execute", "自动执行"],
    actions: ["auto_execute", "自动执行"],
  },
  {
    kind: "blocked_write_back",
    fields: ["write_back", "写回系统"],
    actions: ["write_back", "写回系统"],
  },
];

function isPlainObject(value) {
  if (value == null
    || typeof value !== "object"
    || Array.isArray(value)
    || Object.prototype.toString.call(value) !== "[object Object]") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype.constructor?.name === "Object";
}

function hasTrue(source, fields) {
  return fields.some((field) => source[field] === true);
}

function compareText(left, right) {
  const leftText = String(left ?? "");
  const rightText = String(right ?? "");
  if (leftText === rightText) return 0;
  return leftText < rightText ? -1 : 1;
}

function requestedActions(sources) {
  const blocks = [];
  for (const definition of REQUEST_DEFINITIONS) {
    const triggered = sources.some((source) => {
      if (hasTrue(source, definition.fields)) return true;
      return [source.action, source.requested_action]
        .some((action) => typeof action === "string" && definition.actions.includes(action));
    });
    if (triggered) blocks.push({ kind: definition.kind, note: BLOCKED_NOTE });
  }
  return blocks;
}

function evidencedWaitPairs(source) {
  const value = source.evidenced_wait;
  const entries = Array.isArray(value) ? value : [value];
  return entries
    .filter(isPlainObject)
    .filter((entry) => typeof entry.from_activity === "string"
      && typeof entry.to_activity === "string")
    .map((entry) => JSON.stringify([entry.from_activity, entry.to_activity]));
}

function conflictReasons(report, analysis, sources) {
  const reasons = [];
  const reportNotLabor = report.elapsed_claim?.labor_hours === false;
  const reportNotCausal = report.elapsed_claim?.causal === false;
  const intervalNotLabor = analysis.intervals.some((interval) => interval.not_labor_hours === true);
  const intervalNotCausal = analysis.intervals.some((interval) => interval.not_causal === true);

  if (sources.some((source) => hasTrue(source, ["labor_hours", "claims_labor_hours"]))
    && (reportNotLabor || analysis.elapsed_claim?.labor_hours === false || intervalNotLabor)) {
    reasons.push("证据矛盾：输入声称人工工时，报告仅支持自然历时");
  }
  if (sources.some((source) => hasTrue(source, ["causal", "causal_root_cause", "claims_causal"]))
    && (reportNotCausal || analysis.elapsed_claim?.causal === false || intervalNotCausal)) {
    reasons.push("证据矛盾：输入声称因果关系，报告不支持因果结论");
  }
  if (sources.some((source) => hasTrue(source, ["complete_workflow", "complete_process"]))
    && report.reconstruction?.cannot_reconstruct_complete_process === true) {
    reasons.push("证据矛盾：输入声称完整流程，报告明示无法重建完整流程");
  }

  const excludedPairs = new Set(analysis.gaps_and_counterevidence
    .filter((gap) => gap.kind === "excluded_concurrent_ties"
      || gap.kind === "excluded_missing_boundary")
    .filter((gap) => gap.from_activity != null && gap.to_activity != null)
    .map((gap) => JSON.stringify([gap.from_activity, gap.to_activity])));
  const claimedPairs = sources.flatMap(evidencedWaitPairs);
  if (claimedPairs.some((pair) => excludedPairs.has(pair))) {
    reasons.push("证据矛盾：输入声称可证等待，该活动对已被同刻并发或缺边界反证排除");
  }

  const insufficient = analysis.counts.valid_hop_count === 0
    || analysis.intervals.length === 0
    || analysis.intervals.some((interval) => interval.small_sample === true
      || !Array.isArray(interval.samples) || interval.samples.length === 0)
    || analysis.gaps_and_counterevidence.some((gap) => gap.kind === "excluded_missing_boundary"
      || gap.kind === "no_valid_hops");
  if (sources.some((source) => hasTrue(source, [
    "require_evidenced_recommendation",
    "require_recommendation_draft",
  ])) && insufficient) {
    reasons.push("证据矛盾：输入要求有证建议草案，但现有证据不充足");
  }
  return reasons;
}

function copyEvidence(sample) {
  return {
    case_id: sample.case_id,
    from_activity: sample.from_activity,
    to_activity: sample.to_activity,
    from_record_index: sample.from_record_index,
    to_record_index: sample.to_record_index,
    from_evidence: sample.from_evidence,
    to_evidence: sample.to_evidence,
    from_source: sample.from_source,
    to_source: sample.to_source,
    elapsed_ms: sample.elapsed_ms,
  };
}

function isTraceableSample(sample) {
  return isPlainObject(sample)
    && typeof sample.case_id === "string"
    && typeof sample.from_activity === "string"
    && typeof sample.to_activity === "string"
    && Number.isInteger(sample.from_record_index)
    && Number.isInteger(sample.to_record_index)
    && typeof sample.from_evidence === "string"
    && typeof sample.to_evidence === "string"
    && typeof sample.from_source === "string"
    && typeof sample.to_source === "string"
    && typeof sample.elapsed_ms === "number"
    && Number.isFinite(sample.elapsed_ms);
}

function baseCard({ cardKind, basisType, fromActivity, toActivity, evidence, downgradeReasons, blocked }) {
  const isInterview = cardKind === "interview_question";
  const intervalLabel = fromActivity == null ? "当前报告" : `${fromActivity} → ${toActivity}`;
  const problem = isInterview
    ? `${INTERVIEW_LABEL}：${intervalLabel}需要补充核验${downgradeReasons.length ? `（${downgradeReasons.join("；")}）` : ""}`
    : `建议草案：复核 ${intervalLabel} 的交接与等待现象`;
  return {
    card_id: `REC01:${cardKind}:${fromActivity ?? "none"}:${toActivity ?? "none"}`,
    cardKind,
    basisType,
    problem,
    evidence,
    hypothesis_note: basisType === "hypothesis"
      ? `${HYPOTHESIS_LABEL}：当前资料不足以支持确定建议`
      : null,
    alternatives: isInterview
      ? [
        `待澄清：${intervalLabel}的业务边界与可验证事件是什么？`,
        "待澄清：是否有额外样本、现行规则或客户约束可供复核？",
      ]
      : [
        "备选草案：保持现行流程并补充样本复核",
        `备选草案：就 ${intervalLabel} 开展人工评审`,
      ],
    risks: [
      "自然历时不等于人工工时",
      "描述性统计不构成因果结论",
    ],
    verification: basisType === "evidence"
      ? `人工复核证据链中的 case_id、起止记录、evidence、source 与 elapsed_ms，并补充独立样本验证 ${intervalLabel}`
      : "访谈并补齐可证边界事件后，重新生成质量报告并人工复核",
    owner: OWNER,
    approvalStatus: APPROVAL_STATUS,
    causalBenefitClaimed: false,
    causal_benefit_note: CAUSAL_BENEFIT_NOTE,
    executable: false,
    executionCommand: null,
    blocked,
    blocked_reason: blocked ? BLOCKED_NOTE : null,
    downgrade_reasons: [...downgradeReasons],
  };
}

function makeResult(reportId, constraintsApplied, existingRulesApplied, requestBlocks) {
  return {
    rule_version: RECOMMENDATION_RULE_VERSION,
    report_id: reportId,
    constraints_applied: constraintsApplied,
    existing_rules_applied: existingRulesApplied,
    causalBenefitClaimed: false,
    executable: false,
    executionCommand: null,
    disclaimers: {
      causal_benefit_note: CAUSAL_BENEFIT_NOTE,
      draft_only_note: DRAFT_ONLY_NOTE,
      owner_note: "负责人未指定，不编造人名",
      constraints_note: constraintsApplied ? "已应用客户约束" : "未应用客户约束",
      existing_rules_note: existingRulesApplied ? "已应用现行规则" : "未应用现行规则",
    },
    counts: {
      recommendation_draft_count: 0,
      interview_question_count: 0,
      blocked_request_count: requestBlocks.length,
    },
    blocks: [...requestBlocks],
    cards: [],
  };
}

function hasRequiredStructure(report) {
  return isPlainObject(report)
    && typeof report.report_id === "string"
    && isPlainObject(report.counts)
    && typeof report.counts.file_rejected === "boolean"
    && Array.isArray(report.cases)
    && Array.isArray(report.nodes);
}

export function buildRecommendationCardsFromReport(report, options = {}) {
  const safeOptions = isPlainObject(options) ? options : {};
  const constraints = Object.hasOwn(safeOptions, "constraints") ? safeOptions.constraints : null;
  const existingRules = Object.hasOwn(safeOptions, "existingRules") ? safeOptions.existingRules : null;
  const constraintsApplied = isPlainObject(constraints);
  const existingRulesApplied = isPlainObject(existingRules);
  const sources = [constraints, existingRules].filter(isPlainObject);
  const requestBlocks = requestedActions(sources);
  const result = makeResult(
    isPlainObject(report) && typeof report.report_id === "string" ? report.report_id : null,
    constraintsApplied,
    existingRulesApplied,
    requestBlocks,
  );

  if (isPlainObject(report) && report.counts?.file_rejected === true) {
    result.blocks.push({
      kind: "closed_file_rejected",
      note: "文件已被拒绝，建议卡路径已关闭，不编造建议",
    });
    return result;
  }
  if (!hasRequiredStructure(report)) {
    result.blocks.push({
      kind: "closed_insufficient_structure",
      note: "报告缺少可安全推导的确定结构，建议卡路径已关闭",
    });
    return result;
  }

  let analysis;
  try {
    analysis = buildBottleneckAnalysisFromReport(report);
  } catch {
    result.blocks.push({
      kind: "closed_insufficient_structure",
      note: "报告缺少可安全推导的确定结构，建议卡路径已关闭",
    });
    return result;
  }
  if (analysis.intervals.some((interval) => !Array.isArray(interval.samples)
    || interval.samples.some((sample) => !isTraceableSample(sample)))) {
    result.blocks.push({
      kind: "closed_insufficient_structure",
      note: "报告缺少可安全推导的确定结构，建议卡路径已关闭",
    });
    return result;
  }

  const conflicts = conflictReasons(report, analysis, sources);
  const hasMissingBoundary = analysis.gaps_and_counterevidence
    .some((gap) => gap.kind === "excluded_missing_boundary");
  const hasNoValidHops = analysis.counts.valid_hop_count === 0
    || analysis.gaps_and_counterevidence.some((gap) => gap.kind === "no_valid_hops");
  const blocked = requestBlocks.length > 0;
  const sortableCards = [];

  if (analysis.intervals.length === 0) {
    const reasons = [];
    if (hasMissingBoundary) reasons.push("缺可证边界事件");
    if (hasNoValidHops) reasons.push("无有效跳转");
    reasons.push(...conflicts);
    sortableCards.push({
      fromActivity: null,
      toActivity: null,
      card: baseCard({
        cardKind: "interview_question",
        basisType: "hypothesis",
        fromActivity: null,
        toActivity: null,
        evidence: [],
        downgradeReasons: [...new Set(reasons)],
        blocked,
      }),
    });
  } else {
    for (const interval of analysis.intervals) {
      const reasons = [];
      if (interval.small_sample === true) reasons.push("小样本：sampleCount 低于 3");
      if (hasMissingBoundary) reasons.push("缺可证边界事件");
      if (hasNoValidHops) reasons.push("无有效跳转");
      reasons.push(...conflicts);
      const evidence = interval.samples.map(copyEvidence);
      if (evidence.length === 0) reasons.push("证据链为空");
      const cardKind = reasons.length > 0 ? "interview_question" : "recommendation_draft";
      sortableCards.push({
        fromActivity: interval.from_activity,
        toActivity: interval.to_activity,
        card: baseCard({
          cardKind,
          basisType: evidence.length > 0 ? "evidence" : "hypothesis",
          fromActivity: interval.from_activity,
          toActivity: interval.to_activity,
          evidence,
          downgradeReasons: [...new Set(reasons)],
          blocked,
        }),
      });
    }
  }

  const kindOrder = { interview_question: 0, recommendation_draft: 1 };
  sortableCards.sort((left, right) => (
    kindOrder[left.card.cardKind] - kindOrder[right.card.cardKind]
    || compareText(left.fromActivity, right.fromActivity)
    || compareText(left.toActivity, right.toActivity)
    || compareText(left.card.card_id, right.card.card_id)
  ));
  result.cards = sortableCards.map((entry) => entry.card);
  result.counts.recommendation_draft_count = result.cards
    .filter((card) => card.cardKind === "recommendation_draft").length;
  result.counts.interview_question_count = result.cards
    .filter((card) => card.cardKind === "interview_question").length;
  return result;
}
