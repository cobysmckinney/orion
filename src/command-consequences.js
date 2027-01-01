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
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

export const OPENS_DOCUMENT_LABEL = "Opens a document on your screen";

// ---------------------------------------------------------------------------
// Reading arguments

const isOption = (word) => word.startsWith("-");
// Options written before or among a program's verbs whose value is the next
// word (arguments arrive in lowercase): "kubectl -n prod delete pod web".
const VALUED = {
  kubectl: ["-n", "--namespace", "--context", "--cluster", "--kubeconfig", "--user", "-s", "--server"],
  helm: ["-n", "--namespace", "--kube-context", "--kubeconfig"],
  docker: ["-h", "--host", "-c", "--context", "-f", "--file", "-p", "--project-name", "--profile", "--env-file", "--project-directory"],
  npm: ["--access", "--registry", "--tag", "--prefix", "-w", "--workspace", "--otp", "-c", "--dir", "--filter", "-f", "--cwd", "--userconfig"],
  gh: ["-r", "--repo", "--hostname"],
  aws: ["--profile", "--region", "--output", "--endpoint-url"],
  pulumi: ["-s", "--stack", "-c", "--cwd"],
  uv: ["--project", "--directory", "-c", "-p"],
  cargo: ["--config", "-c", "--color"],
  git: ["-c", "--git-dir", "--work-tree", "--namespace"],
  gsutil: ["-o", "-h", "-u"],
};
const SAME_OPTIONS = { oc: "kubectl", podman: "docker", "docker-compose": "docker", pnpm: "npm", yarn: "npm", bun: "npm", glab: "gh", poetry: "uv", hatch: "uv", flit: "uv" };
// The words that are no options and no option's value: the verbs, then what
// they act on.
function plain(args, name = "") {
  const valued = VALUED[SAME_OPTIONS[name] ?? name] ?? [];
  const words = [];
  for (let index = 0; index < args.length; index++) {
    if (valued.includes(args[index])) index += 1;
    else if (args[index] && !isOption(args[index])) words.push(args[index]);
  }
  return words;
}
// "repo delete": the noun first and the verb right after it.
const pair = ([noun, verb], nouns, verbs) => nouns.includes(noun) && verbs.includes(verb);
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
const SQL_LOSS_CALL = /\btruncate\s+[\w"[]|\bdropdatabase\s*\(|\.drop\s*\(/;
const DATABASE_CLIENTS = ["psql", "mysql", "mariadb", "sqlcmd", "sqlite3", "mongosh", "mongo", "cqlsh", "invoke-sqlcmd"];
const losesTables = (text) => SQL_LOSS.test(text.toLowerCase()) || SQL_LOSS_CALL.test(text.toLowerCase());
// The statement as an argument, in a here-document, or printed into the client.
const deletesTables = (args, { source, stdin }) => !args.includes(":memory:")
  && [...args, ...(stdin?.inputs ?? []).map((input) => input.text),
    ...(source?.upstream ?? []).flatMap((command) => command.tokens.map((token) => token.value))].some(losesTables);
// "docker exec db psql -c '...'", "kubectl exec db -- mysql -e '...'"
const deletesTablesInside = (args) => args.some((arg) => DATABASE_CLIENTS.includes(arg)) && args.some(losesTables);

const LOCAL_ADDRESS = /^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/i;
const staysLocal = (args) => args.some((arg) => LOCAL_ADDRESS.test(arg)) && !args.some((arg) => /:\/\//.test(arg) && !LOCAL_ADDRESS.test(arg));
// -X DELETE, -XDELETE, -sX DELETE, --request=DELETE, -Method Delete
const deletesOverHttp = (args) => !staysLocal(args)
  && (optionValue(args, "--request", "--method", "-method") === "delete"
    || args.some((arg, index) => /^-[a-z]*xdelete$/.test(arg) || (/^-[a-z]*x$/.test(arg) && args[index + 1] === "delete")));
const removesVolumes = (words, args, name) => {
  const verbs = words[0] === "compose" ? words.slice(1) : words;
  return pair(words, ["volume"], ["rm", "remove", "prune"]) || (pair(words, ["system"], ["prune"]) && args.includes("--volumes"))
    || ((words[0] === "compose" || name.endsWith("-compose")) && verbs[0] === "down" && (args.includes("-v") || args.includes("--volumes")));
};

// Each test gets the plain words, all arguments and the command's context.
const REMOTE_LOSS = [
  [["gh", "glab"], (w, a) => pair(w, GH_KEPT, ["delete"]) || (w[0] === "api" && (optionValue(a, "-x", "--method") === "delete" || a.includes("-xdelete")))],
  [["terraform", "tofu", "terragrunt"], (w) => w.slice(0, 2).some((word) => word === "destroy" || word === "apply") || pair(w, ["state"], ["rm"])],
  [["pulumi"], (w) => ["destroy", "up", "update"].includes(w[0]) || pair(w, ["stack"], ["rm"])],
  [["cdk", "sam", "serverless", "sls", "fly", "flyctl", "doctl", "wrangler", "vercel", "netlify", "firebase", "heroku", "eksctl"],
    (w) => w.slice(0, 4).some((word) => /(?:^|:)(?:destroy|delete)$/.test(word)) || w[0] === "pg:reset" || w.slice(0, 2).some((word) => word === "remove" || word === "rm")],
  [["kubectl", "oc"], (w, a) => w[0] === "delete" || w[0] === "drain" || (w[0] === "exec" && deletesTablesInside(a))],
  [["helm"], (w) => w[0] === "uninstall" || w[0] === "delete"],
  [["docker", "podman", "docker-compose"], (w, a, ctx) => removesVolumes(w, a, ctx.name)
    || ((w[0] === "exec" || (w[0] === "compose" && w[1] === "exec")) && deletesTablesInside(a))],
  [["aws"], (w, a) => /^(?:delete|terminate|deregister|purge)-/.test(w[1] ?? "")
    || ((pair(w, ["s3"], ["rm", "rb"]) || (pair(w, ["s3"], ["sync"]) && a.includes("--delete"))) && !a.includes("--dryrun"))],
  [["az", "gcloud"], (w) => w.some((word) => word === "delete" || word === "purge") || pair(w, ["storage"], ["rm"])],
  [["gsutil"], (w) => w[0] === "rm" || w[0] === "rb"],
  [["curl", "wget", "invoke-restmethod", "irm", "invoke-webrequest", "iwr"], (w, a) => deletesOverHttp(a)],
  [["http", "https", "xh"], (w) => w[0] === "delete" && !staysLocal(w)],
  [["dropdb"], () => true],
  [["redis-cli"], (w, a) => a.some((arg) => arg === "flushall" || arg === "flushdb")],
  [DATABASE_CLIENTS, (w, a, ctx) => deletesTables(a, ctx)],
];

// ---------------------------------------------------------------------------
// Publishing and sending

const RELEASERS = ["changeset", "@changesets/cli", "lerna"];
const releases = (words) => pair(words, RELEASERS, ["publish"]);
const publishesPackage = (words) => {
  // yarn npm publish, yarn workspace web publish, pnpm exec changeset publish
  const own = words[0] === "npm" ? words.slice(1) : words[0] === "workspace" ? words.slice(2) : words;
  return ["publish", "unpublish"].includes(own[0]) || releases(["exec", "x", "dlx"].includes(own[0]) ? own.slice(1) : own);
};
const PUBLISHING = [
  [["npm", "pnpm", "yarn", "bun"], publishesPackage],
  [["npx", "bunx", "pnpx", ...RELEASERS], (w, a, { name }) => releases(RELEASERS.includes(name) ? [name, ...w] : w)],
  [["cargo"], (w) => { const [verb] = w.filter((word) => !word.startsWith("+")); return verb === "publish" || verb === "yank"; }],
  [["poetry", "uv", "hatch", "flit"], (w) => w[0] === "publish"],
  [["twine"], (w) => w[0] === "upload"],
  [["python", "python3", "py"], (w, a) => optionValue(a, "-m") === "twine" && a.includes("upload")],
  [["gem"], (w) => w[0] === "push" || w[0] === "yank"],
  [["dotnet", "nuget"], (w) => pair(w, ["nuget"], ["push"]) || w[0] === "push"],
  [["publish-module", "publish-script", "publish-psresource"], () => true],
  [["gh"], (w, a) => pair(w, ["release", "gist"], ["create"]) || (pair(w, ["repo"], ["create"]) && a.includes("--public"))
    || (pair(w, ["repo"], ["edit"]) && optionValue(a, "--visibility") === "public")],
];

const SENDING = [
  // sendmail -bp lists the queue.
  [["sendmail"], (w, a) => !a.some((arg) => /^-b[pvtdi]/.test(arg))],
  [["send-mailmessage", "msmtp", "swaks", "sendemail"], () => true],
  [["mail", "mailx", "mutt", "neomutt"], (w, a) => a.some((arg) => /^[^\s@-][^\s@]*@[^\s@]+$/.test(arg))],
  [["git"], (w) => w[0] === "send-email"],
  [["aws"], (w) => /^sesv?2?$/.test(w[0] ?? "") && /^send-/.test(w[1] ?? "") || pair(w, ["sns"], ["publish"])],
  [["curl"], (w, a) => a.some((arg) => /^smtps?:\/\//.test(arg))],
  [["osascript"], (w, a) => a.some((arg) => /\b(?:mail|messages|outlook)\b/.test(arg) && /\bsend\b/.test(arg))],
];
const GRAPH_SEND = /^(?:send-mg|new-mg\w*message$)/;

// ---------------------------------------------------------------------------
// Files of secrets

const SECRET = String.raw`(?:\.env(?:\.(?!example|sample|template|dist)[\w-]+)?|[\w.-]+\.kdbx|credentials\.json|secrets\.(?:json|ya?ml|toml))(?![\w.-])`;
const SECRET_FILE = new RegExp(String.raw`(?:^|[\\/@=:<])${SECRET}$`, "i");
const TRANSFERS = ["curl", "wget", "http", "https", "invoke-webrequest", "iwr", "invoke-restmethod", "irm", "nc", "ncat", "netcat", "socat", "scp", "sftp", "rsync", "ftp", "ssh", "aws", "gsutil"];
const COPIES_TO_HOST = ["scp", "rsync"];
const CLOUD_COPIES = ["aws", "gsutil"];
const SKIPS_FILES = ["--exclude", "--exclude-from", "--include", "--filter", "-e", "-i"];
const SENT_FILE_OPTIONS = ["-T", "--upload-file", "-InFile", "--post-file", "--body-file"];

// curl -d @.env, -F file=@.env, -T .env; scp .env host:; nc host 1 < .env;
// cat .env | curl. A download saved as .env sends nothing.
function sendsSecrets(args, { name, raw, source, tokens = [] }) {
  const secret = (word) => SECRET_FILE.test(word);
  if (staysLocal(raw)) return false;
  if (source?.upstream?.some((command) => command.tokens.some((token) => secret(token.value)))) return true;
  if (tokens.some((token) => token.source && secret(token.value))) return true;
  if (COPIES_TO_HOST.includes(name)) {
    const words = raw.filter((word, index) => !isOption(word) && !SKIPS_FILES.includes(raw[index - 1]));
    return /^[^\\/]{2,}:/.test(words.at(-1) ?? "") && words.slice(0, -1).some(secret);
  }
  if (CLOUD_COPIES.includes(name)) {
    const words = plain(raw);
    const to = words.findLastIndex((word) => /^(?:s3|gs):\/\//.test(word));
    return words.some((word, index) => ["cp", "mv"].includes(word) && index < to) && words.slice(0, to).some((word) => secret(word) && !/:\/\//.test(word));
  }
  return raw.some((word, index) => (/(?:^|=)@/.test(word) && secret(word))
    || SENT_FILE_OPTIONS.some((option) => (word.toLowerCase() === option.toLowerCase() && word[1] === option[1] && secret(raw[index + 1] ?? ""))
      || (word.startsWith(`${option}=`) && secret(word))));
}

// ---------------------------------------------------------------------------
// Folders a build makes

const ALWAYS_GENERATED = new Set(["node_modules", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".next", ".nuxt", ".turbo", ".parcel-cache"]);
// Names people also give to their own folders (build/icon.icns): only where
// the project's own .gitignore names the folder as something not to keep.
const GENERATED_WHEN_IGNORED = new Set(["dist", "build", "out", "target", "coverage"]);
const WRITTEN_PATH = /^(?:\.[\\/])?(?:[\w@.+-]+[\\/])*[\w@.+-]+[\\/]?$/;

const inside = (folder, root) => {
  const path = relative(root, folder);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
};

// Whether a .gitignore from the folder's own up to the workspace names it.
// An exception that mentions the name (!build/icon.icns), or could with its
// wildcard (!*/), means part of it may be kept.
function isIgnored(folder, workspace) {
  const name = basename(folder);
  let ignored = false;
  for (let at = dirname(folder); inside(at, workspace); at = dirname(at)) {
    let lines = [];
    try { lines = readFileSync(join(at, ".gitignore"), "utf8").split(/\r?\n/).map((line) => line.trim()); } catch { /* none here */ }
    if (lines.some((line) => line.startsWith("!") && (line.includes(name) || /[*?[]/.test(line)))) return false;
    const path = relative(at, folder).replace(/\\/g, "/");
    ignored ||= lines.some((line) => {
      const pattern = line.replace(/\/$/, "").replace(/^\*\*\//, "");
      return pattern.includes("/") ? pattern.replace(/^\//, "") === path : pattern === name;
    });
    if (at === dirname(at)) break;
  }
  return ignored;
}

function isGenerated(word, { cwd, workspace }) {
  const written = word.replace(/\\/g, "/").replace(/\/$/, "");
  if (!WRITTEN_PATH.test(word) || written.split("/").includes("..")) return false;
  const folder = resolve(cwd, written);
  const name = basename(folder);
  const parent = dirname(folder);
  if (!ALWAYS_GENERATED.has(name) && !GENERATED_WHEN_IGNORED.has(name)) return false;
  try {
    // A link's contents are somewhere else, and so may the folder it is in be.
    const real = join(realpathSync(parent), name);
    const root = realpathSync(workspace);
    return lstatSync(folder).isDirectory() && realpathSync(folder) === real && inside(dirname(real), root)
      && (ALWAYS_GENERATED.has(name) || isIgnored(real, root)) && !existsSync(join(folder, ".git"));
  } catch { return false; }
}

// A command line that runs here, one command after another, with nothing
// computed, piped, put in a block or run beside it. Anything else can run a
// command in another folder or on another computer, so what this file lets
// pass is looked for only on such a line.
export function isPlainLine(text, shell) {
  let line = text.replace(/\d?>&\d/g, " ").replace(/&&/g, ";").replace(/\|\|\s*(?:true|exit(?:\s+\d+)?)\s*(?=$|[;\r\n])/g, ";");
  if (shell === "powershell") line = line.replace(/\bif\s*\(\s*Test-Path\s+[^(){}$`|&<>;]+\)\s*\{([^(){}$`|&<>]*)\}/gi, ";$1;");
  return !/[(){}$`|&<]/.test(line);
}

// Whether a build folder is still what the build left there after a command:
// only commands known not to move the user's files into it. started: a
// command other than cd ran before, so a cd may not have happened.
const LEAVES_FOLDERS = new Set(["echo", "ls", "dir", "pwd", "test", "[", "true", "clear", "tsc", "vite", "pytest", "get-childitem", "gci", "get-location", "test-path",
  "write-output", "write-host", "rm", "rmdir", "rd", "del", "remove-item", "ri", "mkdir", "md"]);
const LEAVES_FOLDERS_WITH = {
  ...Object.fromEntries(["npm", "pnpm", "yarn", "bun"].map((name) => [name, ["install", "i", "ci", "test", "t", "build", "prune"]])),
  cargo: ["build", "test", "check", "clean"], go: ["build", "test", "vet"], dotnet: ["build", "test", "restore", "clean"],
};
const RUN_SCRIPT = ["npm", "pnpm", "yarn"];
export const CHANGES_FOLDER = ["cd", "chdir", "set-location", "sl"];
// A cd is followed only to one folder. After a link, ".." is another folder
// than the text says (link/..).
const goesWhereWritten = (args) => {
  const words = args.filter((arg) => !/^(?:-path|-literalpath|\/d)$/.test(arg));
  return words.length === 1 && !isOption(words[0]) && !/[^\\/.][\\/]+\.\.(?=[\\/]|$)/.test(words[0]);
};
export function leavesFolders({ name, args }, { first, started }) {
  if (CHANGES_FOLDER.includes(name)) return !started && first.toLowerCase() === name && goesWhereWritten(args);
  return LEAVES_FOLDERS.has(name) || Boolean(LEAVES_FOLDERS_WITH[name]?.includes(args[0])) || (RUN_SCRIPT.includes(name) && args[0] === "run");
}

// The folders a delete names. PowerShell separates several with commas, and
// says with -ErrorAction what to do about one that is not there.
function deletedNames({ raw, shell }) {
  const words = raw.filter((word, index) => !(shell === "powershell" && /^-(?:erroraction|ea)$/i.test(raw[index - 1] ?? ""))
    && !/^-{1,2}[a-z]+$/i.test(word) && !(shell === "cmd" && /^\/[a-z]$/i.test(word)));
  return shell === "powershell" ? words.flatMap((word) => word.split(",")).map((word) => word.trim()).filter(Boolean) : words;
}

// True when a delete removes only folders a build or an install made in the
// workspace, each named as it is. direct: the shell itself runs it, on a
// plain line. untouched: nothing before it on the line could have put
// something there (mv notes build; rm -rf build).
export function deletesOnlyGenerated(ctx) {
  if (!ctx.direct || !ctx.untouched || ctx.piped) return false;
  const names = deletedNames(ctx);
  return names.length > 0 && names.every((name) => isGenerated(name, ctx));
}

// ---------------------------------------------------------------------------
// Opening a document

export const DOCUMENT_OPENERS = ["open", "xdg-open", "wslview", "invoke-item", "ii", "start-process", "saps", "start", "explorer"];
// Not .html (runs its script in the user's browser) and nothing that can hold
// a macro.
const DOCUMENT = /\.(?:pdf|docx|xlsx|pptx|txt|md|csv|png|jpe?g|gif|webp)$/i;

// One document on this computer, named as it is, with nothing else on the
// command: no program to open it with, no address, no other computer.
export function opensDocument(args, { raw, shell, direct, cwd }) {
  if (!direct || /^[\\/]{2}/.test(cwd)) return false;
  const words = raw.filter((word) => !/^-(?:filepath|path|literalpath|wait|nonewwindow)$/i.test(word));
  const [word] = words;
  return words.length === 1 && !isOption(word) && DOCUMENT.test(word) && !/[$%*?`(),;|<>"]/.test(word)
    && !/^(?:[\\/]{2}|[a-z][\w+.-]+:)/i.test(word) && !(shell !== "bash" && word.startsWith("/"));
}

// ---------------------------------------------------------------------------

const ruleFor = (category, label, reason) => ([commands, test]) => ({
  category, label, commands, test: forReal((args, ctx) => test(plain(args, ctx.name), args, ctx) && `${ctx.name} ${reason}`),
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
