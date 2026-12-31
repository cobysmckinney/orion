// What only the desktop app can tell or do for the tools about Gizmo itself
// (src/features/gizmo.js, #1540). src/desktop/main.js registers it at startup;
// the terminal and a scheduled run have none, and the tools then answer from
// the saved files or say that the step needs the app.
//
//   update()                              the view of Settings, Updates
//   openSettings(chatId, { tab, anchor }) shows Settings, unless that would
//                                         interrupt the person: { opened, reason? }
let host = null;

export function setGizmoHost(next) { host = next; }
export const gizmoHost = () => host;
