// Public catalog only. The website can show the same apps and access
// descriptions as Settings without importing an adapter or opening a store.
import { COLLABORATION_DIRECTORY } from "./collaboration-directory.js";
import { DESIGN_DIRECTORY } from "./design-directory.js";
import { HOSTING_DIRECTORY } from "./hosting-directory.js";
import { OPERATIONS_DIRECTORY } from "./operations-directory.js";

export const GOOGLE_PERMISSIONS = [
  { id: "gmail", name: "Gmail", description: "Search mail and read message text. Attachments stay in Gmail.", scope: "gmail.readonly" },
  { id: "calendar", name: "Calendar", description: "Read events on your calendars.", scope: "calendar.events.readonly" },
  { id: "drive", name: "Drive", description: "Search file names and read file details.", scope: "drive.metadata.readonly" },
  { id: "docs", name: "Docs", description: "Read text in Google documents.", scope: "documents.readonly" },
  { id: "sheets", name: "Sheets", description: "Read spreadsheet tabs and cell values.", scope: "spreadsheets.readonly" },
  { id: "slides", name: "Slides", description: "Read slide text in presentations.", scope: "presentations.readonly" },
  { id: "tasks", name: "Tasks", description: "Read task lists and tasks.", scope: "tasks.readonly" },
];
export const GOOGLE_SCOPES = GOOGLE_PERMISSIONS.map(({ id, name, description }) => ({ id, name, description }));

// The model's instructions include parameter names and API syntax. People
// deciding whether to grant access need to see what data Gizmo can read.
const apps = [
  {
    id: "google", name: "Google Workspace", category: "Google Workspace",
    description: "Gmail, Calendar, Drive, Docs, Sheets, Slides and Tasks",
    permissions: GOOGLE_SCOPES,
  },
  {
    id: "slack", name: "Slack", category: "Communication",
    description: "Catch up on recent messages only in public channels the bot has joined",
    reads: ["Names of public channels the Slack bot has joined", "Recent messages, authors, timestamps and reply counts in those channels"],
  },
  {
    id: "notion", name: "Notion", category: "Productivity",
    description: "Shared pages and databases",
    reads: ["Pages and data sources shared with the connection", "Page text, content blocks and database entries"],
  },
  {
    id: "linear", name: "Linear", category: "Projects",
    description: "Issues, assignments and due dates",
    reads: ["Your open issues and issues found by title", "Descriptions, status, assignees, priorities and due dates"],
  },
  {
    id: "asana", name: "Asana", category: "Projects",
    description: "Workspaces, projects and assigned tasks",
    reads: ["Workspaces and active projects", "Open tasks, notes, assignees and due dates"],
  },
  {
    id: "todoist", name: "Todoist", category: "Productivity",
    description: "Projects, active tasks and deadlines",
    reads: ["Projects and tasks, including overdue tasks and those due today", "Descriptions, priorities, due dates and deadlines"],
  },
  {
    id: "clickup", name: "ClickUp", category: "Projects",
    description: "Open tasks across workspaces",
    reads: ["Workspaces and open tasks, including your assignments", "Task descriptions, status, priorities and due dates"],
  },
  {
    id: "airtable", name: "Airtable", category: "Business",
    description: "Bases, tables and record previews",
    reads: ["Names of bases and tables available to the token", "Up to six simple cell values per record"],
  },
  {
    id: "dropbox", name: "Dropbox", category: "Files",
    description: "Find files by name and list folders. File contents stay in Dropbox.",
    reads: ["File and folder names and paths", "File sizes and modification dates. File contents stay in Dropbox."],
  },
  {
    id: "calendly", name: "Calendly", category: "Business",
    description: "Upcoming meetings and booking links",
    reads: ["Names and times of upcoming meetings", "Active event types, durations and public booking links"],
  },
  {
    id: "gitlab", name: "GitLab.com", category: "Development",
    description: "Projects, issues and merge requests",
    reads: ["Project names, paths and recent activity dates", "Issue and merge request descriptions, authors, status and branches"],
  },
  {
    id: "figma", name: "Figma", category: "Design",
    description: "Team folders, design files and comments",
    reads: ["Folders, file names, page names and modification dates", "File comments if you grant access to them"],
  },
  {
    id: "hubspot", name: "HubSpot", category: "Business",
    description: "Contacts and deals",
    reads: ["Contact names, email addresses, companies, job titles and lifecycle stages", "Deal stages, amounts and close dates if you grant access to deals"],
  },
  {
    id: "box", name: "Box", category: "Files",
    description: "Folder listings and file details",
    reads: ["File and folder names, descriptions and locations", "Sizes and modification dates. File contents stay in Box."],
  },
  {
    id: "bitbucket", name: "Bitbucket Cloud", category: "Development",
    description: "Workspaces and repository details",
    reads: ["Workspace and repository names", "Repository descriptions, visibility, language and default branch"],
  },
  {
    id: "toggl", name: "Toggl Track", category: "Productivity",
    description: "Time entries and the running timer",
    reads: ["Recent time entries and the current timer", "Descriptions, project IDs, times, duration and billable status"],
  },
  {
    id: "monday", name: "monday.com", category: "Projects",
    description: "Boards, groups and items",
    reads: ["Board names, groups and item lists", "Item details and column values"],
  },
  {
    id: "webflow", name: "Webflow", category: "Development",
    description: "Sites, page paths and draft status",
    reads: ["Sites and their pages, including drafts", "Page paths, titles, SEO descriptions and publication status"],
  },
  {
    id: "miro", name: "Miro", category: "Projects",
    description: "Boards, cards and sticky notes",
    reads: ["Board names and descriptions", "Board items, including text on cards and sticky notes"],
  },
  {
    id: "raindrop", name: "Raindrop.io", category: "Productivity",
    description: "Bookmark collections, saved links and notes",
    reads: ["Top-level collections and saved bookmarks", "Titles, links, excerpts, notes and tags"],
  },
  ...COLLABORATION_DIRECTORY, ...DESIGN_DIRECTORY, ...HOSTING_DIRECTORY, ...OPERATIONS_DIRECTORY,
  {
    id: "tanium", name: "Tanium ARAD", category: "Windows",
    description: "Question results, patch deployments and saved reports",
    permissions: [
      { id: "gateway", name: "Gateway", description: "Sign-in status, patch deployment timing and restart settings, and saved report dates and status counts." },
      { id: "cached_compliance", name: "Cached C2C counts", description: "If enabled with Windows CAC, compliance counts for up to 25 endpoints. No live scan or device details." },
      { id: "server", name: "Server (REST)", description: "Sign-in status and status counts from a question you already ran. Gizmo never submits a question." },
    ],
  },
];

export const APP_INFO = Object.fromEntries(apps.map(app => [app.id, app]));

export function directoryEntry({ id, name, category, description, reads, permissions }, granted) {
  const actions = permissions
    ? permissions.filter(item => !granted || granted.includes(item.id)).map(item => item.name + " · " + item.description)
    : reads ?? [];
  return { id, name, category, description, actions };
}
