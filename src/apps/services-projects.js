import { APP_INFO } from "./directory.js";
import { AppProblem } from "./request.js";
import { action, array, firstPage, get, item, label, link, list, numeric, one, segment, text } from "./services-common.js";

const FIGMA = "https://api.figma.com";
const fileUrl = key => `https://www.figma.com/file/${segment(key)}`;

function folders(resource, description) {
  return action(description, ["parent"], [], async ({ parent, limit }, request) => {
    const page = await get(request, `${FIGMA}/v2/${resource}/${segment(parent)}/folders`);
    return firstPage(page?.folders, limit, folder => item(folder.id, { name: folder.name }));
  });
}

export const figma = {
  ...APP_INFO.figma,
  setup: "Create a personal access token with current_user:read, folders:read and file_content:read. Add file_comments:read for comments.",
  help: "https://developers.figma.com/docs/rest-api/personal-access-tokens/",
  hosts: ["api.figma.com"], auth: "figma",
  async check(request) {
    return label((await get(request, `${FIGMA}/v1/me`))?.handle);
  },
  actions: {
    list_folders: folders("teams", "List top-level folders for team ID parent, found after /team/ in the Figma URL."),
    list_subfolders: folders("folders", "List direct subfolders for folder ID parent."),
    list_files: action("List files in folder ID parent. Each id is a file key.", ["parent"], [], async ({ parent, limit }, request) => {
      const page = await get(request, `${FIGMA}/v2/folders/${segment(parent)}/files`);
      return firstPage(page?.files, limit, file => item(file.key, {
        name: file.name, updated_at: file.last_modified, url: fileUrl(file.key),
      }));
    }),
    get_file: action("Read a file and its page names by file key id from a file list or Figma URL.",
      ["id"], [], async ({ id, limit }, request) => {
        const file = await get(request, `${FIGMA}/v1/files/${segment(id)}`, { depth: 1 });
        const pages = list(file?.document?.children, limit, page => item(page.id, { name: page.name }));
        const details = item(id, { name: file.name, updated_at: file.lastModified, editor: file.editorType, url: fileUrl(id) });
        const morePages = file.document.children.length > limit;
        return { items: [{ ...details, pages: pages.items }], more_pages: morePages, ...(morePages && { partial: true }) };
      }),
    list_comments: action("Read comments on the file with key parent.", ["parent"], [], async ({ parent, limit }, request) => {
      const page = await get(request, `${FIGMA}/v1/files/${segment(parent)}/comments`);
      return firstPage(page?.comments, limit, row => item(row.id, {
        author: row.user?.handle, message: row.message, created_at: row.created_at, resolved_at: row.resolved_at,
        reply_to: row.parent_id,
      }));
    }),
  },
};

const MIRO = "https://api.miro.com/v2/boards";
const miroKey = id => segment(id, /^[a-zA-Z0-9_-]+={0,2}$/);

function miroBoard(board) {
  return item(board.id, {
    name: board.name, description: board.description, team: board.team?.name,
    updated_at: board.modifiedAt, url: link(board.viewLink, "miro.com"),
  });
}

// Miro sends rich text in sticky notes, cards, shapes and text items.
// Keep the words, dropping markup including link and image attributes.
function miroText(value) {
  if (typeof value !== "string") return undefined;
  return value.slice(0, 4096).replace(/<[^<>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ");
}

function miroItem(row) {
  return item(row.id, {
    type: row.type, title: miroText(row.data?.title), description: miroText(row.data?.content ?? row.data?.description),
    updated_at: row.modifiedAt,
  });
}

export const miro = {
  ...APP_INFO.miro,
  setup: "Install a Miro app with boards:read and use its OAuth access token.",
  help: "https://developers.miro.com/docs/rest-api-build-your-first-hello-world-app",
  hosts: ["api.miro.com"], auth: "bearer",
  async check(request) {
    const page = await get(request, MIRO, { limit: 1 });
    const [board] = list(page?.data, 1, miroBoard).items;
    return text(board?.team, 96) || "Miro boards";
  },
  actions: {
    list_boards: action("List boards. Optional query searches names and descriptions.", [], ["query"], async ({ query, limit }, request) => {
      const page = await get(request, MIRO, { query, limit });
      return firstPage(page?.data, limit, miroBoard, { next: page?.links?.next, total: page?.total });
    }),
    get_board: action("Read board details by board id.", ["id"], [], async ({ id }, request) =>
      one(await get(request, `${MIRO}/${miroKey(id)}`), miroBoard)),
    list_items: action("Read items on board ID parent.", ["parent"], [], async ({ parent, limit }, request) => {
      const page = await get(request, `${MIRO}/${miroKey(parent)}/items`, { limit: Math.max(10, limit) });
      return firstPage(page?.data, limit, miroItem, { next: page?.links?.next, total: page?.total });
    }),
    get_item: action("Read an item by board ID parent and item id.", ["parent", "id"], [], async ({ parent, id }, request) =>
      one(await get(request, `${MIRO}/${miroKey(parent)}/items/${miroKey(id)}`), miroItem)),
  },
};

// Only these fixed queries are sent. A 200 can include both partial data and
// errors, whose messages can contain private values from the request.
async function mondayQuery(request, query, variables = {}) {
  const result = await request({
    method: "POST", url: "https://api.monday.com/v2", headers: { "API-Version": "2026-10" }, body: { query, variables },
  });
  if (!result?.data || (result.errors && (!Array.isArray(result.errors) || result.errors.length))) {
    throw new AppProblem("monday.com could not complete the query.");
  }
  return result.data;
}

function mondayItem(row) {
  return item(row.id, {
    name: row.name, group: row.group?.title, state: row.state, updated_at: row.updated_at, url: link(row.url, "monday.com"),
  });
}

export const monday = {
  ...APP_INFO.monday,
  setup: "Use a personal V2 API token from the Developer Center. It inherits your account permissions.",
  help: "https://developer.monday.com/api-reference/docs/authentication",
  hosts: ["api.monday.com"], auth: "raw",
  async check(request) {
    return label((await mondayQuery(request, "query { me { name } }")).me?.name);
  },
  actions: {
    list_boards: action("List accessible boards and their IDs.", [], [], async ({ limit }, request) => {
      const data = await mondayQuery(request,
        "query ($limit: Int!) { boards(limit: $limit) { id name board_kind updated_at url } }", { limit });
      return firstPage(data.boards, limit, row => item(row.id, {
        name: row.name, kind: row.board_kind, updated_at: row.updated_at, url: link(row.url, "monday.com"),
      }));
    }),
    list_items: action("List items and groups on board ID parent.", ["parent"], [], async ({ parent, limit }, request) => {
      const data = await mondayQuery(request, `query ($board: ID!, $limit: Int!) {
        boards(ids: [$board]) { items_page(limit: $limit) { cursor items { id name group { title } state updated_at url } } }
      }`, { board: numeric(parent), limit });
      const board = array(data.boards)[0];
      if (!board) throw new AppProblem("monday.com could not find that board.");
      return firstPage(board.items_page?.items, limit, mondayItem, { next: board.items_page?.cursor });
    }),
    get_item: action("Read an item and its column values by item id.", ["id"], [], async ({ id, limit }, request) => {
      const data = await mondayQuery(request, `query ($id: ID!) {
        items(ids: [$id]) { id name group { title } state updated_at url column_values { column { title } text } }
      }`, { id: numeric(id) });
      return list(data.items, 1, row => {
        const values = array(row.column_values).filter(value => value?.text);
        const columns = values.slice(0, limit).map(value => ({ name: text(value.column?.title), text: text(value.text) }));
        const moreColumns = values.length > limit;
        return { ...mondayItem(row), columns, more_columns: moreColumns, ...(moreColumns && { partial: true }) };
      });
    }),
  },
};
