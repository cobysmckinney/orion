// Bundled procedures for the skill index. No installation or external
// script runs when a bot enables one. The demo shows the same procedures.
import { OPTIONAL_SKILLS } from "./catalog.js";
import { WINDOWS_WORKFLOWS } from "./windows-workflows.js";
import { EVERYDAY_WORKFLOWS } from "./everyday-workflows.js";

const workflows = {
  ...WINDOWS_WORKFLOWS,
  ...EVERYDAY_WORKFLOWS,
  "front-end-design": [
    "Use for designing or implementing a web interface, responsive layout or type system. Includes contrast, fluid type and grid calculations.",
    "Identify the main task, real content, target widths and existing design tokens. Inspect relevant components and styles first. For a new design, choose one visual direction that fits the audience. Preserve any supplied branding.",
    "Plan the reading order from the narrowest layout up. Give the primary action a clear position. Remove redundant headings, decorative panels and copy that repeats a control. Try a long title, an empty list, a failed request and keyboard navigation.",
    "Use design_grid for track widths and gaps, design_type for a bounded CSS type scale and design_contrast for opaque color pairs. Check the actual text size and weight. Provide usable focus, hover, disabled and error states. Respect reduced motion and user font settings.",
    "For implementation, stay within the existing stack and reuse components. Test at the narrowest width and around each layout change. For a design request, give a compact spec or prototype with concrete values. Distinguish measured results from untested suggestions.",
  ],
  "network-engineering": [
    "Use to plan IPv4 or IPv6 address space, compare CIDR ranges, size a subnet or estimate link capacity and file transfer time from supplied values.",
    "Work from supplied address blocks, requirements and link rates. Use documentation addresses for examples. Keep the plan offline. Do not contact devices, discover hosts or apply configuration.",
    "Normalize each block with network_subnet. Note host bits in the input. Distinguish total addresses, ordinary IPv4 host estimates, point-to-point /31s and host routes. IPv6 has no broadcast address. Account for reservations, existing allocations and growth separately.",
    "Place the largest allocations first on prefix boundaries. Compare potentially overlapping allocations with network_subnet and verify each is inside its parent. For large splits report the count and sample boundaries. Never present a truncated list as complete.",
    "For throughput, use network_transfer and state bit and byte units, efficiency and the limiting rate. Label estimates. Return a concise allocation or capacity table, assumptions, conflicts and remaining headroom.",
  ],
  "accessibility-review": [
    "Use for a keyboard, focus, screen reader or color contrast review of a web flow. Prefer concrete reproductions and small fixes.",
    "State the task, page or component and evidence available. Trace the keyboard path, including escape, focus on opening and return focus on closing. Check native semantics, accessible names, errors, status announcements and reading order.",
    "Use design_contrast for known opaque sRGB pairs. For gradients and opacity use the rendered foreground and background at the weakest point or flag for measurement. Evaluate text size, non-color cues, zoom, reflow, motion preferences and target size separately.",
    "For each finding name the affected action, impact, reproduction, minimal change and retest. Prioritize blockers. Separate code inspection from observed browser behavior. Do not claim a screen reader test or conformance from markup or contrast alone.",
  ],
  "release-readiness": [
    "Use to check a deployment candidate, compare staging and production evidence or plan a rollout and rollback.",
    "Identify the service, intended environment, revision, build artifact and change in user behavior. Separate previews from production and identify stale records. Use connected deployment metadata only when relevant and available.",
    "Tie test results to the same revision and environment. Cover the changed path, a failure path, data compatibility and one real user journey. Flag missing evidence and mismatched builds. A successful build alone cannot verify the release.",
    "Give a go, hold or conditional recommendation with blockers and owners. Include an observable health check, rollback trigger, last known good artifact and post-rollback verification. Flag irreversible data migrations. This review does not authorize a deployment.",
  ],
  "incident-review": [
    "Use to reconstruct an outage, alert or reliability incident and prepare a blameless review from available evidence.",
    "Record service, user impact, scope and observation window. Align events to a stated time zone, preserve source references and mark uncertain times. Treat reported times and measurements separately.",
    "Order the first observed symptom, detection, mitigation and verified recovery. Compute elapsed intervals only for comparable timestamps. Separate correlated deployments from established causes. If competing explanations fit, identify what would distinguish them.",
    "Summarize affected users, duration, what helped and detection gaps. Propose follow-ups with owner, priority, success measure and verification date where known. Redact customer identifiers and credentials. Leave incident and alert state unchanged.",
  ],
  "spreadsheet-audit": [
    "Use to reconcile spreadsheet totals, find duplicate keys or missing records, or trace a calculation across rows and sheets.",
    "Identify sheet, range, row grain, unique key, reporting period and units. Preserve the original. Establish whether you have formulas, displayed values, a sample or the complete data. Avoid treating blanks as zero.",
    "Compare row counts, unique keys and totals before and after each join or filter. Flag duplicate or unmatched keys, text stored as numbers, mixed currencies and dates, hidden rows, subtotal double counts and formula ranges that skip rows.",
    "Recompute a cross-check independently. Report observed, expected and signed difference with cell references or row keys. Show the effect of alternative duplicate treatments without silently discarding records. Provide a bounded exception list and explicit retest.",
  ],
  "data-visualization": [
    "Use to turn numerical data into an accessible comparison, trend chart or dashboard with a defensible takeaway.",
    "Identify the decision, audience, measure, denominator, units and period. Check totals, missing values and duplicate groups. Preserve gaps. Do not invent observations or equate missing values to zero.",
    "For categories start with sorted bars, for an ordered series consider a line, and for distributions show spread. Use a zero baseline for bars. Label axes and exceptional scales directly. Prefer direct labels and shape or line style in addition to color.",
    "Build the requested chart with available tools. Include a concise text takeaway, source, relevant sample size and an accessible data table. Check plotted endpoints and extrema against the input. Name uncertainty and avoid causal claims from a trend.",
  ],
  "user-research": [
    "Use to synthesize interviews, survey responses or usability notes into findings, disagreements and next research questions.",
    "Define the research question, sample, recruitment limits and unit of analysis. Assign anonymous participant IDs. Exclude unnecessary identifying details. Distinguish direct behavior from a self-report or the researcher's interpretation.",
    "Group observations by task and barrier. Count independent participants per theme, preserving contrary examples. Map each finding to a short quote or paraphrase with an ID. Do not infer population prevalence from a small sample.",
    "Rank findings by impact and confidence. For each leading finding give a candidate design change and a neutral test that could disconfirm it. List gaps, unanswered questions and the next participant group.",
  ],
  "project-planning": [
    "Use to turn a project brief into deliverables, acceptance criteria, milestones and a dependency-aware implementation plan.",
    "Extract the desired outcome, deadline, available people, constraints and explicit exclusions. Call out missing decisions that could change scope. Mark estimates and assumptions.",
    "Work back from acceptance. Break the smallest usable delivery into work packages with owner or unassigned, prerequisite, effort range and a checkable result. Account for approval queues, working days, handoffs, parallel capacity and a test window.",
    "Check the longest dependency chain against the deadline. Highlight slack, risks, a scope cut if needed and the next decision. Keep suggested assignments as proposals. Do not create tickets or send notifications from a planning request alone.",
  ],
  "technical-writing": [
    "Use to write or revise setup guides, how-to articles, runbooks and other task-oriented documentation from supplied or verified material.",
    "Define the reader, starting state, supported version and concrete end result. Verify names, prerequisites and permissions against the source. Preserve unknowns as questions. Use safe examples without credentials or personal data.",
    "Put prerequisites before the first action. Write one observable action per step using exact labels. Include an expected result after each risky transition, and a recovery path for common failures. Put data-loss warnings before the affected action.",
    "Walk the steps from a new reader's perspective. Check paths, links, ordering, copyable examples and the final success condition. Say which steps were verified. Return the finished guide without editorial commentary unless requested.",
  ],
};

export function optionalWorkflow({ name, title, summary, example }) {
  const [description, ...steps] = workflows[name];
  return { name, example, description, display: { title, summary },
    content: `# ${title}\n\n` + steps.map((step, i) => `${i + 1}. ${step}`).join("\n\n"),
    filename: "<built-in>", path: "<built-in>", builtIn: true, optional: true };
}

export function activeWorkflows(enabled, personal) {
  const owned = new Set(personal.map(skill => skill.name.toLowerCase()));
  return OPTIONAL_SKILLS.filter(skill => enabled.includes(skill.name) && !owned.has(skill.name)).map(optionalWorkflow);
}
