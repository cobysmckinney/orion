const evidencePolicy = "Use redacted summaries or existing Windows tools when available and permitted. host_facts can collect and save facts on first use. event_log_query saves full matches. Avoid raw logs, secrets, probing, elevation and host changes. For a connected Tanium account, check apps_list before using a known report or deployment ID. Keep truncated counts partial. Report definition dates cannot establish data freshness. Use windows_restart_timeline with one device's actual installation and boot observations, never an assignment time or rollout schedule.";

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
    "Account for SMB writes, Hyper-V guests, Remote Desktop sessions, IIS pools or SQL replica synchronization as applicable. For app servers, confirm dependencies, traffic and a known-good transaction. Agree on stop conditions and recovery with the owner.",
    "Confirm the approved window and time zone. Give windows_maintenance_review the remaining minutes and work, validation and rollback estimates for each role. Carry every blocker and unknown into the combined assessment. Never authorize a restart.",
    "Compare later evidence with the expected KB or version, required boot, pending reasons and role-specific service baseline. Flag unresolved regressions before another node or rollout group is considered.",
  ],
  "windows-rollout": [
    "Use for Windows application deployments, staged patch rollouts, installer detection, pilot results and deciding whether to expand to another ring.",
    "Define the approved version, target group, exclusions, assignment time and acceptance criteria. Confirm installation context, architecture, prerequisites, detection rule, reboot behavior and recovery owner. Keep pilots representative of user and device types.",
    evidencePolicy,
    "Separate targeting, content delivery, installation, reboot and detection. Align the last report and health_check_run summary with deployment time. Use windows_update_code for the original MSI result or update HRESULT. A wrapper can return its own code.",
    "Use windows_rollout_summary only with disjoint counts for the same cohort and time. Reconcile verified installs, failures, pending and unknowns. A reported install without version detection is unverified. A report row count is not necessarily a device count.",
    "For an interruption, use windows_maintenance_review with evidence for each client or server role. Flag missing time for validation and rollback. Require a working application check, an agreed monitoring interval and explicit acceptance before expansion.",
    "Return a short decision, denominators, the first failing stage and the safest next verification. Keep holds and unknowns visible. No installs, restarts, policy changes or assignment changes follow from a review.",
  ],
};
