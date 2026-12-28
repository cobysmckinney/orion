// Shared by Settings and the site demo. Keep transport and account details
// in the adapters so browsing the directory never loads them.
export const COLLABORATION_DIRECTORY = [
  {
    id: "coda", name: "Superhuman Docs (Coda)", category: "Productivity",
    description: "Docs, pages, tables and columns",
    reads: ["Doc and page titles, tables and columns", "A plain text preview of a selected page"],
  },
  {
    id: "typeform", name: "Typeform", category: "Business",
    description: "Workspaces, forms and questions",
    reads: ["Workspace names, form counts, titles and visibility", "Question titles and types. Responses stay in Typeform."],
  },
  {
    id: "workflowy", name: "Workflowy", category: "Productivity",
    description: "Outlines, shortcuts and to-dos",
    reads: ["Shortcuts, bullet text and completion status", "Notes on a selected item"],
  },
  {
    id: "readwise", name: "Readwise Reader", category: "Productivity",
    description: "Saved reading, tags and reading progress",
    reads: ["Titles, authors, tags, reading lists and progress", "Summary and notes for a selected document"],
  },
];
