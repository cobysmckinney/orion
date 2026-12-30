import { APP_INFO } from "./directory.js";
import { AppProblem } from "./request.js";
import { account, action, detail, items, key, link, text, unexpected } from "./work-common.js";
import { linearId, linearIssueKey, linearStatusName } from "../event-task.js";

// GraphQL documents are fixed. User-supplied text only goes in variables.
const issueFields = "id identifier title state { name } assignee { name } priorityLabel dueDate url";
const assignedIssues = `query Assigned($limit: Int!) {
  viewer {
    assignedIssues(first: $limit, orderBy: updatedAt, filter: { state: { type: { nin: ["completed", "canceled"] } } }) {
      nodes { ${issueFields} }
      pageInfo { hasNextPage }
    }
  }
}`;
const matchingIssues = `query Matching($query: String!, $limit: Int!) {
  issues(first: $limit, filter: { title: { containsIgnoreCase: $query } }) { nodes { ${issueFields} } pageInfo { hasNextPage } }
}`;
const oneIssue = `query Detail($id: String!) { issue(id: $id) { ${issueFields} description } }`;
// A watch never needs the title, body, assignee or other issue content.
// Only setup and resume need the team's list of possible transitions.
const watchQuery = `query WatchIssue($id: String!) { issue(id: $id) { id identifier state { id name } } }`;
const choicesQuery = `query WatchChoices($id: String!) {
  issue(id: $id) {
    id identifier state { id name }
    team { states(first: 50) { nodes { id name } pageInfo { hasNextPage } } }
  }
}`;

async function linearQuery(request, query, variables = {}) {
  const result = await request({ url: "https://api.linear.app/graphql", method: "POST", body: { query, variables } });
  // A GraphQL response can contain partial data alongside an error.
  if (!result?.data || (result.errors && (!Array.isArray(result.errors) || result.errors.length))) {
    throw new AppProblem("Linear could not complete this query. Check the key's read access and issue ID.");
  }
  return result.data;
}

function issue(row) {
  return {
    id: key(row.id), identifier: text(row.identifier), title: text(row.title), status: text(row.state?.name),
    assignee: text(row.assignee?.name), priority: text(row.priorityLabel), due: text(row.dueDate),
    url: link(row.url, "linear.app"),
  };
}

function watchId(id) {
  if (!linearId(id)) unexpected();
  return id;
}

function watchState(state) {
  const name = linearStatusName(state?.name);
  if (!name) unexpected();
  return { id: watchId(state.id), name };
}

export const linear = {
  ...APP_INFO.linear,
  setup: "Create a personal API key in Security & Access with Read permission. Limit access to the teams you need.",
  help: "https://linear.app/docs/api-and-webhooks",
  hosts: ["api.linear.app"], auth: "raw",
  async check(request) {
    const { viewer } = await linearQuery(request, "query Account { viewer { id name } }");
    return account(viewer?.id, viewer?.name);
  },
  async watchIssue(request, id, choices) {
    const { issue } = await linearQuery(request, choices ? choicesQuery : watchQuery, { id: watchId(id) });
    const identifier = linearIssueKey(issue?.identifier);
    if (!identifier) unexpected();
    const result = { id: watchId(issue.id), identifier, state: watchState(issue.state) };
    if (!choices) return result;
    const page = issue.team?.states;
    if (page?.pageInfo?.hasNextPage !== false || !Array.isArray(page.nodes) || page.nodes.length > 50) unexpected();
    const states = page.nodes.map(watchState);
    if (new Set(states.map(row => row.id)).size !== states.length ||
        new Set(states.map(row => row.name.toLowerCase())).size !== states.length ||
        !states.some(row => row.id === result.state.id && row.name === result.state.name)) unexpected();
    return { ...result, states };
  },
  actions: {
    my_issues: action("List your open Linear issues, most recently updated first.", [], [], async ({ limit }, request) => {
      const { viewer } = await linearQuery(request, assignedIssues, { limit });
      const page = viewer?.assignedIssues;
      return items(page?.nodes, limit, issue, { more: page?.pageInfo?.hasNextPage });
    }),
    search_issues: action("Find Linear issues whose titles contain the text in query.", ["query"], [], async ({ query, limit }, request) => {
      const { issues } = await linearQuery(request, matchingIssues, { query, limit });
      return items(issues?.nodes, limit, issue, { more: issues?.pageInfo?.hasNextPage });
    }),
    get_issue: action("Read one issue and its description. Use the issue ID or an identifier such as ENG-42 as id.", ["id"], [], async ({ id }, request) => {
      const result = await linearQuery(request, oneIssue, { id });
      return detail(result.issue, row => ({ ...issue(row), description: text(row.description, 2000) }));
    }),
  },
};

const asanaApi = "https://app.asana.com/api/1.0";
const taskFields = "name,completed,due_at,due_on,assignee.name,permalink_url";

function asanaRead(request, path, params) {
  return request({ url: asanaApi + path + "?" + new URLSearchParams(params) });
}

function asanaPage(result, limit, project) {
  const next = result?.next_page;
  return items(result?.data, limit, project, { more: next === undefined ? undefined : next !== null });
}

function asanaTask(task) {
  return {
    id: key(task.gid), name: text(task.name), assignee: text(task.assignee?.name),
    completed: typeof task.completed === "boolean" ? task.completed : undefined,
    due: text(task.due_at) || text(task.due_on), url: link(task.permalink_url, "app.asana.com"),
  };
}

async function asanaTasks(request, limit, filter) {
  const tasks = await asanaRead(request, "/tasks", {
    ...filter, completed_since: new Date().toISOString(), opt_fields: taskFields, limit,
  });
  return asanaPage(tasks, limit, asanaTask);
}

export const asana = {
  ...APP_INFO.asana,
  setup: "Create a personal access token in the Asana developer console. For OAuth, use users:read, workspaces:read, projects:read and tasks:read.",
  help: "https://developers.asana.com/docs/personal-access-token",
  hosts: ["app.asana.com"], auth: "bearer",
  async check(request) {
    const user = (await asanaRead(request, "/users/me", { opt_fields: "name" }))?.data;
    return account(user?.gid, user?.name);
  },
  actions: {
    list_workspaces: action("List Asana workspaces and their IDs.", [], [], async ({ limit }, request) => {
      const page = await asanaRead(request, "/workspaces", { limit });
      return asanaPage(page, limit, row => ({ id: key(row.gid), name: text(row.name) }));
    }),
    list_projects: action("List active projects. Set parent to an Asana workspace ID.", ["parent"], [], async ({ parent, limit }, request) => {
      const page = await asanaRead(request, `/workspaces/${encodeURIComponent(parent)}/projects`, {
        archived: false, opt_fields: "name,permalink_url", limit,
      });
      return asanaPage(page, limit, row => ({ id: key(row.gid), name: text(row.name), url: link(row.permalink_url, "app.asana.com") }));
    }),
    my_tasks: action("List your open tasks. Set parent to an Asana workspace ID.", ["parent"], [], ({ parent, limit }, request) =>
      asanaTasks(request, limit, { workspace: parent, assignee: "me" })),
    list_tasks: action("List open tasks in one project. Set parent to an Asana project ID.", ["parent"], [], ({ parent, limit }, request) =>
      asanaTasks(request, limit, { project: parent })),
    get_task: action("Read a task and its notes by Asana task ID.", ["id"], [], async ({ id }, request) => {
      const result = await asanaRead(request, `/tasks/${encodeURIComponent(id)}`, { opt_fields: taskFields + ",notes" });
      return detail(result?.data, row => ({ ...asanaTask(row), notes: text(row.notes, 2000) }));
    }),
  },
};

const todoistApi = "https://api.todoist.com/api/v1";

function todoistTask(task) {
  const id = key(task.id);
  return {
    id, title: text(task.content), projectId: text(task.project_id),
    completed: typeof task.checked === "boolean" ? task.checked : undefined,
    // Todoist calls its highest priority 4 in the API and P1 in the app.
    priority: [1, 2, 3, 4].includes(task.priority) ? `P${5 - task.priority}` : undefined,
    due: text(task.due?.date), deadline: text(task.deadline?.date),
    url: "https://app.todoist.com/app/task/" + encodeURIComponent(id),
  };
}

export const todoist = {
  ...APP_INFO.todoist,
  setup: "Use your personal API token from Settings under Integrations, or an OAuth access token with data:read.",
  help: "https://www.todoist.com/help/todoist/integrations/find-your-api-token-Jpzx9IIlB",
  hosts: ["api.todoist.com"], auth: "bearer",
  async check(request) {
    const user = await request({ url: todoistApi + "/user" });
    return account(user?.id, user?.full_name);
  },
  actions: {
    list_projects: action("List Todoist projects and their IDs.", [], [], async ({ limit }, request) => {
      const result = await request({ url: todoistApi + "/projects?" + new URLSearchParams({ limit }) });
      return items(result?.results, limit, row => ({ id: key(row.id), name: text(row.name) }), { next: result?.next_cursor });
    }),
    list_tasks: action("List active Todoist tasks. Set parent to a project ID to narrow the list.", [], ["parent"], async ({ parent, limit }, request) => {
      const params = new URLSearchParams({ limit });
      if (parent) params.set("project_id", parent);
      const result = await request({ url: todoistApi + "/tasks?" + params });
      return items(result?.results, limit, todoistTask, { next: result?.next_cursor });
    }),
    due_tasks: action("List active Todoist tasks due today or overdue.", [], [], async ({ limit }, request) => {
      const params = new URLSearchParams({ query: "today | overdue", limit });
      const result = await request({ url: todoistApi + "/tasks/filter?" + params });
      return items(result?.results, limit, todoistTask, { next: result?.next_cursor });
    }),
    get_task: action("Read a Todoist task and its description by task ID.", ["id"], [], async ({ id }, request) => {
      const task = await request({ url: `${todoistApi}/tasks/${encodeURIComponent(id)}` });
      return detail(task, row => ({ ...todoistTask(row), description: text(row.description, 2000) }));
    }),
  },
};

const clickupApi = "https://api.clickup.com/api/v2";

async function clickupUser(request) {
  const result = await request({ url: clickupApi + "/user" });
  const user = result?.user;
  if (!Number.isSafeInteger(user?.id)) unexpected();
  return user;
}

function clickupTask(task) {
  // ClickUp represents dates as Unix milliseconds, often as strings.
  const due = typeof task.due_date === "string" || typeof task.due_date === "number" ? Number(task.due_date) : NaN;
  return {
    id: key(task.id), name: text(task.name), list: text(task.list?.name), status: text(task.status?.status),
    priority: text(task.priority?.priority), url: link(task.url, "app.clickup.com"),
    due: due > 0 && due <= 8.64e15 ? new Date(due).toISOString() : undefined,
  };
}

async function clickupTasks(request, parent, limit, assignee) {
  const params = new URLSearchParams({ page: 0, include_closed: false, order_by: "updated" });
  if (assignee !== undefined) params.set("assignees[]", assignee);
  const result = await request({ url: `${clickupApi}/team/${encodeURIComponent(parent)}/task?${params}` });
  // This endpoint has a fixed page size of 100.
  return items(result?.tasks, limit, clickupTask, { more: typeof result?.last_page === "boolean" ? !result.last_page : undefined });
}

export const clickup = {
  ...APP_INFO.clickup,
  setup: "Generate a personal API token in ClickUp Settings under Apps. It inherits your workspace permissions.",
  help: "https://developer.clickup.com/docs/authentication",
  hosts: ["api.clickup.com"], auth: "raw",
  async check(request) {
    const user = await clickupUser(request);
    return account(user.id, user.username);
  },
  actions: {
    list_workspaces: action("List ClickUp workspaces and their IDs.", [], [], async ({ limit }, request) => {
      const result = await request({ url: clickupApi + "/team" });
      return items(result?.teams, limit, team => ({ id: key(team.id), name: text(team.name) }), { more: false });
    }),
    list_tasks: action("List open tasks in a ClickUp workspace. Use its workspace ID as parent.", ["parent"], [], ({ parent, limit }, request) =>
      clickupTasks(request, parent, limit)),
    my_tasks: action("List your open ClickUp tasks. Use the workspace ID as parent.", ["parent"], [], async ({ parent, limit }, request) =>
      clickupTasks(request, parent, limit, (await clickupUser(request)).id)),
    get_task: action("Read a ClickUp task and its description by task ID.", ["id"], [], async ({ id }, request) => {
      const task = await request({ url: `${clickupApi}/task/${encodeURIComponent(id)}` });
      return detail(task, row => ({ ...clickupTask(row), description: text(row.text_content, 2000) || text(row.description, 2000) }));
    }),
  },
};
