// Settings prefer GIZMO_ and still read all earlier spellings. Processes
// that may start a different release pass the same value for every name,
// including the EDITH_ name 6.4 reads. Home overrides have their own
// rules in data-dir.js. No imports, so installers can use these helpers.
export const ENV_PREFIX = "GIZMO_";
export const LEGACY_ENV_PREFIX = "EDITH_";

const PREFIXES = [ENV_PREFIX, "ORION_", "WINGMAN_", LEGACY_ENV_PREFIX];
const NAME = /^[A-Z][A-Z0-9_]*$/;

// A copy of a Windows environment can contain any casing of a setting.
export function isProductEnvName(name) {
  const upper = name.toUpperCase();
  return PREFIXES.some(prefix => upper.startsWith(prefix));
}

// Remove inherited settings before a fixture chooses its own.
export function clearProductEnv(env) {
  for (const key of Object.keys(env)) if (isProductEnvName(key)) delete env[key];
  return env;
}

// Try the current name first, then the previous names in order.
export function envNames(name) {
  // A name already prefixed would read GIZMO_GIZMO_X by mistake.
  if (!NAME.test(String(name)) || isProductEnvName(String(name))) throw new Error(`Not a variable name without its prefix: ${name}`);
  return PREFIXES.map(prefix => prefix + name);
}

const isSet = (value) => value !== undefined && value !== null && value !== "";

// The full name of the variable that is set (GIZMO_ first), or null.
export function envSource(env, name) {
  return envNames(name).find((full) => isSet(env?.[full])) ?? null;
}

// The value of the first name set, or undefined.
export function readEnv(env, name) {
  const source = envSource(env, name);
  return source ? env[source] : undefined;
}

// For a process that could launch a different release.
export function childEnv(name, value) {
  return Object.fromEntries(envNames(name).map(key => [key, value]));
}

export function setEnv(env, name, value) {
  return Object.assign(env, childEnv(name, value));
}

// Removes all aliases from env, and returns env.
export function deleteEnv(env, name) {
  const aliases = envNames(name);
  for (const key of Object.keys(env)) if (aliases.includes(key.toUpperCase())) delete env[key];
  return env;
}
