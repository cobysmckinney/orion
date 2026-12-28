// Public descriptions and editable example prompts. The desktop and the
// demo share this list. Suggested apps confer no access to an account.
export const OPTIONAL_SKILLS = [
  {
    name: "front-end-design", title: "Front-end design", category: "Design", icon: "layout",
    summary: "Design responsive layouts, size type and check color contrast.",
    aliases: "frontend front end website UI UX CSS HTML typography grid breakpoints",
    example: "Design a two-column reading list that stacks on phones. Scale headings from 24 to 40 px between 360 and 1280 px, and check #596378 on white.",
    apps: ["figma", "zeplin", "webflow"],
  },
  {
    name: "network-engineering", title: "Network engineering", category: "Engineering", icon: "network",
    summary: "Plan IPv4 and IPv6 subnets, check overlaps and estimate transfer times.",
    aliases: "networking CIDR IP mask bandwidth capacity routing VLAN",
    example: "Split 192.0.2.0/24 into four equal subnets. Show the usable ranges and check which subnet contains 192.0.2.66.",
    apps: ["cloudflare", "betterstack"],
  },
  {
    name: "windows-client", title: "Windows client support", category: "Windows", icon: "monitor",
    summary: "Triage update failures, app crashes and unexpected restarts.",
    aliases: "windows endpoint workstation administration desktop troubleshooting event log patches reboot health Windows 10 11 MSI KB",
    example: "A Windows 11 client returned 0x80240016 during an update. The last check showed a restart pending. What evidence would distinguish that from a second installer?",
    apps: ["tanium"],
  },
  {
    name: "windows-server", title: "Windows Server administration", category: "Windows", icon: "server",
    summary: "Review server roles, dependencies, patch windows and restart risks.",
    aliases: "windows endpoint administration servers domain controller AD DNS cluster maintenance Active Directory reboot health uptime patching IIS Hyper-V SQL Remote Desktop RDS SMB",
    example: "Assess a cluster node with a pending restart and unknown spare capacity. There are 60 minutes left. The work takes 25 minutes, validation takes 15 and recovery takes 30.",
    apps: ["tanium", "pagerduty"],
  },
  {
    name: "windows-rollout", title: "Windows app rollouts", category: "Windows", icon: "layers",
    summary: "Check pilot results, installer codes and readiness for the next group.",
    aliases: "endpoint administration deployment patching Windows Update software distribution MSI ring app rollout detection restart",
    example: "Review a 100-device deployment pilot. 78 installs are verified, 5 failed with MSI 1603 and 10 await restart with MSI 3010. How many still need evidence?",
    apps: ["tanium"],
  },
  {
    name: "accessibility-review", title: "Accessibility review", category: "Design", icon: "accessibility",
    summary: "Check keyboard access, focus, labels and WCAG text contrast.",
    aliases: "a11y screen reader colors forms ARIA",
    example: "Review this checkout button for accessibility and propose a fix. It’s a clickable div with a cart icon, no text, and #999 on white.",
    apps: ["figma", "zeplin"],
  },
  {
    name: "release-readiness", title: "Release readiness", category: "Engineering", icon: "check",
    summary: "Match a release to its build, test evidence and rollback steps.",
    aliases: "development hosting deployment deploy preview QA software launch",
    example: "Make a release checklist for a static site changing its checkout link. The staging build passed. Mobile and production checks are still open.",
    apps: ["github", "gitlab", "vercel", "netlify", "render", "digitalocean"],
  },
  {
    name: "incident-review", title: "Incident review", category: "Engineering", icon: "pulse",
    summary: "Reconstruct a service outage and identify follow-up work.",
    aliases: "operations postmortem outage monitoring reliability uptime SRE",
    example: "Write a brief incident review. Errors began at 14:00 UTC, an alert fired at 14:04, and service recovered at 14:23 after a rollback. The cause is unknown.",
    apps: ["pagerduty", "sentry", "betterstack", "cloudflare"],
  },
  {
    name: "spreadsheet-audit", title: "Spreadsheet audit", category: "Data", icon: "table",
    summary: "Trace totals, compare formulas and flag missing or duplicate records.",
    aliases: "Excel sheets numbers CSV analysis reconciliation accounting",
    example: "Reconcile these orders against the reported total of 130. Order A is 60, order B is 40, and order B appears again for 40. Flag what needs checking.",
    apps: ["google", "microsoft", "airtable"],
  },
  {
    name: "data-visualization", title: "Data visualization", category: "Data", icon: "chart",
    summary: "Choose a chart, check its scale and explain what changed.",
    aliases: "charts graphs dashboard analysis trends plots",
    example: "Make an accessible chart of weekly signups, 82, 120, 98 and 146 in weeks 1–4. Include a one-sentence takeaway and the data.",
    apps: ["google", "microsoft", "airtable"],
  },
  {
    name: "user-research", title: "User research", category: "Product", icon: "chat",
    summary: "Group interview notes by theme and connect findings to evidence.",
    aliases: "product UX survey feedback interviews discovery usability testing",
    example: "Group these three comments into themes, preserving disagreements. A said sign-in was easy. B missed the sign-in link. C wanted a guest option.",
    apps: ["typeform", "miro", "coda", "notion"],
  },
  {
    name: "project-planning", title: "Project planning", category: "Product", icon: "layers",
    summary: "Turn a brief into milestones, dependencies and acceptance checks.",
    aliases: "roadmap milestones brief projects specification sprint management planning",
    example: "Plan a two-week pilot for a new help center. Two writers are available, and legal review takes three working days. Call out risky assumptions.",
    apps: ["linear", "asana", "clickup", "monday", "workflowy"],
  },
  {
    name: "technical-writing", title: "Technical writing", category: "Writing", icon: "doc",
    summary: "Write setup guides with prerequisites, checks and recovery steps.",
    aliases: "documentation docs instructions developer tutorials how to CMS publishing",
    example: "Write a quick-start guide from these notes. Select Import, choose a UTF-8 CSV, preview the column names and confirm. Invalid dates block the import.",
    apps: ["readwise", "contentful", "storyblok", "datocms", "notion"],
  },
];

export const OPTIONAL_SKILL_NAMES = OPTIONAL_SKILLS.map(skill => skill.name);
