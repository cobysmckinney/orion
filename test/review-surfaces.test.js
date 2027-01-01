// DOM without a live account or Electron. Build JSX as the site demo does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { markup } from './fixtures/renderer-components.js';

const { PromptCard } = await import('../src/desktop/renderer/ApprovalCard.jsx');
const { ScopedPermissions } = await import('../src/desktop/renderer/ScopedPermissions.jsx');
const { ReviewPage } = await import('../src/desktop/renderer/ReviewPage.jsx');
const { approvalView } = await import('../src/desktop/renderer/chat-store.js');
const when = '2026-03-01T02:30:00.000Z';

test('approval scopes are discoverable on eligible cards, and unavailable on required or elevated actions', () => {
  const prompt = { id: 'a', kind: 'confirm', tool: 'make_directory', title: 'Create folder?', description: '<img src=x>',
    allowAlways: true, allowTask: true, allowBot: true, alwaysScope: 'new folders in Work', approvalOwner: 'Research' };
  const show = value => markup(PromptCard, { prompt: value });
  assert.match(show(prompt), /&lt;img src=x&gt;/);
  assert.match(show(prompt), /aria-haspopup="dialog"[^>]*>Allow for longer…/);
  assert.match(show(prompt), /Allow once/);
  for (const extra of [{ reviewRequired: true }, { elevated: true }]) {
    const careful = { ...prompt, ...extra };
    assert.equal(approvalView(careful).defaultAction, 'deny');
    assert.doesNotMatch(show(careful), /Allow for longer|Always allow|aria-haspopup/);
  }
});

test('a prompt names the acting bot, the original skip when known, and the current one-time decision', () => {
  const prompt = { id: 'a', kind: 'confirm', tool: 'make_directory', title: 'Create folder?',
    approvalOwner: 'Warehouse', allowAlways: true, allowBot: true, allowTask: true, alwaysScope: 'new folders in Work' };
  const show = extra => markup(PromptCard, { actor: 'Warehouse', prompt: { ...prompt, ...extra } });
  const rule = show({ approvalReason: 'rule' });
  assert.match(rule, /aria-describedby="[^"]*approval-decision"/);
  assert.match(rule, /Warehouse needs your decision\. A shared Ask rule requires your approval\. Allow once covers just this action\./);
  assert.match(rule, /class="settings-link"[^>]*>[^<]*Permissions/);
  assert.match(rule, /Allow for longer/);
  const review = show({ approvalReason: 'review', skippedReason: 'rule', reviewRequired: true });
  assert.match(review, /Warehouse skipped “Create a folder”\. A shared Ask rule requires your approval\. Background runs can’t wait for an answer\./);
  assert.match(review, /This one-time review requires a fresh decision/);
  assert.doesNotMatch(review, /Allow for longer|settings-link/);
  const unknown = show({ approvalReason: 'review', skippedReason: 'PRIVATE', reviewRequired: true });
  assert.doesNotMatch(unknown, /PRIVATE|skipped|shared Ask/);
  assert.doesNotMatch(show({ approvalReason: 'PRIVATE' }), /PRIVATE|approval-decision/);
});

test('a run lists how many skipped steps can still be approved', () => {
  const item = { id: 'main/a/b', owner: 'main', bot: 'Gizmo', task: 'Tidy up', started: when, outcome: 'Finished', summary: 'Report.', refused: 2, review: { skipped: 2 } };
  const show = extra => markup(ReviewPage, { review: { data: { items: [{ ...item, ...extra }], unreadable: 0 }, reload() {} }, handlers: {} });
  assert.match(show({ steps: 2 }), /2 steps await approval[\s\S]*Review steps[\s\S]*Dismiss/);
  assert.match(show({ steps: 1 }), /1 step awaits approval/);
  assert.match(show({}), /2 skipped for approval[\s\S]*View report/);
});

test('permissions identify the owner, scope, duration and individual command reference safely', () => {
  const scopes = { bots: [{ id: 'main', name: 'Gizmo' }, { id: 'baadbeef', name: '<Accounts>' }], warnings: [],
    grants: [
      { scope: 'task', owner: 'main', tool: 'make_directory', active: true, path: '/Work/**', id: '0000000000000001', added: when },
      { scope: 'bot', owner: 'baadbeef', tool: 'run_shell', active: true, cwd: '/Work/<test>', scriptCount: 1,
        commandId: 'PRIVATE', id: 'eefa122312345678', added: when },
      { scope: 'bot', owner: 'decafbad', tool: 'edit_file', active: false, path: '/Docs/**', id: '0000000000000002', added: when },
    ] };
  const html = markup(ScopedPermissions, { scopes, request: {} });
  assert.match(html, /Filter permissions by bot/);
  assert.match(html, /Until this task or chat ends/);
  assert.match(html, /Includes scheduled work/);
  assert.match(html, /and its subfolders/);
  assert.doesNotMatch(html, /Work\/\*\*/);
  assert.match(html, /&lt;Accounts&gt;/);
  assert.match(html, /#eefa1223/);
  assert.match(html, /Removed bot · decafbad/);
  assert.match(html, /Only with unchanged scripts/);
  assert.doesNotMatch(html, /PRIVATE|<test>|<Accounts>/);
  assert.equal((html.match(/>Revoke</g) ?? []).length, 3);
});

test('Needs review distinguishes live, skipped, blocked, declined and uncertain work without leaking a ticket', () => {
  const statuses = [{ continuation: 'ready', review: { skipped: 1 }, refused: 1 }, { review: { skipped: 2 }, refused: 2 },
    { review: { blocked: 1 } }, { review: { denied: 1 } }, { review: { uncertain: 1 } }, { continuation: 'expired' }];
  const items = statuses.map((item, i) => ({ id: 'item' + i, owner: 'main', bot: 'Gizmo', task: '<Work>', started: when,
    outcome: 'Blocked', ticket: 'PRIVATE', ...item }));
  const html = markup(ReviewPage, { handlers: {}, review: { data: { items } } });
  for (const label of ['Awaiting approval', 'Dismiss', '2 skipped for approval', '1 blocked by policy', '1 declined',
    '1 uncertain outcome', 'Proposal expired', 'Review and edit in chat', 'Mark reviewed', 'Review proposal']) {
    assert.ok(html.includes(label), label);
  }
  assert.equal((html.match(/>Review proposal</g) ?? []).length, 1);
  assert.doesNotMatch(html, /PRIVATE|<Work>|Approve and continue/);
  assert.match(html, /aria-expanded="false" aria-controls=/);
  assert.match(html, /&lt;Work&gt;/);
});
