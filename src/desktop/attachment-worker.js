// Keep path resolution, privacy checks, retention, copying and inspection
// together. Only the host can publish the finished batch to a chat.
import { stageAttachmentsFromPaths, stageAttachmentFromBytes, discardStagedAttachments } from "../attachments.js";
import { serveJobs } from "../worker-queue.js";

serveJobs(({ paths, name, bytes }, check) => {
  const staged = new Map();
  if (paths) return stageAttachmentsFromPaths(staged, paths, check);
  const file = stageAttachmentFromBytes(staged, name, bytes);
  try { check(); }
  catch (error) { discardStagedAttachments(staged); throw error; }
  return [file];
});
