import { DESIGN_DIRECTORY } from "./design-directory.js";
import { AppProblem } from "./request.js";
import { action, array, firstPage, get, item, label, list, one, segment, text as cleanText } from "./services-common.js";

const info = Object.fromEntries(DESIGN_DIRECTORY.map(app => [app.id, app]));
const number = value => Number.isFinite(value) ? value : undefined;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const flag = value => typeof value === "boolean" ? value : undefined;

// An editor can paste a signed asset URL into a title or summary, too.
function text(value, max) {
  const clean = cleanText(value, max);
  if (clean && !/\/\/\S|\b(?:data:[^\s,]*,|(?:blob|javascript|file):\S)/i.test(clean)) return clean;
}

function expect(condition) {
  if (!condition) throw new AppProblem("The app returned an unexpected response.");
}

// Reject error envelopes even when accompanied by plausible partial data.
async function read(request, url, parameters, headers) {
  const data = await get(request, url, parameters, headers);
  expect(data && typeof data === "object" && !Object.hasOwn(data, "error") && !Object.hasOwn(data, "errors"));
  return data;
}

function detail(row, id, project) {
  const result = one(row, project);
  expect(result.items[0].id === id);
  return result;
}

// Require a locale map, not just a matching key on a link or rich text
// object. Keep all translated fields in one result in the same language.
function localeKeys(field) {
  if (!field || typeof field !== "object" || Array.isArray(field)) return [];
  const keys = Object.keys(field);
  return keys.every(key => /^(?!(?:url|uri|src)$)[a-z]{2,3}(?:[-_][a-z0-9]{1,8})*$/i.test(key)) ? keys : [];
}

function firstLocale(...fields) {
  for (const field of fields) {
    const locale = localeKeys(field).find(key => field[key] != null);
    if (locale) return locale;
  }
}

function localized(field, locale, max) {
  if (locale && localeKeys(field).includes(locale)) return text(field[locale], max);
}

const CONTENTFUL = "https://api.contentful.com";
const spaceKey = value => segment(value, /^[a-zA-Z0-9]{1,64}$/);
const contentKey = value => segment(value, /^[a-zA-Z0-9_.-]{1,64}$/);

function contentfulSpace(row) {
  expect(row.sys?.type === "Space");
  return item(spaceKey(row.sys.id), { name: text(row.name), updated_at: text(row.sys.updatedAt) });
}

function contentfulState(sys) {
  if (Number.isSafeInteger(sys.archivedVersion) && sys.archivedVersion > 0) return "archived";
  if (!Number.isSafeInteger(sys.version)) return;
  if (sys.publishedVersion == null || sys.publishedVersion === 0) return "draft";
  if (!Number.isSafeInteger(sys.publishedVersion)) return;
  if (sys.version === sys.publishedVersion + 1) return "published";
  if (sys.version > sys.publishedVersion + 1) return "changed";
}

function contentfulItem(row, type, full) {
  const { sys } = row;
  expect(sys?.type === type);
  const fields = row.fields ?? {};
  const locale = firstLocale(fields.title, fields.name, fields.headline, fields.file, fields.slug, fields.description, fields.summary);
  const file = type === "Asset" && locale ? fields.file?.[locale] : undefined;
  return item(contentKey(sys.id), {
    content_type: text(sys.contentType?.sys?.id), locale,
    title: localized(fields.title, locale) ?? localized(fields.name, locale) ?? localized(fields.headline, locale),
    status: contentfulState(sys), updated_at: text(sys.updatedAt), published_at: text(sys.publishedAt),
    slug: full ? localized(fields.slug, locale) : undefined,
    description: full ? localized(fields.description, locale, 1200) ?? localized(fields.summary, locale, 1200) : undefined,
    filename: text(file?.fileName), media_type: text(file?.contentType), size_bytes: count(file?.details?.size),
    width: count(file?.details?.image?.width), height: count(file?.details?.image?.height),
  });
}

function contentfulReads(resource, type, select) {
  const path = parent => `${CONTENTFUL}/spaces/${spaceKey(parent)}/environments/master/${resource}`;
  return {
    [`list_${resource}`]: action(`List ${resource} in space ID parent (master environment). Optional query searches text.`,
      ["parent"], ["query"], async ({ parent, query, limit }, request) => {
        const page = await read(request, path(parent), { limit, query, select });
        return firstPage(page.items, limit, row => contentfulItem(row, type, false), { total: page.total, next: page.pages?.next });
      }),
    [`get_${type.toLowerCase()}`]: action(`Read ${type.toLowerCase()} details by space ID parent and item id (master environment).`,
      ["parent", "id"], [], async ({ parent, id }, request) => {
        const record = await read(request, `${path(parent)}/${contentKey(id)}`);
        return detail(record, id, row => contentfulItem(row, type, true));
      }),
  };
}

const contentful = {
  ...info.contentful,
  setup: "Use a Content Management API personal token with content_management_read only. Gizmo uses the US endpoint and the master environment.",
  help: "https://www.contentful.com/developers/docs/references/content-management-api/access-tokens/",
  hosts: ["api.contentful.com"], auth: "bearer",
  async check(request) {
    const user = await read(request, `${CONTENTFUL}/users/me`);
    expect(user.sys?.type === "User");
    const id = contentKey(user.sys.id);
    return label([text(user.firstName), text(user.lastName)].filter(Boolean).join(" ") || id);
  },
  actions: {
    list_spaces: action("List accessible spaces. Optional query matches space ID or name.", [], ["query"], async ({ query, limit }, request) => {
      const page = await read(request, `${CONTENTFUL}/spaces`, { limit, query });
      return firstPage(page.items, limit, contentfulSpace, { total: page.total, next: page.pages?.next });
    }),
    ...contentfulReads("entries", "Entry", "sys,fields._displayField"),
    ...contentfulReads("assets", "Asset", "sys,fields.title,fields.file"),
  },
};

const STORYBLOK = "https://mapi.storyblok.com/v1/spaces";

function storyKey(value) {
  const key = segment(value, /^[1-9]\d{0,15}$/);
  if (!Number.isSafeInteger(Number(key))) throw new AppProblem("Invalid ID for this app.", "invalid");
  return key;
}

function storyId(value) {
  expect(Number.isSafeInteger(value) && value > 0);
  return String(value);
}

function storySpace(row) {
  return item(storyId(row.id), { name: text(row.name), region: text(row.region), updated_at: text(row.updated_at) });
}

function story(row, full = false) {
  const content = full ? row.content : undefined;
  return item(storyId(row.id), {
    name: text(row.name), full_slug: text(row.full_slug), published: flag(row.published),
    unpublished_changes: flag(row.unpublished_changes), published_at: text(row.published_at), updated_at: text(row.updated_at),
    component: text(content?.component), title: text(content?.title),
    description: text(content?.description, 1200) ?? text(content?.summary, 1200),
  });
}

const storyblok = {
  ...info.storyblok,
  setup: "Create a Management API personal token for selected EU spaces. Grant read access to Spaces and Stories. Add Components read access for component lists.",
  help: "https://www.storyblok.com/docs/concepts/access-tokens",
  hosts: ["mapi.storyblok.com"], auth: "raw",
  async check(request) {
    const spaces = array((await read(request, STORYBLOK)).spaces);
    const [first] = list(spaces, 1, storySpace).items;
    return spaces.length === 1 ? label(first.name) : "Storyblok spaces";
  },
  actions: {
    list_spaces: action("List spaces available to this token on the EU endpoint.", [], [], async ({ limit }, request) =>
      firstPage((await read(request, STORYBLOK)).spaces, limit, storySpace)),
    list_stories: action("List stories in space ID parent. Optional query searches names and slugs.",
      ["parent"], ["query"], async ({ parent, query, limit }, request) => {
        const page = await read(request, `${STORYBLOK}/${storyKey(parent)}/stories`, { story_only: true, per_page: limit, search: query });
        return firstPage(page.stories, limit, story);
      }),
    get_story: action("Read story details by space ID parent and story id.", ["parent", "id"], [], async ({ parent, id }, request) => {
      const page = await read(request, `${STORYBLOK}/${storyKey(parent)}/stories/${storyKey(id)}`);
      return detail(page.story, id, row => story(row, true));
    }),
    list_components: action("List components in space ID parent. Optional query searches names and display names.",
      ["parent"], ["query"], async ({ parent, query, limit }, request) => {
        const page = await read(request, `${STORYBLOK}/${storyKey(parent)}/components`, { search: query });
        return firstPage(page.components, limit, row => item(storyId(row.id), {
          name: text(row.name), display_name: text(row.display_name), is_root: flag(row.is_root),
          is_nestable: flag(row.is_nestable), updated_at: text(row.updated_at),
        }));
      }),
  },
};

const ZEPLIN = "https://api.zeplin.dev/v1";
const zeplinKey = value => segment(value, /^[a-f0-9]{24}$/i).toLowerCase();

function zeplinScreen(row, full = false) {
  return item(zeplinKey(row.id), {
    name: text(row.name), width: count(row.image?.width), height: count(row.image?.height), updated_unix: count(row.updated),
    description: full ? text(row.description, 1200) : undefined, versions: full ? count(row.number_of_versions) : undefined,
  });
}

function cssColor({ r, g, b, a }) {
  expect([r, g, b].every(channel => Number.isInteger(channel) && channel >= 0 && channel <= 255));
  expect(Number.isFinite(a) && a >= 0 && a <= 1);
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

function projectList(resource, description, project) {
  return action(description, ["parent"], [], async ({ parent, limit }, request) => {
    const rows = await read(request, `${ZEPLIN}/projects/${zeplinKey(parent)}/${resource}`, { limit });
    return firstPage(rows, limit, project);
  });
}

const zeplin = {
  ...info.zeplin,
  setup: "Create a personal access token in your Zeplin profile under Developer. Leave admin rights off. The token uses your project permissions.",
  help: "https://docs.zeplin.dev/docs/getting-started-with-zeplin-api",
  hosts: ["api.zeplin.dev"], auth: "bearer",
  async check(request) {
    const user = await read(request, `${ZEPLIN}/users/me`);
    zeplinKey(user.id);
    return label(text(user.username));
  },
  actions: {
    list_projects: action("List your projects with platform, status and design counts.", [], [], async ({ limit }, request) =>
      firstPage(await read(request, `${ZEPLIN}/projects`, { limit }), limit, row => item(zeplinKey(row.id), {
        name: text(row.name), platform: text(row.platform), status: text(row.status), screens: count(row.number_of_screens),
        colors: count(row.number_of_colors), text_styles: count(row.number_of_text_styles),
      }))),
    list_screens: projectList("screens", "List screens and dimensions in project ID parent.", zeplinScreen),
    get_screen: action("Read a screen’s description and dimensions by project ID parent and screen id.",
      ["parent", "id"], [], async ({ parent, id }, request) => {
        const row = await read(request, `${ZEPLIN}/projects/${zeplinKey(parent)}/screens/${zeplinKey(id)}`);
        return detail(row, id.toLowerCase(), value => zeplinScreen(value, true));
      }),
    list_colors: projectList("colors", "List local colors as CSS values for project ID parent.",
      row => item(zeplinKey(row.id), { name: text(row.name), color: cssColor(row) })),
    list_text_styles: projectList("text_styles", "List local typography and colors for project ID parent.",
      row => item(zeplinKey(row.id), {
        name: text(row.name), font_family: text(row.font_family), font_style: text(row.font_style),
        font_size: number(row.font_size), font_weight: number(row.font_weight), line_height: number(row.line_height),
        letter_spacing: number(row.letter_spacing), color: row.color ? cssColor(row.color) : undefined,
      })),
  },
};

// DatoCMS IDs are unpadded URL-safe UUIDs or legacy decimal strings.
const datoKey = value => segment(value, /^(?:[a-zA-Z0-9_-]{22}|[1-9]\d{0,19})$/);

function datoRead(request, path, parameters) {
  return read(request, `https://site-api.datocms.com/${path}`, parameters, { "X-Api-Version": "3" });
}

function attributes(row, type) {
  expect(row?.type === type && row.attributes && typeof row.attributes === "object" && !Array.isArray(row.attributes));
  return row.attributes;
}

function datoRecord(row, full) {
  const fields = attributes(row, "item");
  const locale = firstLocale(fields.title, fields.name, fields.slug, full && fields.description, full && fields.summary);
  const local = (value, max) => text(value, max) ?? localized(value, locale, max);
  const model = row.relationships?.item_type?.data?.id;
  return item(datoKey(row.id), {
    model_id: model == null ? undefined : datoKey(model), locale, title: local(fields.title) ?? local(fields.name),
    slug: local(fields.slug), status: text(row.meta?.status), updated_at: text(row.meta?.updated_at),
    published_at: text(row.meta?.published_at), scheduled_at: text(row.meta?.publication_scheduled_at),
    description: full ? local(fields.description, 1200) ?? local(fields.summary, 1200) : undefined,
  });
}

function datoUpload(row, full) {
  const fields = attributes(row, "upload");
  const metadata = full ? fields.default_field_metadata : undefined;
  const locale = firstLocale(metadata?.title, metadata?.alt);
  return item(datoKey(row.id), {
    filename: text(fields.filename), format: text(fields.format), width: count(fields.width),
    height: count(fields.height), size_bytes: count(fields.size), author: text(fields.author),
    copyright: text(fields.copyright), locale, title: localized(metadata?.title, locale), alt: localized(metadata?.alt, locale),
  });
}

function datoReads(name, path, project, byModel = false) {
  const byModelHint = byModel ? " Optional parent is a model ID. Search applies to records outside block models." : "";
  return {
    [`list_${name}s`]: action(`List ${name}s. Optional query searches text.${byModelHint}`,
      [], byModel ? ["query", "parent"] : ["query"], async ({ parent, query, limit }, request) => {
        const page = await datoRead(request, path, {
          "page[limit]": limit, "filter[query]": query, "filter[type]": byModel && parent ? datoKey(parent) : undefined,
        });
        return firstPage(page.data, limit, row => project(row, false), { total: page.meta?.total_count, next: page.links?.next });
      }),
    [`get_${name}`]: action(`Read ${name} details by id.`, ["id"], [], async ({ id }, request) => {
      const { data: row } = await datoRead(request, `${path}/${datoKey(id)}`);
      return detail(row, id, value => project(value, true));
    }),
  };
}

const datocms = {
  ...info.datocms,
  setup: "Create a project API token with Content Management API access and a read-only role for records and uploads in the primary environment.",
  help: "https://www.datocms.com/docs/content-management-api/authentication",
  hosts: ["site-api.datocms.com"], auth: "bearer",
  async check(request) {
    const { data: site } = await datoRead(request, "site");
    const fields = attributes(site, "site");
    datoKey(site.id);
    return label(text(fields.name));
  },
  actions: {
    list_models: action("List models and block models with their IDs.", [], [], async ({ limit }, request) => {
      const page = await datoRead(request, "item-types");
      return firstPage(page.data, limit, row => {
        const fields = attributes(row, "item_type");
        return item(datoKey(row.id), { name: text(fields.name), block: flag(fields.modular_block), singleton: flag(fields.singleton) });
      }, { total: page.meta?.total_count, next: page.links?.next });
    }),
    ...datoReads("record", "items", datoRecord, true),
    ...datoReads("upload", "uploads", datoUpload),
  },
};

export const DESIGN_APPS = [contentful, storyblok, zeplin, datocms];
