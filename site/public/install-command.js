export const PRIMARY_SITE = 'https://letgizmo.work';
export const LEGACY_SITE = 'https://agent.ascii.computer';

// The Worker and the browser must agree, including on previews. Never
// interpolate an arbitrary request host into a command that runs code.
export function siteOrigin(origin) {
  return origin === PRIMARY_SITE ? PRIMARY_SITE : LEGACY_SITE;
}

export function installCommand(os, origin) {
  const site = siteOrigin(origin);
  if (os === 'windows') return `irm ${site}/install.ps1 | iex`;
  return `curl -q -fsSL ${site}/install.sh | bash`;
}

export function detectOs({ userAgentData, platform, userAgent, maxTouchPoints }) {
  const system = (userAgentData?.platform || platform || '').toLowerCase();
  const agent = userAgent.toLowerCase();
  if (/iphone|ipad|android/.test(agent) || (system.includes('mac') && maxTouchPoints > 1)) return null;
  if (system.startsWith('win') || agent.includes('windows')) return 'windows';
  if (system.includes('mac') || /mac os|macintosh/.test(agent)) return 'macos';
  if (system.includes('linux') || agent.includes('linux')) return 'linux';
  return null;
}
