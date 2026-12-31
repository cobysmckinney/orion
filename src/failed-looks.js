// Shell commands that ended with a failing exit code but only looked: a
// search with no match, a file that is not there. The dispatcher decides it
// once (src/agent/tool-dispatch.js); a scheduled run reads it when it judges
// its own coverage (src/task-observations.js).
const looks = new WeakSet();
export const noteFailedLook = (tool) => { looks.add(tool); };
export const isFailedLook = (tool) => looks.has(tool);
