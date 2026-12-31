// What a shell command does that nobody can take back, and what only looks
// that way. command-safety.js reads the command and runs these beside its own
// rules.
//
// Flagged here: deleting what a service keeps (a repository, a cluster, a
// database), publishing, sending a message, and sending a file of secrets.
// Not flagged: clearing a folder a build made, and, while the user is there,
// opening a document (OPENS_DOCUMENT_LABEL, src/approvals.js).
//
// Like the rest of the classifier this reads what is written. A command built
// to hide what it does can pass; it is a check on ordinary work, not a
// barrier.
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

export const OPENS_DOCUMENT_LABEL = "Opens a document on your screen";

// ---------------------------------------------------------------------------
// Reading arguments

const isOption = (word) => word.startsWith("-");
// The words that are no options. The value of an option written as its own
// word stays among them, so a rule looks for its verb near the front.
const plain = (args) => args.filter((arg) => arg && !isOption(arg));
const near = (args, ...verbs) => plain(args).slice(0, 4).some((word) => verbs.includes(word));
// "repo delete": the noun with the verb right after it.
const pair = (args, nouns, verbs) => {
  const words = plain(args);
  return words.some((word, index) => nouns.includes(word) && verbs.includes(words[index + 1]));
};
const optionValue = (args, ...names) => {
  for (let index = 0; index < args.length; index++) {
    const [name, inline] = args[index].split(/[=:](.*)/s);
    if (names.includes(name)) return inline ?? args[index + 1] ?? "";
  }
  return null;
};
// The command says what it would do and does nothing.
const REHEARSAL = /^--?(?:dry-?run|what-?if|help)(?:=(?:true|client|server))?$/;
const rehearses = (args) => args.some((arg) => REHEARSAL.test(arg));
const forReal = (test) => (args, ctx) => !rehearses(args) && test(args, ctx);

// ---------------------------------------------------------------------------
// Deletes at a service

const GH_KEPT = ["repo", "project", "release", "secret", "variable", "gist", "issue", "codespace", "ruleset", "ssh-key", "gpg-key"];
const SQL_LOSS = /\b(?:drop|truncate)\s+(?:table|database|schema|keyspace|collection)\b/;
const LOCAL_ADDRESS = /^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/;
const deletesOverHttp = (args) => {
  const method = optionValue(args, "-x", "--request", "-method") ?? args.find((arg) => /^-xdelete$/.test(arg))?.slice(2);
  return method === "delete" && !args.some((arg) => LOCAL_ADDRESS.test(arg));
};
const removesVolumes = (args) => pair(args, ["volume"], ["rm", "remove", "prune"])
  || (near(args, "down") && args.some((arg) => arg === "-v" || arg === "--volumes")) || (pair(args, ["system"], ["prune"]) && args.includes("--volumes"));

const REMOTE_LOSS = [
  [["gh", "glab"], (a) => pair(a, GH_KEPT, ["delete"]) || (plain(a)[0] === "api" && (optionValue(a, "-x", "--method") === "delete" || a.includes("-xdelete")))],
  [["terraform", "tofu", "terragrunt"], (a) => near(a, "destroy", "apply")],
  [["pulumi"], (a) => near(a, "destroy", "up", "update") || pair(a, ["stack"], ["rm"])],
  [["cdk", "sam", "serverless", "sls", "fly", "flyctl", "doctl", "wrangler", "vercel", "netlify", "firebase", "heroku"],
    (a) => plain(a).some((word) => /(?:^|:)(?:destroy|delete)$/.test(word)) || near(a, "remove", "rm")],
  [["kubectl", "oc"], (a) => near(a, "delete", "drain")],
  [["helm"], (a) => near(a, "uninstall", "delete")],
  [["docker", "podman", "docker-compose"], removesVolumes],
  [["aws"], (a) => plain(a).some((word) => /^(?:delete|terminate|deregister|purge)-/.test(word))
    || (pair(a, ["s3"], ["rm", "rb"]) || (pair(a, ["s3"], ["sync"]) && a.includes("--delete"))) && !a.includes("--dryrun")],
  [["az", "gcloud"], (a) => plain(a).some((word) => word === "delete" || word === "purge") || pair(a, ["storage"], ["rm"])],
  [["gsutil"], (a) => near(a, "rm", "rb")],
  [["curl", "invoke-restmethod", "irm", "invoke-webrequest", "iwr"], deletesOverHttp],
  [["dropdb"], () => true],
  [["redis-cli"], (a) => a.some((arg) => arg === "flushall" || arg === "flushdb")],
  [["psql", "mysql", "mariadb", "sqlcmd", "sqlite3", "mongosh", "cqlsh", "invoke-sqlcmd"], (a) => a.some((arg) => SQL_LOSS.test(arg))],
];

// ---------------------------------------------------------------------------
// Publishing and sending

const RUNS_A_SCRIPT = ["run", "run-script", "exec", "x", "install", "i", "add", "view", "info", "test"];
const publishes = (...verbs) => (args) => !RUNS_A_SCRIPT.includes(plain(args)[0]) && near(args, ...verbs);
const PUBLISHING = [
  [["npm", "pnpm", "yarn", "bun"], publishes("publish", "unpublish")],
  [["cargo"], (a) => near(a, "publish", "yank")],
  [["poetry", "uv", "hatch", "flit"], (a) => near(a, "publish")],
  [["twine"], (a) => near(a, "upload")],
  [["gem"], (a) => near(a, "push", "yank")],
  [["dotnet", "nuget"], (a) => pair(a, ["nuget"], ["push"]) || plain(a)[0] === "push"],
  [["publish-module", "publish-script", "publish-psresource"], () => true],
  [["gh"], (a) => pair(a, ["release", "gist"], ["create"]) || (pair(a, ["repo"], ["edit"]) && optionValue(a, "--visibility") === "public")],
];

const SENDING = [
  [["send-mailmessage", "sendmail", "msmtp", "swaks", "sendemail"], () => true],
  [["mail", "mailx", "mutt", "neomutt"], (a) => a.some((arg) => /^[^\s@-][^\s@]*@[^\s@]+$/.test(arg))],
  [["curl"], (a) => a.some((arg) => /^smtps?:\/\//.test(arg))],
  [["osascript"], (a) => a.some((arg) => /\b(?:mail|messages|outlook)\b/.test(arg) && /\bsend\b/.test(arg))],
];
const GRAPH_SEND = /^(?:send-mg|new-mg\w*message$)/;

// ---------------------------------------------------------------------------
// Files of secrets

const SECRET = String.raw`(?:\.env(?:\.(?!example|sample|template|dist)[\w-]+)?|[\w.-]+\.kdbx|credentials\.json|secrets\.(?:json|ya?ml|toml))(?![\w.-])`;
const SECRET_FILE = new RegExp(String.raw`(?:^|[\\/@=:<])${SECRET}$`, "i");
const TRANSFERS = ["curl", "wget", "http", "https", "invoke-webrequest", "iwr", "invoke-restmethod", "irm", "nc", "ncat", "netcat", "socat", "scp", "sftp", "rsync", "ftp"];
const COPIES_TO_HOST = ["scp", "rsync"];
const SENT_FILE_OPTIONS = ["-T", "--upload-file", "-InFile", "--post-file", "--body-file"];

// curl -d @.env, -F file=@.env, -T .env; scp .env host:; nc host 1 < .env;
// cat .env | curl. A download saved as .env sends nothing.
function sendsSecrets(args, { name, raw, source, tokens = [] }) {
  const secret = (word) => SECRET_FILE.test(word);
  if (source?.upstream?.some((command) => command.tokens.some((token) => secret(token.value)))) return true;
  if (tokens.some((token) => token.source && secret(token.value))) return true;
  if (COPIES_TO_HOST.includes(name)) {
    const words = plain(raw);
    return /^[^\\/]{2,}:/.test(words.at(-1) ?? "") && words.slice(0, -1).some(secret);
  }
  return raw.some((word, index) => (/(?:^|=)@/.test(word) && secret(word))
    || SENT_FILE_OPTIONS.some((option) => (word.toLowerCase() === option.toLowerCase() && word[1] === option[1] && secret(raw[index + 1] ?? ""))
      || (word.startsWith(`${option}=`) && secret(word))));
}

// ---------------------------------------------------------------------------
// Folders a build makes

const ALWAYS_GENERATED = new Set(["node_modules", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".next", ".nuxt", ".turbo", ".parcel-cache"]);
// Names people also give to their own folders: only beside a project file.
const GENERATED_IN_PROJECT = new Set(["dist", "build", "out", "target", "coverage"]);
const PROJECT_FILES = ["package.json", "pyproject.toml", "setup.py", "Cargo.toml", "go.mod", "pom.xml", "build.gradle", "build.gradle.kts", "CMakeLists.txt"];
const WRITTEN_PATH = /^(?:\.[\\/])?(?:[\w@.+-]+[\\/])*[\w@.+-]+[\\/]?$/;

const inside = (folder, root) => {
  const path = relative(root, folder);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
};

function isGenerated(word, { cwd, workspace }) {
  const written = word.replace(/\\/g, "/").replace(/\/$/, "");
  if (!WRITTEN_PATH.test(word) || written.split("/").includes("..")) return false;
  const folder = resolve(cwd, written);
  const name = basename(folder);
  const parent = dirname(folder);
  if (!ALWAYS_GENERATED.has(name) && !(GENERATED_IN_PROJECT.has(name) && PROJECT_FILES.some((file) => existsSync(join(parent, file))))) return false;
  try {
    // A link's contents are somewhere else, and so may the folder it is in be.
    return lstatSync(folder).isDirectory() && realpathSync(folder) === join(realpathSync(parent), name)
      && inside(realpathSync(parent), realpathSync(workspace)) && !existsSync(join(folder, ".git"));
  } catch { return false; }
}

// True when a delete removes only folders a build or an install made in the
// workspace, each named as it is. Not after a command that could have put
// something there (mv notes build; rm -rf build).
export function deletesOnlyGenerated(ctx) {
  if (ctx.remote || ctx.piped || ctx.xargsInput || ctx.filled) return false;
  const words = ctx.raw.filter((word) => !/^-{1,2}[a-z]+$/i.test(word) && !(ctx.shell === "cmd" && /^\/[a-z]$/i.test(word)));
  return words.length > 0 && words.every((word) => isGenerated(word, ctx));
}

// ---------------------------------------------------------------------------
// Opening a document

export const DOCUMENT_OPENERS = ["open", "xdg-open", "wslview", "invoke-item", "ii", "start-process", "saps", "start", "explorer"];
// Not .html (runs its script in the user's browser) and nothing that can hold
// a macro.
const DOCUMENT = /\.(?:pdf|docx|xlsx|pptx|txt|md|csv|png|jpe?g|gif|webp)$/i;

// One document on this computer, named as it is, with nothing else on the
// command: no program to open it with, no address, no other computer.
export function opensDocument(args, { raw, shell, remote }) {
  if (remote) return false;
  const words = raw.filter((word) => !/^-(?:filepath|path|literalpath|wait|nonewwindow)$/i.test(word));
  const [word] = words;
  return words.length === 1 && !isOption(word) && DOCUMENT.test(word) && !/[$%*?`(),;|<>"]/.test(word)
    && !/^(?:[\\/]{2}|[a-z][\w+.-]+:)/i.test(word) && !(shell !== "bash" && word.startsWith("/"));
}

// ---------------------------------------------------------------------------

const ruleFor = (category, label, reason) => ([commands, test]) => ({
  category, label, commands, test: forReal((args, ctx) => test(args, ctx) && `${ctx.name} ${reason}`),
});

export const CONSEQUENCE_RULES = [
  ...REMOTE_LOSS.map(ruleFor("remote_loss", "Changes or deletes live resources", "can remove what a service or database keeps, and Gizmo cannot bring it back")),
  ...PUBLISHING.map(ruleFor("data_transfer", "Publishes", "makes something available to other people")),
  ...SENDING.map(ruleFor("data_transfer", "Sends a message", "sends a message to other people")),
  { category: "data_transfer", match: (name) => GRAPH_SEND.test(name), label: "Sends a message", test: () => "sends a message to other people" },
  { category: "data_transfer", commands: TRANSFERS, label: "Sends a file of secrets", test: (args, ctx) => sendsSecrets(args, ctx) && "the file usually holds passwords or keys" },
];

export const CONSEQUENCE_TEXT_RULES = [
  { category: "data_transfer", label: "Sends a file of secrets", reason: "the file usually holds passwords or keys",
    pattern: new RegExp(String.raw`\b(?:curl|wget|invoke-webrequest|iwr|invoke-restmethod|irm)\b[^\n;|]*(?:\$?\(|${"`"})[^)\n${"`"}]*(?:^|[\s\\/])${SECRET}`) },
  { category: "data_transfer", label: "Sends a message", reason: "sends a message to other people",
    pattern: /outlook\.application[\s\S]*\.send\s*\(/ },
];
