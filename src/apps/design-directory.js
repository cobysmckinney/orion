// Public access descriptions shared by Settings and the website.
export const DESIGN_DIRECTORY = [
  {
    id: "contentful", name: "Contentful", category: "Design",
    description: "Spaces, entries and media details",
    reads: ["Space names and entry titles, summaries and publication status, including drafts",
      "Asset names, descriptions, formats and dimensions in the master environment"],
  },
  {
    id: "storyblok", name: "Storyblok", category: "Design",
    description: "Stories and reusable components in EU spaces",
    reads: ["Space names, story paths, summaries and publication status, including drafts",
      "Component names and types when you grant access to them"],
  },
  {
    id: "zeplin", name: "Zeplin", category: "Design",
    description: "Design screens, colors and typography",
    reads: ["Projects, screen names, descriptions, dimensions and version counts",
      "Colors and text styles in each project’s local styleguide"],
  },
  {
    id: "datocms", name: "DatoCMS", category: "Design",
    description: "Content models, records and media details",
    reads: ["Models, record titles, summaries and publication status, including drafts",
      "Upload names, dimensions and credits in the primary environment"],
  },
];
