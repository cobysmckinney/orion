import { action, get, item, label, link, list, numeric, one, segment } from "./services-common.js";

const GITLAB = "https://gitlab.com/api/v4";

// Project issue and merge request URLs take the project-local iid. The
// global id in the same response cannot be used to read that item back.
function gitlabWork(row, detail) {
  return item(row.iid, {
    project_id: row.project_id, title: row.title, state: row.state, author: row.author?.username,
    updated_at: row.updated_at, url: link(row.web_url, "gitlab.com"),
    description: detail ? row.description : undefined, due_date: row.due_date,
    source_branch: row.source_branch, target_branch: row.target_branch, draft: row.draft,
  });
}

function openWork(resource, name) {
  return action(`List open ${name} for project ID parent. Optional query searches titles and descriptions.`,
    ["parent"], ["query"], async ({ parent, query, limit }, request) => {
      const rows = await get(request, `${GITLAB}/projects/${numeric(parent)}/${resource}`, {
        state: "opened", order_by: "updated_at", per_page: limit, search: query,
      });
      return list(rows, limit, row => gitlabWork(row, false));
    });
}

function workDetail(resource, name) {
  return action(`Read a ${name} by project ID parent and project-local number id.`,
    ["parent", "id"], [], async ({ parent, id }, request) => {
      const row = await get(request, `${GITLAB}/projects/${numeric(parent)}/${resource}/${numeric(id)}`);
      return one(row, value => gitlabWork(value, true));
    });
}

export const gitlab = {
  id: "gitlab", name: "GitLab.com", category: "Development",
  description: "Find projects, issues and merge requests on GitLab.com.",
  setup: "Create a GitLab.com personal access token with the read_api scope.",
  help: "https://docs.gitlab.com/user/profile/personal_access_tokens/",
  hosts: ["gitlab.com"], auth: "private-token",
  async check(request) {
    return label((await get(request, `${GITLAB}/user`))?.username);
  },
  actions: {
    list_projects: action("List projects you belong to by recent activity. Optional query searches names and paths.",
      [], ["query"], async ({ query, limit }, request) => {
        const rows = await get(request, `${GITLAB}/projects`, {
          membership: true, simple: true, order_by: "last_activity_at", per_page: limit, search: query,
        });
        return list(rows, limit, row => item(row.id, {
          name: row.name, path: row.path_with_namespace, last_activity_at: row.last_activity_at, url: link(row.web_url, "gitlab.com"),
        }));
      }),
    list_issues: openWork("issues", "issues"),
    get_issue: workDetail("issues", "GitLab issue"),
    list_merge_requests: openWork("merge_requests", "merge requests"),
    get_merge_request: workDetail("merge_requests", "merge request"),
  },
};

const BITBUCKET = "https://api.bitbucket.org/2.0";

function repository(row) {
  return item(row.slug, {
    name: row.name, workspace: row.workspace?.slug, description: row.description, language: row.language,
    private: row.is_private, default_branch: row.mainbranch?.name, updated_at: row.updated_on,
    url: link(row.links?.html?.href, "bitbucket.org"),
  });
}

export const bitbucket = {
  id: "bitbucket", name: "Bitbucket Cloud", category: "Development",
  description: "Browse workspaces and read repository details.",
  setup: "Use a user OAuth 2 access token with account and repository scopes. Replace it when it expires after one hour.",
  help: "https://developer.atlassian.com/cloud/bitbucket/rest/intro/#authentication",
  hosts: ["api.bitbucket.org"], auth: "bearer",
  async check(request) {
    return label((await get(request, `${BITBUCKET}/user`, { fields: "display_name" }))?.display_name);
  },
  actions: {
    // Bitbucket's minimum page size is 10. The returned list still honors a smaller limit.
    list_workspaces: action("List your workspaces. Each id is a workspace slug.", [], [], async ({ limit }, request) => {
      const page = await get(request, `${BITBUCKET}/user/workspaces`, { pagelen: Math.max(10, limit) });
      return list(page?.values, limit, ({ workspace }) => item(workspace?.slug, { name: workspace?.name }));
    }),
    list_repositories: action("List repositories in the workspace with slug parent.", ["parent"], [], async ({ parent, limit }, request) => {
      const page = await get(request, `${BITBUCKET}/repositories/${segment(parent)}`, { pagelen: Math.max(10, limit) });
      return list(page?.values, limit, repository);
    }),
    get_repository: action("Read a repository by workspace slug parent and repository slug id.",
      ["parent", "id"], [], async ({ parent, id }, request) =>
        one(await get(request, `${BITBUCKET}/repositories/${segment(parent)}/${segment(id)}`), repository)),
  },
};
