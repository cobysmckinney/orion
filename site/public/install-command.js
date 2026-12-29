// Use the new address when the site is served there. A preview, mirror or
// query parameter must never supply a host for a command that runs code.
const newSite = 'https://letgizmo.work';

export function installCommand(os, origin) {
  const site = origin === newSite ? newSite : 'https://agent.ascii.computer';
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
