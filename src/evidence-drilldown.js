const CANNOT_RECONSTRUCT = "无法重建完整流程";
const PARTIAL_ORDER_LABEL = "部分有序 / 同刻并发";
const PARTIAL_TRAJECTORY = "已按声明序列重建部分轨迹（不宣称完整工作流）";
const REJECTION_NOTE = "被拒或隔离行未进入确定流程；质量报告确定字段不含这些行的逐行证据清单。";

function groupConcurrentNodes(nodes) {
  const byTimestamp = new Map();
  for (const node of nodes) {
    if (!byTimestamp.has(node.timestamp)) byTimestamp.set(node.timestamp, []);
    byTimestamp.get(node.timestamp).push(node);
  }
  return [...byTimestamp.entries()]
    .filter(([, group]) => group.length >= 2)
    .map(([timestamp, group]) => {
      const ordered = [...group].sort((left, right) => left.record_index - right.record_index);
      return {
        timestamp,
        record_indexes: ordered.map((node) => node.record_index),
        activities: ordered.map((node) => node.activity),
        evidence: ordered.map((node) => node.evidence),
      };
    });
}

function copyStep(node, concurrentGroups) {
  const group = concurrentGroups.find((item) => item.timestamp === node.timestamp);
  return {
    record_index: node.record_index,
    case_id: node.case_id,
    activity: node.activity,
    timestamp: node.timestamp,
    role: node.role,
    source: node.source,
    evidence: node.evidence,
    concurrent_with: group
      ? group.record_indexes.filter((recordIndex) => recordIndex !== node.record_index)
      : [],
  };
}

function copyEdge(edge) {
  return { ...edge };
}

function buildCaseDrilldown(report, caseItem) {
  const nodes = report.nodes.filter((node) => node.case_id === caseItem.case_id);
  const concurrentGroups = groupConcurrentNodes(nodes);
  const partialOrder = caseItem.simultaneous_timestamps === true;
  const cannotReconstruct = caseItem.reconstruction_status === "cannot_reconstruct_complete_process";
  return {
    case_id: caseItem.case_id,
    determined_event_count: caseItem.determined_event_count,
    reconstruction_status: caseItem.reconstruction_status,
    display_status: cannotReconstruct ? CANNOT_RECONSTRUCT : PARTIAL_TRAJECTORY,
    order_kind: partialOrder ? "partial_order" : "declared_sequence",
    simultaneous_timestamps: caseItem.simultaneous_timestamps,
    display_order_label: partialOrder ? PARTIAL_ORDER_LABEL : null,
    missing_declared_activities: [...caseItem.missing_declared_activities],
    invented_nodes: [],
    concurrent_groups: concurrentGroups,
    steps: nodes.map((node) => copyStep(node, concurrentGroups)),
    edges: caseItem.edges.map(copyEdge),
  };
}

export function buildEvidenceDrilldownFromReport(report) {
  const fileRejected = report.counts.file_rejected;
  const cases = report.cases.map((caseItem) => buildCaseDrilldown(report, caseItem));
  const cannotDisplayCompleteProcess = report.reconstruction.cannot_reconstruct_complete_process === true
    || fileRejected === true
    || cases.length === 0
    || report.counts.determined_process_count === 0;
  return {
    report_id: report.report_id,
    file_rejected: fileRejected,
    file_error: report.file_error == null ? null : { ...report.file_error },
    cannot_reconstruct_complete_process: report.reconstruction.cannot_reconstruct_complete_process,
    workflow_completeness_claim: "not_claimed",
    invented_nodes: [],
    display_complete_process: cannotDisplayCompleteProcess ? CANNOT_RECONSTRUCT : null,
    rejection_summary: {
      submitted_row_count: report.counts.submitted_row_count,
      determined_process_count: report.counts.determined_process_count,
      rejected_or_isolated_count: report.counts.rejected_or_isolated_count,
      duplicate_row_count: report.counts.duplicate_row_count,
      missing_fields_rate: report.missing_fields.rate,
      note: REJECTION_NOTE,
    },
    cases,
  };
}
