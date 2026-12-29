// Windows keeps the private key (including smart-card keys) and owns the
// certificate and PIN dialogs. Only the picker sees the list. Subsequent
// requests reopen exactly the chosen certificate in the user's own store.
import { execFile } from "node:child_process";
import { win32 } from "node:path";
import { AppProblem, MAX_APP_RESPONSE } from "./apps/request.js";
import { shellEnvironment } from "./shell-environment.js";
import { powerShellChildEnv, powerShellHost } from "./windows-system.js";

const store = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($ExecutionContext.SessionState.LanguageMode -eq 'ConstrainedLanguage') { exit 27 }
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
$store = [Security.Cryptography.X509Certificates.X509Store]::new('My', 'CurrentUser')
try {
  $store.Open('ReadOnly')
  $valid = $store.Certificates.Find('FindByTimeValid', [DateTime]::Now, $false)
  $certificates = $valid.Find('FindByApplicationPolicy', '1.3.6.1.5.5.7.3.2', $false)
} finally { $store.Close() }
`;

const pick = store + String.raw`
if ($PSVersionTable.PSEdition -eq 'Core') { Add-Type -AssemblyName System.Windows.Extensions }
else { Add-Type -AssemblyName System.Security }
$choices = [Security.Cryptography.X509Certificates.X509Certificate2Collection]::new()
foreach ($item in $certificates) {
  if ($item.HasPrivateKey) { [void]$choices.Add($item) }
}
if (!$choices.Count) { exit 20 }
$message = 'Select your authentication certificate for ' + $request.host + '. Gizmo will use it for Tanium Gateway during this session.'
$choice = [Security.Cryptography.X509Certificates.X509Certificate2UI]::SelectFromCollection(
  $choices, 'Gizmo - Tanium Gateway', $message, 'SingleSelection')
if ($choice.Count -ne 1) { exit 21 }
[Console]::Out.Write($choice[0].Thumbprint)
`;

// The only request is a POST to the bound Gateway URL. Leave HTTPS trust
// checks to Windows. Even a same-host redirect must not receive the session
// header. Send only the status and a successful response body to the parent.
const post = store + String.raw`
$selected = $certificates.Find('FindByThumbprint', $request.thumbprint, $true)
if ($selected.Count -ne 1 -or !$selected[0].HasPrivateKey) { exit 22 }
Add-Type -AssemblyName System.Net.Http
if ($PSVersionTable.PSEdition -ne 'Core') {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
}
$handler = [Net.Http.HttpClientHandler]::new()
$handler.AllowAutoRedirect = $false
$handler.UseCookies = $false
$handler.AutomaticDecompression = [Net.DecompressionMethods]::GZip -bor [Net.DecompressionMethods]::Deflate
$handler.ClientCertificateOptions = 'Manual'
[void]$handler.ClientCertificates.Add($selected[0])
$client = [Net.Http.HttpClient]::new($handler)
try {
  $client.Timeout = [TimeSpan]::FromSeconds(180)
  $client.DefaultRequestHeaders.Add('session', $request.token)
  $client.DefaultRequestHeaders.Accept.ParseAdd('application/json')
  $message = [Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::Post, [uri]$request.url)
  $message.Content = [Net.Http.ByteArrayContent]::new([Text.Encoding]::UTF8.GetBytes($request.body))
  $message.Content.Headers.ContentType = [Net.Http.Headers.MediaTypeHeaderValue]::new('application/json')
  $response = $client.SendAsync($message, [Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
  $output = [Console]::OpenStandardOutput()
  $status = [Text.Encoding]::ASCII.GetBytes([string][int]$response.StatusCode)
  $output.Write($status, 0, $status.Length)
  if ($response.IsSuccessStatusCode) {
    $stream = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
    $stream.CopyTo($output)
  }
} catch {
  for ($cause = $_.Exception; $cause; $cause = $cause.InnerException) {
    if ($cause -is [Security.Authentication.AuthenticationException] -or
        $cause -is [Security.Cryptography.CryptographicException] -or
        $cause.Status -in 'TrustFailure','SecureChannelFailure') { exit 23 }
    if ($cause -is [OperationCanceledException]) { exit 24 }
    if ($cause.SocketErrorCode -in 'HostNotFound','NoData','TryAgain' -or
        $cause.Status -eq 'NameResolutionFailure') { exit 25 }
  }
  exit 26
} finally {
  if ($response) { $response.Dispose() }
  if ($message) { $message.Dispose() }
  $client.Dispose()
}
`;

function failure(code) {
  switch (code) {
    case 20: return new AppProblem("Windows found no current client authentication certificate. Insert your CAC and try again.");
    case 21: return new AppProblem("Certificate selection cancelled. No request was sent.", "cancelled");
    case 22: return new AppProblem("The selected certificate is missing, expired or untrusted. Check your CAC or reconnect to choose another certificate.");
    case 23: return new AppProblem("Windows couldn’t establish trusted HTTPS with Tanium. Check your CAC, PIN prompt and certificate trust chain.");
    case 24: return new AppProblem("The Tanium request timed out. Check your connection and try again.", "timeout");
    case 25: return new AppProblem("Windows couldn’t resolve the Tanium host. Check the hostname and network or VPN.");
    case 26: return new AppProblem("Windows couldn’t reach Tanium. Check the network or VPN and your CAC.");
    case 27: return new AppProblem("Windows policy restricts PowerShell certificate access. Ask your administrator whether Tanium CAC connections are allowed.", "policy");
    case "ERR_CHILD_PROCESS_STDIO_MAXBUFFER": return new AppProblem("The app returned too much data. Narrow the request.", "too_large");
    default: return new AppProblem("Windows couldn’t use the Tanium certificate. Check that PowerShell and certificate access are allowed.");
  }
}

// Only constant code goes on the command line. All input is ASCII (the
// fixed queries, validated IDs, DNS host and token), including on 5.1.
// Bound the pipe after decompression and discard all PowerShell error text.
function run(script, input, signal, maxBuffer, start) {
  signal?.throwIfAborted();
  const host = powerShellHost();
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-Command", script];
  return new Promise((resolve, reject) => {
    const child = start(host.path, args, {
      cwd: win32.dirname(host.path), windowsHide: true, encoding: "buffer", maxBuffer, signal,
      env: powerShellChildEnv(host, shellEnvironment()),
    }, (error, output) => {
      if (signal?.aborted) reject(signal.reason);
      else if (error) reject(failure(error.code));
      else resolve(output);
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(input));
  });
}

export async function chooseTaniumCertificate(url, signal, { platform = process.platform, start = execFile } = {}) {
  if (platform !== "win32") throw new AppProblem("Tanium CAC connections require Windows.", "invalid");
  if (process.env.NODE_TEST_CONTEXT && start === execFile) throw failure();
  const target = new URL(url);
  if (url !== "https://" + target.hostname + "/plugin/products/gateway/graphql") {
    throw new AppProblem("Invalid Tanium Gateway address.", "invalid");
  }
  const deadline = AbortSignal.timeout(180_000);
  const waiting = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let thumbprint;
  try {
    const result = await run(pick, { host: target.hostname }, waiting, 1024, start);
    thumbprint = result.toString("utf8");
    if (!/^[A-F0-9]{40}$/i.test(thumbprint)) throw failure();
  } catch (error) {
    signal?.throwIfAborted();
    if (deadline.aborted) throw new AppProblem("Certificate selection timed out. Try connecting again.", "timeout");
    throw error instanceof AppProblem ? error : failure();
  }
  return async (address, init) => {
    if (address !== url || init.method !== "POST" || !init.body || !init.headers.get("session")) {
      throw new AppProblem("Invalid Tanium certificate request.", "invalid");
    }
    const input = { thumbprint, url, token: init.headers.get("session"), body: init.body };
    const output = await run(post, input, init.signal, MAX_APP_RESPONSE + 3, start);
    const status = Number(output.subarray(0, 3).toString("utf8"));
    if (!Number.isInteger(status) || status < 200 || status > 599) throw failure();
    return new Response(output.length > 3 ? output.subarray(3) : null, { status });
  };
}
