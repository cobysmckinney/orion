import { serveJobs } from "../worker-queue.js";
import { compare, findings, readChecklist, summary } from "./checklist.js";
import { exportBytes } from "./export.js";
import { planUpdate, updatedBytes } from "./update.js";

const JOBS = {
  read: ({ path }, check) => summary(readChecklist(path, { check })),
  findings: ({ path, args }, check) => findings(readChecklist(path, { expected: args.source_sha256, check }), args),
  compare: ({ path, after, args }, check) => compare(readChecklist(path, { check }), readChecklist(after, { check }), args),
  // Only what an approval shows; the file is built again to be saved.
  review({ path, expected, args }, check) {
    const checklist = readChecklist(path, { expected, check });
    const plan = planUpdate(checklist, args.changes);
    updatedBytes(checklist, plan, check);
    return { review: plan.review, sha256: checklist.sha256 };
  },
  update({ path, expected, args }, check) {
    const checklist = readChecklist(path, { expected, check });
    return { bytes: updatedBytes(checklist, planUpdate(checklist, args.changes), check) };
  },
  export: ({ path, args, format }, check) => exportBytes(readChecklist(path, { check }), args, format, check),
};

serveJobs(({ job, ...input }, check) => JOBS[job](input, check));
