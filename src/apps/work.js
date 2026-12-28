import { APP_INFO } from "./directory.js";
import { AppProblem } from "./request.js";
import { account, action, items, key, link, text, unexpected } from "./work-common.js";
import { airtable, dropbox } from "./work-files.js";
import { asana, clickup, linear, todoist } from "./work-projects.js";

// Slack reports application errors in successful HTTP responses.
async function slackRead(request, method, params) {
  const url = `https://slack.com/api/${method}`;
  const result = await request(params ? { url: url + "?" + new URLSearchParams(params) } : { url, method: "POST", body: {} });
  if (result?.ok !== true) {
    if (result?.error === "not_in_channel") throw new AppProblem("Invite the Slack app to this channel first.");
    if (result?.error === "missing_scope") throw new AppProblem("Check the Slack app's channel permissions and reinstall it.");
    throw new AppProblem("Slack could not complete this request. Check the bot token and channel access.");
  }
  return result;
}

const slack = {
  ...APP_INFO.slack,
  setup: "Install a Slack app with channels:read and channels:history and use its Bot User OAuth Token. Invite the bot to the public channels you want to read.",
  help: "https://docs.slack.dev/app-management/quickstart-app-settings/",
  hosts: ["slack.com"], auth: "bearer",
  async check(request) {
    const auth = await slackRead(request, "auth.test");
    return account(auth.team_id, auth.team);
  },
  actions: {
    list_channels: action("List public Slack channels the bot has joined.", [], [], async ({ limit }, request) => {
      // A workspace can have thousands of public channels, only a handful
      // of which the bot can read. Ask Slack for the bot's memberships.
      const result = await slackRead(request, "users.conversations", { types: "public_channel", exclude_archived: true, limit });
      return items(result.channels, limit, channel => ({
        id: key(channel.id), name: text(channel.name),
        url: "https://slack.com/app_redirect?" + new URLSearchParams({ channel: channel.id }),
      }), { next: result.response_metadata?.next_cursor });
    }),
    list_messages: action("Read recent messages in a joined public channel. Use its channel ID as parent.", ["parent"], [], async ({ parent, limit }, request) => {
      if (!/^C[A-Z0-9]+$/.test(parent)) throw new AppProblem("Use a public Slack channel ID.");
      const result = await slackRead(request, "conversations.history", { channel: parent, limit });
      return items(result.messages, limit, message => ({
        id: key(message.ts), authorId: text(message.user) || text(message.bot_id), text: text(message.text, 1000),
        sentAt: /^\d{1,10}\.\d+$/.test(message.ts) ? new Date(Number(message.ts) * 1000).toISOString() : undefined,
        replies: Number.isSafeInteger(message.reply_count) ? message.reply_count : undefined,
      }), { more: result.has_more, next: result.response_metadata?.next_cursor });
    }),
  },
};

// In this API version search and data-source queries return just the title
// property by default. The user can rename it, so find it by type.
const notionHeaders = Object.freeze({ "Notion-Version": "2026-12-01" });
const notionApi = "https://api.notion.com/v1";

function richText(parts, length) {
  if (!Array.isArray(parts)) return undefined;
  let result = "";
  for (const part of parts) {
    if (typeof part?.plain_text === "string") result += part.plain_text;
    if (result.length > length) break;
  }
  return text(result, length);
}

function notionPage(row) {
  if (row.object !== "page" && row.object !== "data_source") unexpected();
  const title = row.object === "data_source" ? row.title :
    Object.values(row.properties ?? {}).find(property => property?.type === "title")?.title;
  return {
    id: key(row.id), type: row.object, title: richText(title, 240), edited: text(row.last_edited_time),
    url: link(row.url, "www.notion.so", "notion.so", "www.notion.com", "notion.com"),
  };
}

function notionBlock(block) {
  const type = key(block.type);
  const value = block[type];
  return {
    id: key(block.id), type, hasChildren: block.has_children === true,
    text: richText(value?.rich_text, 1000) || text(value?.title) || richText(value?.caption, 240),
    checked: type === "to_do" && typeof value?.checked === "boolean" ? value.checked : undefined,
  };
}

const notion = {
  ...APP_INFO.notion,
  setup: "Create an internal connection with Read content and use its API token. Give the connection access to the pages and databases you want to read.",
  help: "https://developers.notion.com/guides/connections-and-tokens/internal-connections",
  hosts: ["api.notion.com"], auth: "bearer",
  async check(request) {
    const bot = await request({ url: notionApi + "/users/me", headers: notionHeaders });
    return account(bot?.id, bot?.name);
  },
  actions: {
    search: action("Find shared pages and data sources by title. Omit query to list recent changes.", [], ["query"], async ({ query, limit }, request) => {
      const body = { page_size: limit, sort: { timestamp: "last_edited_time", direction: "descending" } };
      if (query) body.query = query;
      const result = await request({ url: notionApi + "/search", method: "POST", headers: notionHeaders, body });
      return items(result?.results, limit, notionPage, { more: result?.has_more, next: result?.next_cursor });
    }),
    list_pages: action("List pages in a Notion data source. Use the data source ID from search as parent.", ["parent"], [], async ({ parent, limit }, request) => {
      const url = `${notionApi}/data_sources/${encodeURIComponent(parent)}/query`;
      const result = await request({ url, method: "POST", headers: notionHeaders, body: { page_size: limit } });
      return items(result?.results, limit, notionPage, { more: result?.has_more, next: result?.next_cursor });
    }),
    list_blocks: action("Read one level of page content. Set parent to a page ID or a block ID with children.", ["parent"], [], async ({ parent, limit }, request) => {
      const url = `${notionApi}/blocks/${encodeURIComponent(parent)}/children?` + new URLSearchParams({ page_size: limit });
      const result = await request({ url, headers: notionHeaders });
      return items(result?.results, limit, notionBlock, { more: result?.has_more, next: result?.next_cursor });
    }),
  },
};

const calendlyApi = "https://api.calendly.com";

// Calendly uses absolute URIs as IDs. Only extract an ID from the expected
// resource type. Never follow a link from a response or a pagination cursor.
function calendlyId(uri, type) {
  const prefix = `${calendlyApi}/${type}/`;
  if (typeof uri !== "string" || !uri.startsWith(prefix)) unexpected();
  return key(uri.slice(prefix.length));
}

async function calendlyUser(request) {
  const result = await request({ url: calendlyApi + "/users/me" });
  return { id: calendlyId(result?.resource?.uri, "users"), name: result.resource.name };
}

async function calendlyList(request, type, params) {
  const { id } = await calendlyUser(request);
  const query = new URLSearchParams({ user: `${calendlyApi}/users/${id}`, ...params });
  return request({ url: `${calendlyApi}/${type}?${query}` });
}

const calendly = {
  ...APP_INFO.calendly,
  setup: "Create a Calendly personal access token with users:read, scheduled_events:read and event_types:read.",
  help: "https://developer.calendly.com/docs/authentication/how-to-authenticate-with-personal-access-tokens",
  hosts: ["api.calendly.com"], auth: "bearer",
  async check(request) {
    const user = await calendlyUser(request);
    return account(user.id, user.name);
  },
  actions: {
    upcoming_events: action("List your next scheduled meetings in start time order, excluding cancellations.", [], [], async ({ limit }, request) => {
      const events = await calendlyList(request, "scheduled_events", {
        count: limit, min_start_time: new Date().toISOString(), sort: "start_time:asc", status: "active",
      });
      return items(events?.collection, limit, event => ({
        id: calendlyId(event.uri, "scheduled_events"), name: text(event.name),
        start: text(event.start_time), end: text(event.end_time),
      }), { next: events?.pagination?.next_page });
    }),
    list_event_types: action("List your active event types, durations and public scheduling links.", [], [], async ({ limit }, request) => {
      const types = await calendlyList(request, "event_types", { count: limit, active: true });
      return items(types?.collection, limit, type => ({
        id: calendlyId(type.uri, "event_types"), name: text(type.name),
        minutes: Number.isSafeInteger(type.duration) ? type.duration : undefined,
        url: type.secret === false ? link(type.scheduling_url, "calendly.com", "www.calendly.com") : undefined,
      }), { next: types?.pagination?.next_page });
    }),
  },
};

export const WORK_APPS = [slack, notion, linear, asana, todoist, clickup, airtable, dropbox, calendly];
