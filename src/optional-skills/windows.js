// Offline interpretation only. The Windows admin pack owns all collection.
import { param, toolDefinition } from "../features/tool-definition.js";
import { validateSchemaValue } from "../tool-schema.js";

const evidencePolicy = "Use only supplied, redacted summaries or existing Windows tool results when available and permitted. host_facts can collect and save facts on first use. event_log_query saves full matches. No new probes, raw logs, secrets, elevation or host changes.";

// Microsoft references for the event and servicing evidence used below.
// https://learn.microsoft.com/en-us/troubleshoot/windows-server/performance/troubleshoot-application-service-crashing-behavior
// https://learn.microsoft.com/en-us/troubleshoot/windows-server/performance/troubleshoot-unexpected-reboots-system-event-logs
// https://learn.microsoft.com/en-us/windows/deployment/update/windows-update-logs
// https://learn.microsoft.com/en-us/windows/deployment/update/windows-update-troubleshooting
// https://learn.microsoft.com/en-us/windows/win32/cimwin32prov/win32-quickfixengineering
// https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-movefileexw
export const WINDOWS_WORKFLOWS = {
  "windows-client": [
    "Use for Windows client support, slow or crashing apps, failed rollouts or updates, unexpected restarts and patch readiness.",
    "Scope one authorized device. Separate one user's symptoms from machine-wide impact. Line up OS build, app version, last good time, first failure and recent changes with UTC offsets.",
    evidencePolicy,
    "Compare health_check_run samples for cpu, memory and disk_space during the slowdown and before it. For restarts, compare uptime_reboot last_boot and pending_reasons. Treat skipped, stale or partial checks as unknown.",
    "Match event_log_query groups by log, provider, ID and time. Flag truncated samples. In Application, pair Application Error 1000 with Windows Error Reporting 1001 for the same app. In System, User32 1074 records a shutdown or restart request. Kernel-Power 41 signals an unclean shutdown without proving why.",
    "For a rollout, compare user versus system install context, prerequisites, installer result and detection of the expected product and version. Pass only a confirmed decimal MSI result or Windows Update HRESULT to windows_update_code. Grouped messages can mask hex codes.",
    "For a patch, separate download, installation and restart. Match the target KB and build against deployment evidence. Neither the windows_update last_install date nor a pending file rename identifies a specific patch.",
    "Use windows_maintenance_review before proposing downtime. Report the earliest confirmed failure, gaps and next owner check. Look for later version detection, any required boot and confirmation that the user's original task works.",
  ],
  "windows-server": [
    "Use to assess Windows Server health, patch and restart readiness, workload dependencies and post-maintenance evidence for each server role.",
    "Scope one authorized server. Confirm each role with its owner, including clustered workloads. Check observation times and roles_unavailable in host_facts. Missing roles are unknown.",
    evidencePolicy,
    "Compare health_check_run disk_space, services, windows_update and uptime_reboot with the last good sample. Align System and Setup summaries by provider, ID and time with the target KB and last boot. Use windows_update_code for an exact supplied result.",
    "For a cluster node, require evidence of quorum, spare capacity and a one-node drain and return plan. For a domain controller, review ad_replication and alternate DNS and sign-in coverage. A skipped check leaves a gap.",
    "For file servers, account for SMB sessions and open writes. For app servers, confirm dependent services, traffic handling and a known-good transaction. Agree on stop conditions and recovery with the owner.",
    "Confirm the approved window and time zone. Give windows_maintenance_review the remaining minutes and work, validation and rollback estimates for each role. Carry every blocker and unknown into the combined assessment. Never authorize a restart.",
    "Compare later evidence with the expected KB or version, required boot, pending reasons and role-specific service baseline. Flag unresolved regressions before another node or rollout group is considered.",
  ],
};

const learn = "https://learn.microsoft.com/en-us";
const updateCodes = `${learn}/windows/deployment/update/windows-update-error-reference`;
const installerCodes = `${learn}/windows/win32/msi/error-codes`;
const servicingDocs = `${learn}/troubleshoot/windows-server/installing-updates-features-roles`;

// A result describes one operation. It cannot establish current host state.
const codes = {
  "0x00240005": ["WU_S_REBOOT_REQUIRED", "Installation needs a restart to finish.", "Compare the install time with later boot and pending restart evidence."],
  "0x00240006": ["WU_S_ALREADY_INSTALLED", "The update was already installed.", "Match its identity and build to the deployment target."],
  "0x80240016": ["WU_E_INSTALL_NOT_ALLOWED", "Another install was active or a mandatory restart was pending.", "Separate overlapping install times from pending restart evidence."],
  "0x80240017": ["WU_E_NOT_APPLICABLE", "No applicable update was found.", "Check OS version, architecture, prerequisites and superseding updates."],
  "0x8024402C": ["WU_E_PT_WINHTTP_NAME_NOT_RESOLVED", "The proxy or target name could not be resolved.", "Compare the reported failure with the configured update source and proxy."],
  "0x80070070": ["ERROR_DISK_FULL", "The update reports insufficient space.", "Check free space on the actual download or installation volume.", `${servicingDocs}/troubleshoot-windows-update-error-0x80070070`],
  "0x800F081F": ["CBS_E_SOURCE_MISSING", "Servicing could not find required source files.", "Identify the affected package and its expected source.", `${servicingDocs}/fix-windows-update-errors`],
  "0x800F0823": ["CBS_E_NEW_SERVICING_STACK_REQUIRED", "The package requires a newer servicing stack.", "Compare the reported stack version with the package prerequisite.", `${servicingDocs}/troubleshoot-windows-update-error-0x800f0823`],
  "0x800F0831": ["CBS_E_STORE_CORRUPTION", "Servicing reported component store corruption.", "Identify the first affected package and the servicing stage.", `${servicingDocs}/fix-windows-update-errors`],
  "0": ["ERROR_SUCCESS", "The installer reported success.", "Verify the expected version in the intended user or system context."],
  "1603": ["ERROR_INSTALL_FAILURE", "The installation failed without a specific cause in this code.", "Look for the first failed installer action in the supplied summary."],
  "1618": ["ERROR_INSTALL_ALREADY_RUNNING", "Another installation was in progress.", "Compare the two installation timelines and the earlier result."],
  "1619": ["ERROR_INSTALL_PACKAGE_OPEN_FAILED", "The installer could not open the package.", "Check the package identity and access in the install context."],
  "1625": ["ERROR_INSTALL_PACKAGE_REJECTED", "Policy prevented installation.", "Refer the package and applicable policy to the deployment owner."],
  "1638": ["ERROR_PRODUCT_VERSION", "A different version of the product was already installed.", "Compare the detected version with the intended upgrade path."],
  "1641": ["ERROR_SUCCESS_REBOOT_INITIATED", "The installer succeeded and initiated a restart.", "Confirm a subsequent boot and product detection."],
  "3010": ["ERROR_SUCCESS_REBOOT_REQUIRED", "The installer succeeded and a restart is required to finish.", "Check for a later boot and verify product detection before closing."],
};

function interpretCode({ code }) {
  const update = /^0x[0-9a-f]{8}$/i.test(code);
  if (update) code = "0x" + code.slice(2).toUpperCase();
  else if (!/^(0|[1-9]\d{0,3})$/.test(code)) return { error: "Supply one 0x-prefixed eight-digit HRESULT or decimal MSI exit code." };
  const family = update ? "Windows Update" : "Windows Installer";
  const reference = update ? updateCodes : installerCodes;
  const entry = codes[code];
  if (!entry) return { code, family, known: false, check: "Unmapped code. Confirm the reporting component and operation.", source: reference };
  const [symbol, meaning, check, source = reference] = entry;
  return { code, family, known: true, symbol, meaning, check, source };
}

// https://learn.microsoft.com/en-us/windows-server/failover-clustering/what-is-quorum-witness
// https://learn.microsoft.com/en-us/troubleshoot/windows-server/active-directory/optimize-dc-location-global-catalog
const roles = {
  client: {
    before: "Confirm active work is protected and the user has a suitable interruption window.",
    after: "Match the target build or detected app version and confirm the user's task works.",
    source: `${learn}/intune/app-management/deployment/add-win32`,
  },
  cluster_node: {
    before: "Confirm quorum without this node, any configured witness, spare capacity and a coordinated plan to drain clustered roles.",
    after: "Confirm node return, expected role placement and client availability before considering the next node.",
    source: `${learn}/windows-server/failover-clustering/cluster-aware-updating`,
  },
  domain_controller: {
    before: "Confirm recent successful replication and alternate domain controller and DNS coverage for the site.",
    after: "Compare replication, DNS and sign-in health with the pre-maintenance baseline.",
    source: `${learn}/troubleshoot/windows-server/active-directory/troubleshoot-adreplication-guidance`,
  },
  file_server: {
    before: "Account for active SMB sessions and open files. Forced closure can lose unflushed writes.",
    after: "Confirm client access to expected shares and recovery of affected file workflows.",
    source: `${learn}/powershell/module/smbshare/close-smbopenfile?view=windowsserver2025-ps`,
  },
  app_server: {
    before: "Confirm dependency health, in-flight work, traffic continuity and the rollback plan.",
    after: "Compare a representative transaction, error rate and latency with the previous baseline.",
    source: `${learn}/azure/well-architected/operational-excellence/safe-deployments`,
  },
  other_server: {
    before: "Confirm affected services, upstream and downstream dependencies, acceptable outage and recovery plan.",
    after: "Compare service health and owner-reported workload outcomes with the previous baseline.",
    source: `${learn}/azure/well-architected/operational-excellence/safe-deployments`,
  },
};

function reviewMaintenance({ role, servicing, reboot, workload, window }) {
  const blockers = [];
  const gaps = [];
  if (servicing === "busy") blockers.push("Servicing is still in progress. A final result is needed.");
  if (servicing === "failed") blockers.push("Resolve the failed servicing stage with the owner.");
  if (workload === "blocked") blockers.push("The workload cannot tolerate the proposed interruption.");
  if (role === "unknown") gaps.push("Confirm the role and dependencies with the owner.");
  if (servicing === "unknown") gaps.push("Current servicing state is missing.");
  if (reboot === "unknown") gaps.push("Current restart evidence is missing.");
  if (workload === "unknown") gaps.push("Workload readiness is unconfirmed.");
  let timing = null;
  if (window) {
    const required = window.work_minutes + window.validation_minutes + window.rollback_minutes;
    timing = { required_minutes: required, margin_minutes: window.remaining_minutes - required };
    if (timing.margin_minutes < 0) blockers.push("The remaining window cannot cover work, validation and rollback.");
  } else gaps.push("Confirm time left in the approved window and all three estimates.");

  const status = blockers.length ? "hold" : gaps.length ? "incomplete" : reboot === "pending" ? "review_restart" : "review_plan";
  return {
    status, role, servicing, reboot, workload, blockers, gaps, timing, ...roles[role],
    note: "Based on supplied evidence only. No change is authorized.",
  };
}

function windowsTool(name, label, description, properties, required, run) {
  const definition = toolDefinition(name, description, properties, required, { optionalSkills: Object.keys(WINDOWS_WORKFLOWS) });
  return {
    definition, label,
    run(args) {
      try { validateSchemaValue(args, definition.function.parameters); }
      catch { return { error: `Check the fields and allowed values for ${name}. Supply no extra data.` }; }
      return run(args);
    },
  };
}

const minutes = (description, minimum = 1) => param.integer(description, { minimum, maximum: 7 * 24 * 60 });
const budget = {
  remaining_minutes: minutes("Time left in the approved window.", 0),
  work_minutes: minutes("Estimated work including any restart."),
  validation_minutes: minutes("Time to verify deployment and workload health."),
  rollback_minutes: minutes("Reserved recovery time."),
};

export const WINDOWS_TOOLS = [
  windowsTool("windows_update_code", "Interpreting Windows update code",
    "Interpret one supplied Windows Update HRESULT or Windows Installer exit code offline. Exclude wrapper codes and logs.",
    { code: param.string("Eight hex digits prefixed with 0x, or one to four decimal MSI digits such as 3010.", { minLength: 1, maxLength: 10 }) }, ["code"], interpretCode),
  windowsTool("windows_maintenance_review", "Reviewing Windows maintenance",
    "Review supplied Windows patch or reboot evidence for one role offline. Use unknown for stale or conflicting evidence. Never approves or performs work.",
    {
      role: param.string("Review every applicable role separately.", { enum: [...Object.keys(roles), "unknown"] }),
      servicing: param.string("Current install or servicing state.", { enum: ["idle", "busy", "failed", "unknown"] }),
      reboot: param.string("Latest pending restart indication.", { enum: ["pending", "none_reported", "unknown"] }),
      workload: param.string("Ready requires owner-confirmed role, dependency and recovery checks.", { enum: ["ready", "blocked", "unknown"] }),
      window: { type: "object", description: "Omit if timing is unknown.", properties: budget, required: Object.keys(budget), additionalProperties: false },
    }, ["role", "servicing", "reboot", "workload"], reviewMaintenance),
];
