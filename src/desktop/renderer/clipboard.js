// Copies plain text from a user click. The async clipboard API is tried
// first; a hidden textarea and execCommand is the fallback for when the
// sandboxed page is not granted clipboard access.
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch { /* fall back below */ }
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.position = 'fixed';
  field.style.opacity = '0';
  const previous = document.activeElement;
  document.body.append(field);
  try {
    field.select();
    if (!document.execCommand('copy')) throw new Error('Copy failed.');
  } finally {
    field.remove();
    previous?.focus({ preventScroll: true });
  }
}
