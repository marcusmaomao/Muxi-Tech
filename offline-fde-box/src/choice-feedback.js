const CHOICE_DRAFT_LABEL = "观测草案｜未签认｜不是客户现行 SOP";
const CHOICE_PAIR_VALUES = Object.freeze(["A", "B", "tie", "unable_to_judge", "need_more_info"]);
const CHOICE_FEEDBACK_VALUES = Object.freeze([
  "matches_observation",
  "does_not_match",
  "not_covered_by_data",
  "defer_judgment",
]);
const CHOICE_QUESTION_IDS = Object.freeze([
  "first_excluding_difference",
  "reversal_if_condition_changes",
  "rule_kind",
  "applicability",
  "automation_ceiling",
]);
const CHOICE_AGENTS = Object.freeze([
  Object.freeze({
    name: "候选生成 Agent",
    responsibility: "从观测路径变体构造最小差异配对题卡。",
    method: "deterministic_rules",
    model_called: false,
  }),
  Object.freeze({
    name: "合作反馈 Agent",
    responsibility: "记录配对选择、归因选择与架构/SOP 草案反馈。",
    method: "deterministic_rules",
    model_called: false,
  }),
]);

function isChoiceRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cloneChoiceValue(value) {
  if (Array.isArray(value)) return value.map(cloneChoiceValue);
  if (isChoiceRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneChoiceValue(item)]));
  }
  return value;
}

function compareChoiceCode(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function choiceMarkers(status) {
  return {
    status,
    method: "deterministic_rules",
    model_called: false,
    model_trained: false,
    dpo_executed: false,
    frequency_is_preference: false,
    customer_signed: false,
    department_inference: "not_inferred",
    draft_label: CHOICE_DRAFT_LABEL,
    agents: CHOICE_AGENTS.map((agent) => ({ ...agent })),
  };
}

function choiceOption(optionId, label) {
  return { option_id: optionId, label };
}

function countChoiceActivities(path) {
  const counts = new Map();
  for (const activity of path) counts.set(activity, (counts.get(activity) || 0) + 1);
  return counts;
}

function choiceFirstDifferenceOptions(leftPath, rightPath) {
  const left = countChoiceActivities(leftPath);
  const right = countChoiceActivities(rightPath);
  const activities = [...new Set([...left.keys(), ...right.keys()])].sort(compareChoiceCode);
  const differing = activities.filter(
    (activity) => (left.get(activity) || 0) !== (right.get(activity) || 0),
  );
  const options = differing.length > 0
    ? differing.map((activity) => choiceOption(
      `activity_count_differs:${activity}`,
      `活动次数不同：${activity}`,
    ))
    : [choiceOption("activity_order_differs", "活动顺序不同")];
  options.push(
    choiceOption("unable_to_judge", "无法判断"),
    choiceOption("need_more_info", "需要更多信息"),
  );
  return options;
}

function choiceAttributionQuestions(leftPath, rightPath) {
  return [
    {
      question_id: "first_excluding_difference",
      label: "哪个观测差异首先用于排除另一侧？",
      options: choiceFirstDifferenceOptions(leftPath, rightPath),
    },
    {
      question_id: "reversal_if_condition_changes",
      label: "条件变化是否会反转选择？",
      options: [
        choiceOption("would_reverse", "条件变化会反转"),
        choiceOption("would_not_reverse", "条件变化不会反转"),
        choiceOption("unable_to_judge", "无法判断"),
        choiceOption("need_more_info", "需要更多信息"),
      ],
    },
    {
      question_id: "rule_kind",
      label: "这次选择更接近哪类规则？",
      options: [
        choiceOption("hard_rule", "硬规则"),
        choiceOption("preference", "优先倾向"),
        choiceOption("current_default", "当前默认"),
        choiceOption("unknown", "未知"),
      ],
    },
    {
      question_id: "applicability",
      label: "这次判断适用于什么范围？",
      options: [
        choiceOption("this_pair_only", "仅本对观测路径"),
        choiceOption("same_observed_paths_in_this_import", "本次导入中的同类观测路径"),
        choiceOption("unable_to_judge", "无法判断"),
        choiceOption("need_more_info", "需要更多信息"),
      ],
    },
    {
      question_id: "automation_ceiling",
      label: "这类判断允许的自动化上限是什么？",
      options: [
        choiceOption("suggest_only", "仅建议"),
        choiceOption("human_approval_required", "必须人工审批"),
        choiceOption("forbid_auto_execute", "禁止自动执行"),
      ],
    },
  ];
}

function blankChoiceAttributionAnswers() {
  return Object.fromEntries(CHOICE_QUESTION_IDS.map((questionId) => [questionId, null]));
}

function choiceLevenshtein(left, right) {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 0; leftIndex < left.length; leftIndex += 1) {
    const current = [leftIndex + 1];
    for (let rightIndex = 0; rightIndex < right.length; rightIndex += 1) {
      current.push(Math.min(
        current[rightIndex] + 1,
        previous[rightIndex + 1] + 1,
        previous[rightIndex] + (left[leftIndex] === right[rightIndex] ? 0 : 1),
      ));
    }
    previous = current;
  }
  return previous[right.length];
}

function choiceObservedPaths(discovery) {
  const variants = isChoiceRecord(discovery.sop) && Array.isArray(discovery.sop.variants)
    ? discovery.sop.variants
    : [];
  const bySignature = new Map();
  for (const variant of variants) {
    if (!isChoiceRecord(variant) || !Array.isArray(variant.path)) continue;
    const path = variant.path.filter((activity) => typeof activity === "string");
    if (path.length !== variant.path.length) continue;
    const signature = JSON.stringify(path);
    if (!bySignature.has(signature)) bySignature.set(signature, { path, signature });
  }
  return [...bySignature.values()].sort((left, right) => compareChoiceCode(left.signature, right.signature));
}

function buildChoicePairs(paths) {
  if (paths.length < 2) return [];
  const distances = Array.from({ length: paths.length }, () => Array(paths.length).fill(0));
  const nearest = Array(paths.length).fill(Number.POSITIVE_INFINITY);
  for (let left = 0; left < paths.length; left += 1) {
    for (let right = left + 1; right < paths.length; right += 1) {
      const distance = choiceLevenshtein(paths[left].path, paths[right].path);
      distances[left][right] = distance;
      distances[right][left] = distance;
      nearest[left] = Math.min(nearest[left], distance);
      nearest[right] = Math.min(nearest[right], distance);
    }
  }

  const pairs = [];
  for (let left = 0; left < paths.length; left += 1) {
    for (let right = left + 1; right < paths.length; right += 1) {
      const distance = distances[left][right];
      if (distance !== nearest[left] && distance !== nearest[right]) continue;
      const optionA = { path: [...paths[left].path] };
      const optionB = { path: [...paths[right].path] };
      pairs.push({
        pair_id: `pair:${JSON.stringify([optionA.path, optionB.path])}`,
        option_a: optionA,
        option_b: optionB,
        presentation_order: "AB",
        difference_distance: distance,
        choice_options: [...CHOICE_PAIR_VALUES],
        attribution_questions: choiceAttributionQuestions(optionA.path, optionB.path),
        frequency_is_preference: false,
        dominant_path_marked_correct: false,
      });
    }
  }
  return pairs;
}

function choiceListAt(discovery, group, field) {
  return isChoiceRecord(discovery[group]) && Array.isArray(discovery[group][field])
    ? discovery[group][field]
    : [];
}

function choiceDraftItem(itemKind, itemId, label, details) {
  return {
    item_id: itemId,
    item_kind: itemKind,
    label,
    ...details,
    feedback: "unconfirmed",
    customer_signed: false,
  };
}

function buildChoiceDraftItems(discovery) {
  const items = [];
  for (const step of choiceListAt(discovery, "sop", "steps")) {
    items.push(choiceDraftItem(
      "sop_step",
      `sop_step:${step.step_no}:${step.activity}`,
      `SOP 步骤 ${step.step_no}：${step.activity}`,
      { step_no: step.step_no, activity: step.activity },
    ));
  }
  for (const variant of choiceListAt(discovery, "sop", "variants")) {
    const path = Array.isArray(variant.path) ? [...variant.path] : [];
    items.push(choiceDraftItem(
      "sop_variant",
      `sop_variant:${JSON.stringify(path)}`,
      `SOP 观测路径：${path.join(" → ")}`,
      { path },
    ));
  }
  for (const item of choiceListAt(discovery, "sop", "exceptions")) {
    items.push(choiceDraftItem(
      "sop_exception",
      `sop_exception:${item.case_id}:${item.activity}`,
      `SOP 观测例外：${item.case_id} / ${item.activity}`,
      { case_id: item.case_id, activity: item.activity },
    ));
  }
  for (const lane of choiceListAt(discovery, "architecture", "lanes")) {
    items.push(choiceDraftItem(
      "architecture_lane",
      `architecture_lane:${lane.role}`,
      `架构泳道：${lane.role}`,
      { role: lane.role },
    ));
  }
  for (const edge of choiceListAt(discovery, "architecture", "follows_edges")) {
    items.push(choiceDraftItem(
      "follows_edge",
      `follows_edge:${edge.from_activity}:${edge.to_activity}`,
      `直接跟随：${edge.from_activity} → ${edge.to_activity}`,
      { from_activity: edge.from_activity, to_activity: edge.to_activity },
    ));
  }
  for (const edge of choiceListAt(discovery, "architecture", "handoff_edges")) {
    items.push(choiceDraftItem(
      "handoff_edge",
      `handoff_edge:${edge.from_role}:${edge.to_role}`,
      `角色交接：${edge.from_role} → ${edge.to_role}`,
      { from_role: edge.from_role, to_role: edge.to_role },
    ));
  }
  return items;
}

export function buildChoiceFeedbackDeck(discovery) {
  if (!isChoiceRecord(discovery) || discovery.status !== "observed_draft") {
    return { ...choiceMarkers("insufficient_observation"), pairs: [], draft_items: [] };
  }
  const paths = choiceObservedPaths(discovery);
  const deck = {
    ...choiceMarkers("observed_draft"),
    pairs: buildChoicePairs(paths),
    draft_items: buildChoiceDraftItems(discovery),
  };
  if (paths.length < 2) deck.pair_gap = "fewer_than_two_observed_paths";
  return deck;
}

export function createChoiceFeedbackSession(deck) {
  const status = isChoiceRecord(deck) && deck.status === "observed_draft"
    ? "observed_draft"
    : "insufficient_observation";
  const session = {
    ...choiceMarkers(status),
    pairs: status === "observed_draft" && Array.isArray(deck.pairs)
      ? deck.pairs.map((pair) => ({
        ...cloneChoiceValue(pair),
        choice: null,
        chosen_path: null,
        retained_gap: false,
        attribution_answers: blankChoiceAttributionAnswers(),
      }))
      : [],
    draft_items: status === "observed_draft" && Array.isArray(deck.draft_items)
      ? cloneChoiceValue(deck.draft_items)
      : [],
  };
  if (isChoiceRecord(deck) && typeof deck.pair_gap === "string") session.pair_gap = deck.pair_gap;
  return session;
}

export function recordPairChoice(session, pairId, choice) {
  const next = cloneChoiceValue(session);
  if (!isChoiceRecord(next) || !Array.isArray(next.pairs) || !CHOICE_PAIR_VALUES.includes(choice)) return next;
  const pair = next.pairs.find((item) => item.pair_id === pairId);
  if (!pair) return next;
  if (pair.choice !== choice) pair.attribution_answers = blankChoiceAttributionAnswers();
  pair.choice = choice;
  pair.chosen_path = choice === "A"
    ? cloneChoiceValue(pair.option_a.path)
    : choice === "B"
      ? cloneChoiceValue(pair.option_b.path)
      : null;
  pair.retained_gap = choice === "unable_to_judge" || choice === "need_more_info";
  return next;
}

export function recordAttribution(session, pairId, questionId, optionId) {
  const next = cloneChoiceValue(session);
  if (!isChoiceRecord(next) || !Array.isArray(next.pairs)) return next;
  const pair = next.pairs.find((item) => item.pair_id === pairId);
  if (!pair || pair.choice == null || !Array.isArray(pair.attribution_questions)) return next;
  const question = pair.attribution_questions.find((item) => item.question_id === questionId);
  if (!question || !Array.isArray(question.options)) return next;
  if (!question.options.some((item) => item.option_id === optionId)) return next;
  if (!isChoiceRecord(pair.attribution_answers)) pair.attribution_answers = blankChoiceAttributionAnswers();
  pair.attribution_answers[questionId] = optionId;
  return next;
}

export function recordDraftFeedback(session, itemId, choice) {
  const next = cloneChoiceValue(session);
  if (!isChoiceRecord(next) || !Array.isArray(next.draft_items) || !CHOICE_FEEDBACK_VALUES.includes(choice)) {
    return next;
  }
  const item = next.draft_items.find((candidate) => candidate.item_id === itemId);
  if (!item) return next;
  item.feedback = choice;
  item.customer_signed = false;
  next.customer_signed = false;
  return next;
}
