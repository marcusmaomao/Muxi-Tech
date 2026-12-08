import { KNOWN_ACTIVITIES, parseTimestamp } from "./engine.js";

const ACTIVITY_LABELS = new Map(KNOWN_ACTIVITIES);
const DRAFT_LABEL = "观测草案｜未签认｜不是客户现行 SOP｜不是完整业务流程认定";
const SOP_NOTICE = "SOP 草案仅来自本次已观测事件；未签认，不是客户现行 SOP，不是完整业务流程认定，待选择题确认。";
const UNOBSERVED_NOTE = "未观测，不补入架构或 SOP";
const AGENTS = Object.freeze([
  Object.freeze({
    name: "业务数据探查 Agent",
    responsibility: "盘点已确定事件中的活动、角色、来源、个案与观测缺口。",
    method: "deterministic_rules",
    model_called: false,
  }),
  Object.freeze({
    name: "业务架构图 Agent",
    responsibility: "仅按观测到的角色、活动和直接跟随关系生成业务架构草案。",
    method: "deterministic_rules",
    model_called: false,
  }),
  Object.freeze({
    name: "SOP 草拟 Agent",
    responsibility: "仅按观测到的个案活动序列生成 SOP 草案、变体与例外。",
    method: "deterministic_rules",
    model_called: false,
  }),
]);

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function isDeterminedNode(node) {
  return isRecord(node)
    && Number.isInteger(node.record_index)
    && isNonEmptyString(node.case_id)
    && isNonEmptyString(node.activity)
    && isNonEmptyString(node.timestamp)
    && isNonEmptyString(node.role)
    && isNonEmptyString(node.source)
    && isNonEmptyString(node.evidence);
}

function isDirectEdge(edge) {
  return isRecord(edge)
    && isNonEmptyString(edge.from_activity)
    && isNonEmptyString(edge.to_activity);
}

function isReportCase(caseItem) {
  return isRecord(caseItem)
    && isNonEmptyString(caseItem.case_id)
    && Array.isArray(caseItem.edges)
    && caseItem.edges.every(isDirectEdge);
}

function compareCode(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function compareCountThenCode(left, right, field) {
  return right.event_count - left.event_count || compareCode(left[field], right[field]);
}

function sortedUnique(values) {
  return [...new Set(values)].sort(compareCode);
}

function labelFor(activity) {
  return ACTIVITY_LABELS.get(activity) || activity;
}

function stableHash(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function discoverySignature(report, validReport) {
  const reportId = isRecord(report) && typeof report.report_id === "string"
    ? report.report_id
    : "no-report-id";
  if (!validReport) return JSON.stringify([reportId, "malformed"]);
  return JSON.stringify([
    reportId,
    report.counts.file_rejected === true,
    report.nodes.map((node) => [
      node.record_index,
      node.case_id,
      node.activity,
      node.timestamp,
      node.role,
      node.source,
      node.evidence,
    ]),
    report.cases.map((caseItem) => [
      caseItem.case_id,
      caseItem.edges.map((edge) => [edge.from_activity, edge.to_activity]),
    ]),
  ]);
}

function baseResult(discoveryId, status) {
  return {
    discovery_id: discoveryId,
    status,
    draft_label: DRAFT_LABEL,
    agents: AGENTS.map((agent) => ({ ...agent })),
    profile: {
      determined_event_count: 0,
      case_count: 0,
      activities: [],
      roles: [],
      sources: [],
      department_field_present: false,
      department_inference: "not_inferred",
      unobserved_known_activities: KNOWN_ACTIVITIES
        .map(([activity, label]) => ({ activity, label, note: UNOBSERVED_NOTE }))
        .sort((left, right) => compareCode(left.activity, right.activity)),
    },
    architecture: {
      lanes: [],
      activity_nodes: [],
      role_nodes: [],
      follows_edges: [],
      handoff_edges: [],
      invented_nodes: [],
    },
    sop: {
      status,
      steps: [],
      dominant_path: [],
      variants: [],
      exceptions: [],
      draft_notice: SOP_NOTICE,
    },
  };
}

function increment(map, key) {
  map.set(key, (map.get(key) || 0) + 1);
}

function countedCodes(counts) {
  return [...counts.entries()]
    .map(([code, event_count]) => ({ code, event_count }))
    .sort((left, right) => compareCountThenCode(left, right, "code"))
    .map((item) => item.code);
}

export function buildBusinessDiscoveryFromReport(report) {
  const validReport = isRecord(report)
    && isRecord(report.counts)
    && typeof report.counts.file_rejected === "boolean"
    && Array.isArray(report.nodes)
    && report.nodes.every(isDeterminedNode)
    && Array.isArray(report.cases)
    && report.cases.every(isReportCase);
  const discoveryId = `business-discovery-${stableHash(discoverySignature(report, validReport))}`;
  const insufficient = !validReport
    || report.counts.file_rejected === true
    || report.nodes.length === 0;
  if (insufficient) return baseResult(discoveryId, "insufficient_observation");

  const timestampByNode = new Map();
  for (const node of report.nodes) {
    const parsed = parseTimestamp(node.timestamp);
    if (!parsed.ok || !Number.isFinite(parsed.timestamp_ms)) {
      return baseResult(discoveryId, "insufficient_observation");
    }
    timestampByNode.set(node, parsed.timestamp_ms);
  }

  const result = baseResult(discoveryId, "observed_draft");
  const activityStats = new Map();
  const roleStats = new Map();
  const sourceCounts = new Map();
  const nodesByCase = new Map();

  for (const node of report.nodes) {
    if (!activityStats.has(node.activity)) {
      activityStats.set(node.activity, {
        event_count: 0,
        cases: new Set(),
        role_counts: new Map(),
        evidence_ids: new Set(),
      });
    }
    const activity = activityStats.get(node.activity);
    activity.event_count += 1;
    activity.cases.add(node.case_id);
    increment(activity.role_counts, node.role);
    activity.evidence_ids.add(node.evidence);

    if (!roleStats.has(node.role)) {
      roleStats.set(node.role, { event_count: 0, activity_counts: new Map() });
    }
    const role = roleStats.get(node.role);
    role.event_count += 1;
    increment(role.activity_counts, node.activity);
    increment(sourceCounts, node.source);

    if (!nodesByCase.has(node.case_id)) nodesByCase.set(node.case_id, []);
    nodesByCase.get(node.case_id).push(node);
  }
  for (const [caseId, caseNodes] of nodesByCase) {
    nodesByCase.set(caseId, [...caseNodes].sort(
      (left, right) => timestampByNode.get(left) - timestampByNode.get(right)
        || left.record_index - right.record_index,
    ));
  }

  const activities = [...activityStats.entries()]
    .map(([activity, stats]) => ({
      activity,
      label: labelFor(activity),
      event_count: stats.event_count,
      case_count: stats.cases.size,
      roles: countedCodes(stats.role_counts),
      evidence_ids: sortedUnique(stats.evidence_ids),
    }))
    .sort((left, right) => compareCountThenCode(left, right, "activity"));
  const roles = [...roleStats.entries()]
    .map(([role, stats]) => ({
      role,
      event_count: stats.event_count,
      activities: countedCodes(stats.activity_counts),
    }))
    .sort((left, right) => compareCountThenCode(left, right, "role"));
  const sources = [...sourceCounts.entries()]
    .map(([source, event_count]) => ({ source, event_count }))
    .sort((left, right) => compareCountThenCode(left, right, "source"));
  const observedActivities = new Set(activityStats.keys());

  result.profile.determined_event_count = report.nodes.length;
  result.profile.case_count = nodesByCase.size;
  result.profile.activities = activities;
  result.profile.roles = roles;
  result.profile.sources = sources;
  result.profile.unobserved_known_activities = KNOWN_ACTIVITIES
    .filter(([activity]) => !observedActivities.has(activity))
    .map(([activity, label]) => ({ activity, label, note: UNOBSERVED_NOTE }))
    .sort((left, right) => compareCode(left.activity, right.activity));

  result.architecture.lanes = roles.map((role) => ({
    role: role.role,
    event_count: role.event_count,
    activities: [...role.activities],
  }));
  result.architecture.activity_nodes = activities.map((activity) => ({
    activity: activity.activity,
    label: activity.label,
    event_count: activity.event_count,
    case_count: activity.case_count,
  }));
  result.architecture.role_nodes = roles.map((role) => ({
    role: role.role,
    event_count: role.event_count,
  }));

  const follows = new Map();
  for (const caseItem of report.cases) {
    if (!nodesByCase.has(caseItem.case_id)) continue;
    for (const edge of caseItem.edges) {
      if (!observedActivities.has(edge.from_activity)
        || !observedActivities.has(edge.to_activity)) continue;
      const key = JSON.stringify([edge.from_activity, edge.to_activity]);
      if (!follows.has(key)) {
        follows.set(key, {
          from_activity: edge.from_activity,
          to_activity: edge.to_activity,
          count: 0,
          case_ids: new Set(),
        });
      }
      const aggregated = follows.get(key);
      aggregated.count += 1;
      aggregated.case_ids.add(caseItem.case_id);
    }
  }
  result.architecture.follows_edges = [...follows.values()]
    .map((edge) => ({
      from_activity: edge.from_activity,
      to_activity: edge.to_activity,
      count: edge.count,
      case_ids: sortedUnique(edge.case_ids),
    }))
    .sort((left, right) => compareCode(left.from_activity, right.from_activity)
      || compareCode(left.to_activity, right.to_activity));

  const handoffs = new Map();
  for (const caseNodes of nodesByCase.values()) {
    for (let index = 0; index < caseNodes.length - 1; index += 1) {
      const fromNode = caseNodes[index];
      const toNode = caseNodes[index + 1];
      if (timestampByNode.get(fromNode) === timestampByNode.get(toNode)) continue;
      const fromRole = fromNode.role;
      const toRole = toNode.role;
      if (fromRole === toRole) continue;
      const key = JSON.stringify([fromRole, toRole]);
      if (!handoffs.has(key)) {
        handoffs.set(key, { from_role: fromRole, to_role: toRole, count: 0 });
      }
      handoffs.get(key).count += 1;
    }
  }
  result.architecture.handoff_edges = [...handoffs.values()]
    .sort((left, right) => compareCode(left.from_role, right.from_role)
      || compareCode(left.to_role, right.to_role));

  const variantsBySignature = new Map();
  for (const caseNodes of nodesByCase.values()) {
    const path = caseNodes.map((node) => node.activity);
    const signature = JSON.stringify(path);
    if (!variantsBySignature.has(signature)) {
      variantsBySignature.set(signature, { path, case_count: 0, signature });
    }
    variantsBySignature.get(signature).case_count += 1;
  }
  const variants = [...variantsBySignature.values()]
    .sort((left, right) => right.case_count - left.case_count
      || compareCode(left.signature, right.signature))
    .map(({ path, case_count }) => ({ path: [...path], case_count }));
  const dominantPath = variants.length ? [...variants[0].path] : [];
  result.sop.variants = variants;
  result.sop.dominant_path = dominantPath;
  result.sop.steps = dominantPath.map((activity, index) => {
    const stats = activityStats.get(activity);
    return {
      step_no: index + 1,
      activity,
      label: labelFor(activity),
      responsible_roles: countedCodes(stats.role_counts),
      case_count: stats.cases.size,
      evidence_ids: sortedUnique(stats.evidence_ids),
    };
  });

  const exceptions = [];
  const orderedCases = [...nodesByCase.entries()].sort((left, right) => compareCode(left[0], right[0]));
  for (const [caseId, caseNodes] of orderedCases) {
    const path = caseNodes.map((node) => node.activity);
    const occurrences = new Map();
    for (const activity of path) increment(occurrences, activity);
    for (const [activity, occurrenceCount] of [...occurrences.entries()].sort((left, right) => compareCode(left[0], right[0]))) {
      if (occurrenceCount < 2) continue;
      exceptions.push({
        kind: "repeat_activity",
        case_id: caseId,
        activity,
        occurrence_count: occurrenceCount,
        observed_path: [...path],
        note: "同一个案的观测序列中活动重复出现；不推断原因。",
      });
    }
  }
  result.sop.exceptions = exceptions;
  return result;
}
