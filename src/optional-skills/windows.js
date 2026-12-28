// Offline interpretation only. The Windows admin pack owns all collection.
import { param, toolDefinition } from "../features/tool-definition.js";
import { instantMs } from "../core/instant.js";
import { validateSchemaValue } from "../tool-schema.js";
import { WINDOWS_WORKFLOWS } from "./windows-workflows.js";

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
  "0x8024001E": ["WU_E_SERVICE_STOP", "A service or system shutdown interrupted the operation.", "Compare service and shutdown events with the time of the update."],
  "0x8024001F": ["WU_E_NO_CONNECTION", "Connectivity was unavailable during the update.", "Check the incident timeline and assigned update source for that device."],
  "0x80240020": ["WU_E_NO_INTERACTIVE_USER", "This operation needed a signed-in user.", "Compare the deployment context with the update's interaction requirements."],
  "0x80240022": ["WU_E_ALL_UPDATES_FAILED", "All updates in this operation failed.", "Identify the individual results. Look for the first shared failed stage."],
  "0x80240024": ["WU_E_NO_UPDATE", "The operation found no updates.", "Check the source, scan time and target group before drawing a compliance conclusion."],
  "0x8024002E": ["WU_E_WU_DISABLED", "The selected unmanaged update source is disallowed.", "Confirm the assigned managed update source with the policy owner."],
  "0x80240034": ["WU_E_DOWNLOAD_FAILED", "The download failed.", "Locate the first transfer failure and its cause before assessing installation."],
  "0x8024200D": ["WU_E_UH_NEEDANOTHERDOWNLOAD", "The update handler needs another download.", "Check the content identity, delivery result and subsequent transfer history."],
  "0x80242016": ["WU_E_UH_POSTREBOOTUNEXPECTEDSTATE", "Post-restart processing ended in an unexpected state.", "Check the final servicing result and build after the observed restart."],
  "0x80244017": ["WU_E_PT_HTTP_STATUS_DENIED", "The request received HTTP 401.", "Confirm the assigned update source and its authentication requirements with the service owner."],
  "0x8024401C": ["WU_E_PT_HTTP_STATUS_REQUEST_TIMEOUT", "The service returned HTTP 408.", "Compare the timeout with service health and other clients in that window."],
  "0x80244022": ["WU_E_PT_HTTP_STATUS_SERVICE_UNAVAIL", "The update service returned HTTP 503.", "Check service availability at the failure time and later results for the same ring."],
  "0x8024402C": ["WU_E_PT_WINHTTP_NAME_NOT_RESOLVED", "The proxy or target name could not be resolved.", "Compare the reported failure with the configured update source and proxy."],
  "0x80246007": ["WU_E_DM_NOTDOWNLOADED", "The update content has not been downloaded.", "Check whether delivery was assigned, began and completed for the intended revision."],
  "0x80070070": ["ERROR_DISK_FULL", "The update reports insufficient space.", "Check free space on the actual download or installation volume.", `${servicingDocs}/troubleshoot-windows-update-error-0x80070070`],
  "0x800F081F": ["CBS_E_SOURCE_MISSING", "Servicing could not find required source files.", "Identify the affected package and its expected source.", `${servicingDocs}/fix-windows-update-errors`],
  "0x800F0823": ["CBS_E_NEW_SERVICING_STACK_REQUIRED", "The package requires a newer servicing stack.", "Compare the reported stack version with the package prerequisite.", `${servicingDocs}/troubleshoot-windows-update-error-0x800f0823`],
  "0x800F0831": ["CBS_E_STORE_CORRUPTION", "Servicing reported component store corruption.", "Identify the first affected package and the servicing stage.", `${servicingDocs}/fix-windows-update-errors`],
  "0": ["ERROR_SUCCESS", "The installer reported success.", "Verify the expected version in the intended user or system context."],
  "1601": ["ERROR_INSTALL_SERVICE_FAILURE", "Windows Installer was unavailable.", "Match service status and service events to the attempted installation."],
  "1602": ["ERROR_INSTALL_USEREXIT", "The installation was canceled.", "Check the deployment context and any recorded prompt or cancellation."],
  "1603": ["ERROR_INSTALL_FAILURE", "The installation failed without a specific cause in this code.", "Look for the first failed installer action in the supplied summary."],
  "1605": ["ERROR_UNKNOWN_PRODUCT", "The installer did not recognize an installed target product.", "Check the product identity, version and user versus machine installation context."],
  "1612": ["ERROR_INSTALL_SOURCE_ABSENT", "The required source was unavailable.", "Compare the expected package source with the delivery evidence for the install context."],
  "1618": ["ERROR_INSTALL_ALREADY_RUNNING", "Another installation was in progress.", "Compare the two installation timelines and the earlier result."],
  "1619": ["ERROR_INSTALL_PACKAGE_OPEN_FAILED", "The installer could not open the package.", "Check the package identity and access in the install context."],
  "1620": ["ERROR_INSTALL_PACKAGE_INVALID", "The installer rejected the package format.", "Verify the package type and delivery integrity with the publisher."],
  "1622": ["ERROR_INSTALL_LOG_FAILURE", "The installer could not open its log.", "Check the expected log location and whether the installation context could write there."],
  "1625": ["ERROR_INSTALL_PACKAGE_REJECTED", "Policy prevented installation.", "Refer the package and applicable policy to the deployment owner."],
  "1633": ["ERROR_INSTALL_PLATFORM_UNSUPPORTED", "The package does not support this platform.", "Compare the installer architecture and supported platforms with the targeted operating system."],
  "1638": ["ERROR_PRODUCT_VERSION", "A different version of the product was already installed.", "Compare the detected version with the intended upgrade path."],
  "1639": ["ERROR_INVALID_COMMAND_LINE", "The installer rejected an argument.", "Review the package owner's documented install options and sanitized deployment settings."],
  "1641": ["ERROR_SUCCESS_REBOOT_INITIATED", "The installer succeeded and initiated a restart.", "Confirm a subsequent boot and product detection."],
  "1642": ["ERROR_PATCH_TARGET_NOT_FOUND", "The patch could not match its required product version.", "Compare the installed product and version with the patch prerequisites."],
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
  hyper_v: {
    before: "Confirm guest placement, spare host and storage capacity, and a migration or outage plan for every running guest. Review cluster constraints separately.",
    after: "Verify expected guest states, network and storage availability, and a service check inside each critical guest.",
    source: `${learn}/windows-server/virtualization/hyper-v/features-terminology`,
  },
  iis: {
    before: "Identify affected sites, application pools, shared dependencies, remaining capacity and the plan for requests in flight.",
    after: "Compare pool and site state with the baseline and verify an application transaction, including its dependencies.",
    source: `${learn}/iis/configuration/system.applicationhost/applicationpools/`,
  },
  rd_session_host: {
    before: "Confirm alternate session capacity, active and disconnected sessions, user notice and the plan for new connections.",
    after: "Verify the intended connection policy after restart, a new sign-in and a representative published application.",
    source: `${learn}/powershell/module/remotedesktop/set-rdsessionhost?view=windowsserver2022-ps`,
  },
  sql_availability_replica: {
    before: "Have the database owner confirm replica roles, synchronization, backup readiness, quorum and the planned maintenance order.",
    after: "Verify expected replica roles, data movement and synchronization with the database owner, then check application connectivity.",
    source: `${learn}/sql/database-engine/availability-groups/windows/upgrading-always-on-availability-group-replica-instances`,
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

// A later boot is independent of the reason for that boot or whether a
// package actually became usable. An older sample cannot speak for it.
function restartTimeline({ installed_at, last_boot, observed_at, detected_at }) {
  const installed = instantMs(installed_at);
  const boot = instantMs(last_boot);
  const sampled = instantMs(observed_at);
  const detected = detected_at === undefined ? null : instantMs(detected_at);
  if (![installed, boot, sampled].every(Number.isFinite) || (detected !== null && !Number.isFinite(detected))) {
    return { error: "Use valid ISO timestamps with seconds and an explicit time zone, such as 2026-03-01T14:30:00Z." };
  }
  if (boot > sampled) return { error: "Last boot is later than its observation. Check the device, clocks and time zones." };
  if (sampled <= installed) {
    return { boot_after_install: null, detection_after_both: null, check: "Obtain a boot observation taken after the target installation." };
  }
  const later = Math.max(boot, installed);
  const newer = (a, b) => a == null || a === b ? null : a > b;
  const bootAfter = newer(boot, installed);
  const detectionAfter = newer(detected, later);
  const check = bootAfter === null ? "Tied timestamps cannot establish boot order. Confirm the sequence with independent evidence."
    : !bootAfter ? "No later boot was observed by the sample time. Check whether the installer required one."
      : !detectionAfter ? "A later boot was observed. Confirm the expected version after that boot."
        : "Boot and detection follow the installation. Check current restart indications and workload health separately.";
  return {
    boot_after_install: bootAfter, detection_after_both: detectionAfter, check,
    note: "Timing alone cannot establish restart cause, update success or current readiness.",
  };
}

function windowsTool(name, label, description, properties, required, run, optionalSkills = Object.keys(WINDOWS_WORKFLOWS)) {
  const definition = toolDefinition(name, description, properties, required, { optionalSkills });
  return {
    definition, label,
    run(args) {
      try { validateSchemaValue(args, definition.function.parameters); }
      catch { return { error: `Check the fields and allowed values for ${name}. Supply no extra data.` }; }
      return run(args);
    },
  };
}

// A reported success without a completed restart and version detection is
// still pending. An absent report must stay in the denominator.
function rolloutSummary({ target, verified, failed, pending }) {
  const unknown = target - verified - failed - pending;
  if (unknown < 0) return { error: "Counts exceed the target. Use one outcome per device from the same rollout group and time." };
  return { target, verified, failed, pending, unknown, unverified: target - verified,
    verified_percent: 100 * verified / target, failed_percent: 100 * failed / target,
    note: "Percentages use the entire target group. Compare with the agreed rollout criteria." };
}

const count = (description, minimum = 0) => param.integer(description, { minimum, maximum: 1_000_000_000 });
const timestamp = description => param.string(description, { minLength: 20, maxLength: 35 });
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
  windowsTool("windows_restart_timeline", "Comparing restart evidence",
    "Compare installation, last boot and optional version detection on one device offline. Use ISO timestamps with seconds and Z or offset. Ties within a millisecond are inconclusive.",
    {
      installed_at: timestamp("Completion time of the target installation."),
      last_boot: timestamp("Last boot recorded in the uptime sample."),
      observed_at: timestamp("When that boot observation was collected."),
      detected_at: timestamp("Optional confirmation time for the exact installed version."),
    }, ["installed_at", "last_boot", "observed_at"], restartTimeline),
  windowsTool("windows_maintenance_review", "Reviewing Windows maintenance",
    "Review supplied Windows patch or reboot evidence for one role offline. Use unknown for stale or conflicting evidence. Never approves or performs work.",
    {
      role: param.string("Review every applicable role separately.", { enum: [...Object.keys(roles), "unknown"] }),
      servicing: param.string("Current install or servicing state.", { enum: ["idle", "busy", "failed", "unknown"] }),
      reboot: param.string("Latest pending restart indication.", { enum: ["pending", "none_reported", "unknown"] }),
      workload: param.string("Ready requires owner-confirmed role, dependency and recovery checks.", { enum: ["ready", "blocked", "unknown"] }),
      window: { type: "object", description: "Omit if timing is unknown.", properties: budget, required: Object.keys(budget), additionalProperties: false },
    }, ["role", "servicing", "reboot", "workload"], reviewMaintenance),
  windowsTool("windows_rollout_summary", "Reconciling rollout results",
    "Reconcile disjoint Windows deployment counts for one group and reporting time. Omitted devices remain unknown.",
    {
      target: count("Total targeted devices after exclusions.", 1),
      verified: count("Devices with verified successful installs and detection."),
      failed: count("Confirmed failures."),
      pending: count("Known incomplete installs, restarts or detection checks."),
    }, ["target", "verified", "failed", "pending"], rolloutSummary, ["windows-rollout"]),
];
