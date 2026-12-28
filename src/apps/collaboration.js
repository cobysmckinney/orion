import { isRecord } from "../is-record.js";
import { COLLABORATION_DIRECTORY } from "./collaboration-directory.js";
import { AppProblem } from "./request.js";
import { action, array, firstPage, get, item, label, link, list, one, segment, text } from "./services-common.js";

const info = Object.fromEntries(COLLABORATION_DIRECTORY.map(app => [app.id, app]));
const identifier = value => segment(value, /^[a-zA-Z0-9_-]+$/);

async function read(request, url, parameters) {
  const result = await get(request, url, parameters);
  if (!isRecord(result) || result.error || result.errors || result.code || result.statusCode >= 400) {
    throw new AppProblem("The app returned an unexpected response.");
  }
  return result;
}

const CODA = "https://docs.superhuman.com/apis/v1";
const doc = id => `${CODA}/docs/${identifier(id)}`;
const docLink = url => link(url, "coda.io") || link(url, "docs.superhuman.com");

function docPage(page, limit, project) {
  return firstPage(page.items, limit, project, { next: page.nextPageToken ?? page.nextPageLink });
}

const coda = {
  ...info.coda,
  setup: "In API connections, generate a read-only token. Choose Selected content and grant access to the docs you need.",
  help: "https://help.superhuman.com/hc/en-us/articles/46210310809613-Generate-API-tokens-for-Docs",
  hosts: ["docs.superhuman.com"], auth: "bearer",
  async check(request) {
    return label((await read(request, `${CODA}/whoami`)).name);
  },
  actions: {
    list_docs: action("List docs you have opened. Optional query filters the list.", [], ["query"], async ({ query, limit }, request) => {
      const page = await read(request, `${CODA}/docs`, { query, limit });
      return docPage(page, limit, row => item(row.id, {
        name: row.name, updated_at: row.updatedAt, page_count: row.docSize?.pageCount, url: docLink(row.browserLink),
      }));
    }),
    list_pages: action("List pages in doc ID parent.", ["parent"], [], async ({ parent, limit }, request) => {
      const page = await read(request, `${doc(parent)}/pages`, { limit });
      return docPage(page, limit, row => item(row.id, {
        name: row.name, type: row.contentType, parent_page_id: row.parent?.id, updated_at: row.updatedAt, url: docLink(row.browserLink),
      }));
    }),
    list_page_content: action("Read the first content blocks of page id in doc ID parent as plain text.",
      ["parent", "id"], [], async ({ parent, id, limit }, request) => {
        const page = await read(request, `${doc(parent)}/pages/${identifier(id)}/content`, { contentFormat: "plainText", limit });
        return docPage(page, limit, row => {
          const content = row.itemContent;
          const plain = content?.format === "plainText" && typeof content.content === "string";
          return item(row.id, { type: row.type, text: plain ? content.content : undefined, text_unavailable: plain ? undefined : true });
        });
      }),
    list_tables: action("List tables and views in doc ID parent.", ["parent"], [], async ({ parent, limit }, request) => {
      const page = await read(request, `${doc(parent)}/tables`, { limit });
      return docPage(page, limit, row => item(row.id, { name: row.name, type: row.tableType, page_id: row.parent?.id }));
    }),
    list_columns: action("List columns of table id in doc ID parent.", ["parent", "id"], [], async ({ parent, id, limit }, request) => {
      const page = await read(request, `${doc(parent)}/tables/${identifier(id)}/columns`, { limit });
      return docPage(page, limit, row => item(row.id, { name: row.name, type: row.format?.type, calculated: row.calculated }));
    }),
  },
};

const TYPEFORM = "https://api.typeform.com";

function workspace(row) {
  return item(row.id, { name: row.name, form_count: row.forms?.count, shared: row.shared });
}

function form(row) {
  return item(row.id, { title: row.title, public: row.settings?.is_public, updated_at: row.last_updated_at });
}

const typeform = {
  ...info.typeform,
  setup: "Create a personal token for api.typeform.com with workspaces:read and forms:read.",
  help: "https://www.typeform.com/developers/get-started/personal-access-token/",
  hosts: ["api.typeform.com"], auth: "bearer",
  async check(request) {
    // Check a scope used by the reads without also requiring accounts:read.
    const page = await read(request, `${TYPEFORM}/workspaces`, { page_size: 1 });
    const [first] = list(page.items, 1, workspace).items;
    return first ? label(first.name) : "Typeform workspaces";
  },
  actions: {
    list_workspaces: action("List workspaces and form counts. Optional query searches names.",
      [], ["query"], async ({ limit, query }, request) => {
        const page = await read(request, `${TYPEFORM}/workspaces`, { page_size: limit, search: query });
        return firstPage(page.items, limit, workspace, { total: page.total_items });
      }),
    list_forms: action("List forms. Optional parent is a workspace ID and query searches titles.",
      [], ["parent", "query"], async ({ parent, query, limit }, request) => {
        const page = await read(request, `${TYPEFORM}/forms`, {
          page_size: limit, workspace_id: parent === undefined ? undefined : identifier(parent), search: query,
        });
        return firstPage(page.items, limit, form, { total: page.total_items });
      }),
    get_form: action("Read a form and its first top-level fields by form id. Excludes responses.",
      ["id"], [], async ({ id, limit }, request) => {
        const row = await read(request, `${TYPEFORM}/forms/${identifier(id)}`);
        if (row.id !== id) throw new AppProblem("Typeform did not return the requested form.");
        const fields = list(row.fields, limit, field => item(field.id, {
          type: field.type, title: field.title, required: field.validations?.required,
        }));
        return { items: [{ ...form(row), fields: fields.items }], more_fields: row.fields.length > fields.items.length };
      }),
  },
};

const WORKFLOWY = "https://workflowy.com/api/v1";
const nodeId = /^(?:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3})?[a-f0-9]{12}$/i;

// Workflowy uses inline formatting in names and notes. A quoted attribute
// can contain ">" or run past the end of a preview. Keep neither it nor links.
function outlineText(value) {
  if (typeof value !== "string") return undefined;
  return value.slice(0, 4096).replace(/<\/?[a-z](?:[^<>"']|"[^"]*(?:"|$)|'[^']*(?:'|$))*(?:>|$)/gi, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ");
}

function target(row) {
  // A built-in destination can be listed before its node has been created.
  const uncreated = row.type === "system" && row.name === null;
  return item(row.key, { type: row.type, name: outlineText(row.name), exists: uncreated ? false : undefined });
}

function outlineNode(row, detail = false) {
  return item(row.id, {
    name: outlineText(row.name), type: row.data?.layoutMode, completed: row.completed,
    modified_at_seconds: row.modifiedAt, note: detail ? outlineText(row.note) : undefined,
  });
}

const workflowy = {
  ...info.workflowy,
  setup: "Create a separate Workflowy API key for Gizmo. The key can also change your outline. Gizmo only reads it.",
  help: "https://workflowy.com/api-reference/",
  hosts: ["workflowy.com"], auth: "bearer",
  async check(request) {
    const page = await read(request, `${WORKFLOWY}/targets`);
    list(page.targets, 1, target);
    return "Workflowy outline";
  },
  actions: {
    list_targets: action("List shortcuts and system locations. Use their IDs as parent in list_nodes.",
      [], [], async ({ limit }, request) => firstPage((await read(request, `${WORKFLOWY}/targets`)).targets, limit, target, { more: false })),
    list_nodes: action("List direct children in outline order. Optional parent is a node ID, shortcut or location such as inbox or today.",
      [], ["parent"], async ({ parent, limit }, request) => {
        const page = await read(request, `${WORKFLOWY}/nodes`, { parent_id: parent === undefined ? undefined : segment(parent) });
        // Workflowy returns one unordered level. Sort before applying the limit.
        const rows = array(page.nodes).toSorted((a, b) => a?.priority - b?.priority);
        return firstPage(rows, limit, outlineNode, { more: false });
      }),
    get_node: action("Read a bullet and its note by full node id or the 12-character ID from its URL.",
      ["id"], [], async ({ id }, request) => {
        const { node } = await read(request, `${WORKFLOWY}/nodes/${segment(id, nodeId)}`);
        if (typeof node?.id !== "string" || !nodeId.test(node.id) || !node.id.toLowerCase().endsWith(id.toLowerCase())) {
          throw new AppProblem("Workflowy did not return the requested node.");
        }
        return one(node, row => outlineNode(row, true));
      }),
  },
};

const READER = "https://readwise.io/api/v3";

function readerDocument(row, detail = false) {
  return item(row.id, {
    title: row.title, author: row.author, location: row.location, category: row.category, saved_at: row.saved_at,
    reading_progress: row.reading_progress, url: link(row.url, "readwise.io") || link(row.url, "read.readwise.io"),
    summary: detail ? row.summary : undefined, notes: detail ? row.notes : undefined,
  });
}

function readingList(description, location) {
  return action(description + " Optional query is an exact tag key from list_tags.", [], ["query"], async ({ query, limit }, request) => {
    const page = await read(request, `${READER}/list/`, { location, tag: query, limit });
    return firstPage(page.results, limit, readerDocument, { next: page.nextPageCursor });
  });
}

const readwise = {
  ...info.readwise,
  setup: "Use your Readwise access token. It can also change your library. Gizmo only reads it.",
  help: "https://readwise.io/reader_api",
  hosts: ["readwise.io"], auth: "token",
  async check(request) {
    // The auth endpoint has no JSON response. Verify the Reader permission
    // with one bounded list request, without using a title as an account name.
    const page = await read(request, `${READER}/list/`, { limit: 1 });
    list(page.results, 1, row => item(row.id, {}));
    return "Readwise Reader";
  },
  actions: {
    list_tags: action("List Reader tags and their keys.", [], [], async ({ limit }, request) => {
      const page = await read(request, `${READER}/tags/`);
      // Tag keys are free text used in query, not document IDs.
      return firstPage(page.results, limit, row => {
        const key = text(row.key, 500);
        if (!key || key !== row.key) throw new AppProblem("Reader returned an unusable tag key.");
        return { key, name: text(row.name) };
      }, { next: page.nextPageCursor });
    }),
    list_documents: readingList("List Reader documents and reading progress."),
    list_later: readingList("List documents saved for later.", "later"),
    list_shortlist: readingList("List documents on the shortlist.", "shortlist"),
    get_document: action("Read metadata, summary and notes for a document by id.", ["id"], [], async ({ id }, request) => {
      const page = await read(request, `${READER}/list/`, { id: identifier(id), limit: 1 });
      const rows = array(page.results);
      if (!rows.length) throw new AppProblem("Reader could not find that document.", "missing");
      if (rows.length !== 1 || rows[0]?.id !== id) throw new AppProblem("Reader did not return the requested document.");
      return one(rows[0], row => readerDocument(row, true));
    }),
  },
};

export const COLLABORATION_APPS = [coda, typeform, workflowy, readwise];
