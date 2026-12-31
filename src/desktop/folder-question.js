// Picking a system folder for a chat asks once more (#1627). The chat then
// keeps it like any other folder.
import { sameFile } from '../paths.js';
import { systemFolderLabel } from '../start-folder.js';

// ask: shows a message box and resolves { response }. current: the folder the
// chat works in now, which is not asked about again. Resolves whether to use
// the folder.
export async function confirmSystemFolder(folder, current, ask) {
  const what = current && sameFile(folder, current) ? null : systemFolderLabel(folder);
  if (!what) return true;
  const { response } = await ask({ type: 'warning', message: `Work in ${folder}?`,
    detail: `This is ${what}. Relative paths and commands in this chat will start there. Your approval rules still apply.`,
    buttons: ['Cancel', 'Work in this folder'], defaultId: 0, cancelId: 0, noLink: true });
  return response === 1;
}
