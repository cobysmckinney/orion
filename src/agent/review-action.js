// One host-validated proposal. No old messages or tool arguments are played
// back, no model is asked to guess what to do, and dispatch still requires
// the normal approval UI, feature gates and a durable pre-dispatch receipt.
import { lstatSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { consumeProposal } from '../review-proposals.js';
import { makeDirectoryTool } from '../file-tools.js';
import { editFileTool } from '../tools.js';
import { toolResultState } from '../tool-results.js';
import { fileRevision, fileRevisionOnDisk } from '../file-writes.js';

const messages = {
  completed: 'Created the folder and checked that it exists.',
  denied: 'You declined this action. Nothing ran. This proposal will not be offered again.',
  blocked: 'The action did not run. Check the task, destination and permissions before making a new request.',
  failed: 'Creation failed. Check the destination before making a new request.',
  uncertain: 'I could not confirm what happened. Check the destination before doing anything else.',
};

const stepMessages = {
  completed: 'Done. The step ran and reported no error.',
  denied: 'You declined this step. Nothing ran. The task won’t ask for it again until you change its instructions.',
  blocked: 'The step did not run. Check the task and its permissions before trying again.',
  failed: 'The step ran and reported an error. Check the result above.',
  uncertain: 'I could not confirm what happened. Check the result before running this step again.',
};

export async function startReviewAction(ctx, request) {
  if (request?.step) return startStep(ctx, request);
  const folder = request?.text === null;
  const name = folder ? 'make_directory' : 'edit_file';
  if (!consumeProposal(request) || ctx.closed || ctx.operation || !ctx.ready || ctx.openTask || ctx.isHeadless() ||
      typeof ctx.ui.confirmTool !== 'function' || ctx.combinedToolRegistry[name] !== (folder ? makeDirectoryTool : editFileTool)) {
    throw new Error('Open an idle chat with the task’s bot before reviewing this step.');
  }
  const args = { path: request.target, ...(!folder && { old_str: '', new_str: request.text }) };
  const tool = { id: randomUUID(), name, args };
  if (!request.stillValid(tool)) {
    ctx.ui.message('SYSTEM', messages.blocked);
    return 'blocked';
  }
  let state = 'uncertain';
  await ctx.startRequest({ kind: 'review', state: folder ? 'Reviewing folder creation' : 'Reviewing a new note', taskTurn: true, checkpointAfter: true,
    async run(current) {
      current.review = request;
      current.reviewTool = tool;
      const kind = folder ? 'folder' : 'text note';
      await ctx.runTurn('Review the proposed ' + kind + ' from the scheduled task. Ask before creating it.', current,
        { attachments: [], attachmentText: '', accepted() {} });
      state = current.reviewState ?? 'uncertain';
    },
  });
  return state;
}

// The very call a scheduled run skipped (src/skipped-steps.js), sent through
// the ordinary dispatch once the user asked for it.
async function startStep(ctx, request) {
  const { name, args } = request.step;
  if (!ctx.ready || ctx.closed || ctx.operation || ctx.openTask || ctx.isHeadless() || typeof ctx.ui.confirmTool !== 'function' ||
      !consumeProposal(request)) throw new Error('Open an idle chat with the task’s bot before approving this step.');
  const tool = { id: randomUUID(), name, args: structuredClone(args) };
  if (!request.stillValid(tool)) {
    ctx.ui.message('SYSTEM', stepMessages.blocked);
    return 'blocked';
  }
  let state = 'uncertain';
  await ctx.startRequest({ kind: 'review', state: 'Reviewing a skipped step', taskTurn: true, checkpointAfter: true,
    async run(current) {
      current.review = request;
      current.reviewTool = tool;
      await ctx.runTurn('Approve the step the scheduled task skipped.', current, { attachments: [], attachmentText: '', accepted() {} });
      state = current.reviewState ?? 'uncertain';
    },
  });
  return state;
}

function stepDisposition(result, tool) {
  if (result?.approval_status === 'denied') return 'denied';
  return { submitted: 'completed', not_executed: 'blocked', failed: 'failed' }[toolResultState(result, tool)] ?? 'uncertain';
}

function disposition(result, { target, text }, evidence) {
  if (result?.approval_status === 'denied') return 'denied';
  if (result?.not_executed || result?.denied) return 'blocked';
  if (result?.error && !result.cancelled && !result.outcome_unknown) return 'failed';
  try {
    if (result?.path !== target) return 'uncertain';
    const stats = lstatSync(target);
    if (text === null && result.action === 'directory_created' && stats.isDirectory()) return 'completed';
    if (text !== null && result.action === 'file_created' && stats.isFile() && stats.nlink === 1 && stats.size === Buffer.byteLength(text)) {
      const revision = fileRevisionOnDisk(target, stats);
      if (revision !== fileRevision(text)) return 'uncertain';
      evidence.observe('file_info', { path: target }, { revision });
      return 'completed';
    }
  } catch { /* A successful submission alone cannot confirm what remains. */ }
  return 'uncertain';
}

export async function dispatchReviewAction(ctx, turn) {
  const { current } = turn;
  // Engine bookkeeping uses a private result slot. The checkpoint and the
  // conversation hold the actual user decision and task evidence, never a
  // fabricated assistant tool call or an orphaned native result.
  let result;
  await ctx.runToolCalls({ ...turn, history: [], checkpointTools: () => ctx.checkpointAsync(),
    onToolOutcome(tool, value) {
      if (tool !== current.reviewTool) return;
      result = value;
    },
  }, [current.reviewTool]);
  if (!ctx.isCurrent(current)) return;
  if (current.review.step) {
    current.reviewState = result ? stepDisposition(result, current.reviewTool) : 'uncertain';
    const content = stepMessages[current.reviewState];
    turn.history.push({ role: 'assistant', content });
    ctx.ui.message('GIZMO', content);
    ctx.ui.follow();
    return;
  }
  current.reviewState = disposition(result, current.review, turn.taskEvidence);
  const verified = current.reviewState === 'completed';
  const receipt = turn.replyRecord?.actions.at(-1);
  if (receipt && verified) {
    receipt.state = 'verified';
    receipt.verifiedAt = new Date().toISOString();
  } else if (receipt && current.reviewState === 'uncertain') receipt.state = 'unknown';
  const content = verified && current.review.text !== null ? 'Created the text note and checked its contents.' : messages[current.reviewState];
  turn.history.push({ role: 'assistant', content });
  ctx.ui.message('GIZMO', content);
  ctx.ui.follow();
}
