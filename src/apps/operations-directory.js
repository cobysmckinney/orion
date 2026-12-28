// Public descriptions for Settings and the site demo.
export const OPERATIONS_DIRECTORY = [
  {
    id: "cloudflare", name: "Cloudflare", category: "Operations",
    description: "Zone status and Pages deployments",
    reads: ["Status, pause state and dates for a zone you identify", "Pages project names, deployment environments, stages and status"],
  },
  {
    id: "betterstack", name: "Better Stack Uptime", category: "Operations",
    description: "Incidents and monitor availability",
    reads: ["Incident names, status, times and monitor IDs", "Seven days of uptime, downtime and incident counts for a monitor"],
  },
  {
    id: "pagerduty", name: "PagerDuty", category: "Operations",
    description: "Service health and incident status",
    reads: ["Service names and status", "Incident numbers, titles, status, urgency, priority and times"],
  },
  {
    id: "sentry", name: "Sentry", category: "Operations",
    description: "Projects, issue severity and frequency",
    reads: ["Project names, platforms and creation dates", "Issue IDs, status, severity, priority, dates and event and user counts"],
  },
];
