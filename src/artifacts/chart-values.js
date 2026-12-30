// The writer and the preview must agree on which values can be shown as
// slices. Keep imported values intact for the outline, even on refusal.
export function sliceProblem(kind, series) {
  if (kind !== "pie" && kind !== "doughnut") return "";
  if (series.some(item => item.values.some(value => value < 0))) return `Gizmo cannot draw a ${kind} chart with negative values.`;
  if (!series[0].values.some(value => value > 0)) return `A ${kind} chart needs at least one positive value.`;
  return "";
}
