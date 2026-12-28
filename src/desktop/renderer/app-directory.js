// Search the local catalog. Names, account labels, actions and aliases are
// useful here. A search must never send a query to a third party.
export function matchingApps(apps, filter = '', search = '') {
  const words = search.trim().toLowerCase().split(/\s+/);
  return apps.filter(app => {
    if (filter === 'connected' ? !app.connected : filter && filter !== app.category) return false;
    const text = [app.name, app.id, app.category, app.description, app.title, app.summary, app.account, app.aliases,
      ...(app.actions ?? [])].filter(Boolean).join(' ').toLowerCase();
    return words.every(word => text.includes(word));
  });
}

export function sortedApps(apps) {
  // Account rows keep their order during a sign-in, so focus stays put.
  const first = ['microsoft', 'google', 'github'];
  const rank = app => first.includes(app.id) ? first.indexOf(app.id) : first.length;
  return [...apps].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}
