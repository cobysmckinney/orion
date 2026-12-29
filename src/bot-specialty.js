// Public descriptions, never captures from the instructions. The same
// small vocabulary runs in the desktop, the demo and unattended agents.
// Prefer the work over its inputs or tools ("track invoices in Excel").
const roles = [
  ["Sales analysis", /\bsales (?:data|reports?|trends?|figures|analysis|performance|forecasts?)\b/],
  ["Market research", /\b(?:competitors?|competitive analysis|market research|market trends?)\b/],
  ["Endpoint management", /\b(?:tanium|intune|endpoint (?:management|health|security)|patch (?:management|deployment|compliance))\b/],
  ["Data analysis and reporting", /\b(?:data (?:analyst|analysis|analytics|visuali[sz]ation)|analy[sz]e (?:the )?data|analytics|statistics|datasets?|charts?|dashboards?|sql|metrics|kpis?)\b/],
  ["Presentations and slides", /\b(?:presentations?|powerpoint|slide decks?|slides?)\b/],
  ["Supplier quotes", /\b(?:(?:supplier|vendor|contractor) (?:quotes?|bids?|proposals?|pricing)|(?:compare|collect|request|review) (?:quotes?|bids?)|rfqs?)\b/],
  ["Investment research", /\b(?:investments?|investing|stock market|stocks and shares|stock prices?)\b/],
  ["Purchasing and procurement", /\b(?:procurement|purchasing|sourcing|purchase orders?)\b/],
  ["Order tracking", /\b(?:orders|order (?:status|tracking|updates?|history)|shipments?|deliveries|tracking numbers?|track (?:my |an? )?order)\b/],
  ["Inventory management", /\b(?:inventory|stock levels?|restocking|warehouse)\b/],
  ["Travel planning", /\b(?:travel|trips?|itinerar(?:y|ies)|flights?|hotels?|vacations?|airfare)\b/],
  ["Price tracking and comparison", /\b(?:prices?|pricing|pricewatch)\b/],
  ["Invoices and payments", /\b(?:invoices?|invoicing|billing|overdue bills?|accounts (?:payable|receivable))\b/],
  ["Expenses and receipts", /\b(?:expenses?|receipts?|reimbursements?)\b/],
  ["Time tracking and timesheets", /\b(?:time ?sheets?|time tracking|billable hours?)\b/],
  ["Bookkeeping and accounting", /\b(?:bookkeep(?:er|ing)|account(?:ant|ing)|payroll|bank statements?|reconciliation)\b/],
  ["Budgeting and finances", /\b(?:budgets?|budgeting|finances?|financial (?:planning|reports?|analysis)|spending)\b/],
  ["Contracts and legal review", /\b(?:contracts?|agreements?|legal (?:review|research)|lawyer|paralegal)\b/],
  ["Grant applications", /\b(?:grants|grant (?:applications?|proposals?|writing|writer)|funding proposals?)\b/],
  ["Recruiting and hiring", /\b(?:recruit(?:er|ing|ment)|hiring|job candidates?|job applicants?)\b/],
  ["Job search and resumes", /\b(?:job search|job applications?|resumes?|résumés?|cover letters?|job listings?)\b/],
  ["Customer support", /\b(?:customer (?:support|service|queries|questions|complaints)|support (?:requests?|tickets?))\b/],
  ["Sales and leads", /\b(?:sales|crm|prospects?|salesforce|lead generation)\b/],
  ["Social media", /\b(?:social media|social posts?|linkedin|instagram|tiktok|tweets?)\b/],
  ["Marketing and advertising", /\b(?:marketing|advertising|ad campaigns?|seo|search engine optimi[sz]ation)\b/],
  ["Briefings and summaries", /\b(?:daily|morning|evening|weekly) (?:briefs?|briefings?|digests?)\b/],
  ["Meeting notes and action items", /\b(?:meeting (?:notes?|transcripts?|summar(?:y|ies)|recaps?|minutes)|minutes of (?:the )?meeting|action items?)\b/],
  ["Calendar and scheduling", /\b(?:calendars?|appointments?|(?:book|schedule|reschedule|arrange) (?:my )?meetings?|scheduling)\b/],
  ["Project management", /\b(?:projects|project (?:management|manager|planning|plans?|updates?|deadlines?)|milestones?|sprints?|kanban)\b/],
  ["Tasks and reminders", /\b(?:to do lists?|task lists?|reminders?|remind me|weekly planning)\b/],
  ["Code review", /\b(?:code review(?:s|er)?|review (?:my |the )?code|pull requests?|merge requests?)\b/],
  ["Software testing", /\b(?:unit tests?|test suites?|test automation|automated tests?|regression tests?|quality assurance)\b/],
  ["IT support and troubleshooting", /\b(?:it support|tech(?:nical)? support|troubleshoot(?:ing)?|help ?desk)\b/],
  ["Systems administration", /\b(?:sysadmin|systems? admin(?:istration|istrator)?|servers?|active directory|devops|windows (?:admin|events?|logs?|workstations?|devices?)|linux)\b/],
  ["Security and compliance", /\b(?:cybersecurity|security (?:audits?|reviews?|alerts?|incidents?)|compliance)\b/],
  ["Web development", /\b(?:web (?:developer|development)|front ?end|html|css|react components?)\b/],
  ["Automation and scripting", /\b(?:automate|automation|scripting|powershell|shell scripts?)\b/],
  ["Software development and debugging", /\b(?:write code|source code|coding|programming|programmer|software (?:developer|engineer|development)|debug(?:ging)?|bugs?|python|javascript|typescript)\b/],
  ["Spreadsheets and formulas", /\b(?:spreadsheets?|excel|google sheets|workbooks?|csv|pivot tables?)\b/],
  ["File organization", /\b(?:(?:sort|organi[sz]e|rename|categori[sz]e|clean up) (?:my |the )?(?:files|folders|downloads|documents)|duplicate files|files in order)\b/],
  ["Translation", /\b(?:translat(?:e|ing|ion|ions|or)|locali[sz]ation)\b/],
  ["Teaching and tutoring", /\b(?:tutor(?:ing)?|teach(?:er|ing)?|lesson plans?|quizzes|flashcards?|study guides?)\b/],
  ["Meal planning and recipes", /\b(?:meals?|recipes?|cooking|chef|menus?|nutrition)\b/],
  ["Fitness and exercise", /\b(?:workouts?|fitness|exercise|training plans?|personal trainer)\b/],
  ["Weather forecasts", /\b(?:weather|meteorolog(?:y|ist))\b/],
  ["News monitoring", /\b(?:news|headlines?|press coverage)\b/],
  ["Research and fact-checking", /\b(?:research(?:er|ing)?|fact check(?:er|ing)?|compare sources|verify claims|literature reviews?|evidence)\b/],
  ["Email and inbox management", /\b(?:inbox(?:es)?|e ?mails?|mailbox(?:es)?|gmail|outlook|draft (?:replies|responses)|new mail)\b/],
  ["Writing and editing", /\b(?:writer|proofread(?:er|ing)?|edit(?:or|ing)?|copywriting|rewrite|blog posts?|articles?|drafts)\b/],
];

// An unusual subject can still have a recognizable job. Use these only
// when no more specific role fits anywhere in the instructions.
const activities = [
  ["Summaries and reports", /\b(?:summari[sz](?:e|ing)|summaries|reports?|recaps?|briefings?)\b/],
  ["Monitoring and alerts", /\b(?:monitor(?:ing)?|watch for|track changes|alert me|notify me)\b/],
  ["Analysis and comparison", /\b(?:analy[sz](?:e|ing)|analysis|compar(?:e|ing|ison)|evaluate)\b/],
  ["Planning and coordination", /\b(?:planning|coordinate|organi[sz]ing|plan (?:my|our|the))\b/],
  ["Writing and editing", /\b(?:write|writing|draft|edit)\b/],
];

// Skip quoted examples, contact details and limits like “never send
// email”. A later sentence can explain an otherwise generic first task.
export function customSpecialty(instructions) {
  const text = instructions.normalize("NFKC").toLowerCase()
    .replace(/(?:^|\s)\S*(?:@|:\/\/)\S+|\bwww\.\S+/g, " ")
    .replace(/["“][^"”\n]*["”]|`[^`\n]*`/g, " ")
    .replace(/[ \t_-]+/g, " ");
  let activity;
  for (const sentence of text.split(/[.!?;\n]+|\b(?:but|instead)\b/)) {
    const [task] = sentence.split(/\b(?:never|no|not|cannot|can['’]t|don['’]t|avoid|without|unless|before|for example|password|api key|secret)\b/, 1);
    if (!/[a-z]{3}/.test(task)) continue;
    const role = roles.find(([, pattern]) => pattern.test(task));
    if (role) return role[0];
    activity ??= activities.find(([, pattern]) => pattern.test(task));
  }
  return activity?.[0] ?? "";
}
