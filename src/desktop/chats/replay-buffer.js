// A chat's replay buffer (src/desktop/chats.js): the events that rebuild its
// view after a switch or a renderer reload. Independent of Electron.
import { sourceChars } from "../../task-sources.js";
import { appendTail } from "../step-progress.js";
import { MAX_ARTIFACTS, MAX_INPUT_FILES, mergeFileViews } from "../../file-lists.js";

// Replay buffer per chat: enough to rebuild the view after a switch or a
// renderer reload, bounded so a long-running chat cannot grow without limit.
export const REPLAY_LIMITS = Object.freeze({ events: 5000, chars: 3_000_000 });
// One-off view nudges that must not repeat when a chat is shown again. A side
// answer (/btw) is not part of the conversation, so it is not replayed either.
const TRANSIENT_EVENTS = new Set(["restore-input", "focus", "follow", "activity-visible", "side", "open-help", "open-schedule"]);
export const isTransientEvent = event => TRANSIENT_EVENTS.has(event.type);

// Rough size of an event for the replay budget.
const receiptSize = item => item.receipt ? JSON.stringify(item.receipt).length : 0;
const filesSize = item => item.files ? JSON.stringify(item.files).length : 0;
// Charge both the display text and any separate prompt and filenames
// against the history batch and replay limits.
export function messageChars(entry) {
  return entry.text.length + sourceChars(entry.sources) + receiptSize(entry) + filesSize(entry) +
    (entry.prompt?.length ?? 0) + (entry.attachmentNames?.length ? JSON.stringify(entry.attachmentNames).length : 0);
}
export const entrySize = entry => messageChars(entry) + 64;
function eventSize(event) {
  if (event.type === "history") return event.entries.reduce((sum, row) => sum + entrySize(row), 0);
  if (event.type === "append") return event.text.length;
  if (event.type === "message") return entrySize(event.entry);
  if (event.type === "step-finish") return String(event.detail ?? "").length + String(event.summary ?? "").length + (event.source ? sourceChars([event.source]) : 0) + 64;
  if (event.type === "step-start") return String(event.target ?? "").length + 128;
  return 128 + receiptSize(event) + filesSize(event) + (event.quote ? JSON.stringify(event.quote).length : 0) + (typeof event.text === "string" ? event.text.length : 0);
}

// What the events trimmed from a replay buffer left in effect, so a trimmed
// snapshot still starts from the chat's real state: the latest of each state
// event (the command list and meta are sent once, at start), the start of a
// run whose end was not trimmed, its steps still running, a prompt still
// open and a follow-up still queued. Bounded: one event per kind and at most
// MAX_CARRIED_STEPS running steps.
const STATE_EVENTS = new Set(["initialize", "meta", "state", "plan", "usage", "reasoning-visible", "continuation", "context-window"]);
export const MAX_CARRIED_STEPS = 64;
function createCarriedState(live) {
  const kept = new Map();
  const stepKeys = () => [...kept.keys()].filter((key) => key.startsWith("step:"));
  const forget = (keys) => { for (const key of keys) kept.delete(key); };
  const forgetStep = id => forget([`step:${id}`, `helper:${id}`]);
  return {
    // An event left the buffer: it may replace or end what is kept.
    trimmed(event) {
      switch (event.type) {
        // Trimming a reply must not change this conversation's Files
        // count on a renderer reload. Carry the lists, never old cards
        // or a request to open the panel.
        case "artifact": {
          kept.set("artifact:" + event.artifact.id, { ...event, show: false, card: false });
          const ids = [...kept.keys()].filter(key => key.startsWith("artifact:"));
          if (ids.length > MAX_ARTIFACTS) kept.delete(ids[0]);
          break;
        }
        case "conversation-files": kept.set(event.type, event); break;
        case "turn-files": {
          const files = mergeFileViews(kept.get("conversation-files")?.files ?? [], event.files);
          kept.set("conversation-files", { ...event, type: "conversation-files", files });
          break;
        }
        case "incoming-files": {
          const files = [...(kept.get(event.type)?.files ?? []), ...event.files].slice(-MAX_INPUT_FILES);
          kept.set(event.type, { ...event, files });
          break;
        }
        case "run-start": case "prompt": kept.set(event.type, event); break;
        case "dismiss-prompt": if (kept.get("prompt")?.id === event.id) kept.delete("prompt"); break;
        case "follow-up":
          if (event.status === "queued") kept.set(event.type, event);
          else if (event.status === "applied" || !kept.get(event.type)?.next) kept.delete(event.type);
          break;
        case "step-start":
          kept.set(`step:${event.id}`, event);
          for (const key of stepKeys().slice(0, -MAX_CARRIED_STEPS)) {
            live.delete(kept.get(key).id);
            forgetStep(kept.get(key).id);
          }
          break;
        case "step-helper":
          if (kept.has(`step:${event.id}`)) kept.set(`helper:${event.id}`, event);
          break;
        case "step-finish": forgetStep(event.id); break;
        case "finished":
          // A quota pause can keep an unread follow-up for automatic
          // continuation. A note for the next message outlives this run.
          kept.delete("run-start");
          for (const key of stepKeys()) forgetStep(kept.get(key).id);
          if (event.outcome !== "Paused" && !kept.get("follow-up")?.next) kept.delete("follow-up");
          break;
        default: if (STATE_EVENTS.has(event.type)) kept.set(event.type, event);
      }
    },
    // The conversation was replaced: only the command list still applies.
    reset() { forget([...kept.keys()].filter((key) => key !== "initialize")); },
    // Oldest first; every one is older than the events still in the buffer.
    events: () => [...kept.values()].sort((a, b) => a.seq - b.seq),
  };
}

// A running step's live output is kept apart from the event list, as one
// bounded tail per step, so a chatty command cannot push the conversation
// out of the replay budget. It is dropped when the step finishes.
export function createReplayBuffer(limits = REPLAY_LIMITS) {
  let events = [], chars = 0, count = 0, toolHistory = 0, truncated = false;
  const live = new Map();
  const carried = createCarriedState(live);
  const overBudget = () => count > 1 && (count > limits.events || chars > limits.chars);
  // Saved tool results and model notes go to Activity. Evict those first,
  // in one pass over the restored rows, keeping the live IPC batches intact.
  const isDetail = entry => entry.role === "TOOL HISTORY";
  function keepRow(entry) {
    if (!isDetail(entry) || !overBudget()) return true;
    chars -= entrySize(entry);
    count--;
    toolHistory--;
    return false;
  }
  function dropDetails() {
    const kept = [];
    for (const event of events) {
      if (!toolHistory || !overBudget()) kept.push(event);
      else if (event.type === "history") {
        const entries = event.entries.filter(keepRow);
        if (entries.length) kept.push({ ...event, entries });
      } else if (event.type !== "message" || keepRow(event.entry)) kept.push(event);
    }
    events = kept;
  }
  const dropOldest = () => {
    const event = events[0];
    truncated = true;
    if (event.type === "history") {
      // Charge every restored row against both limits. Trim only as many
      // as necessary, without changing the event already sent to the view.
      let cut = 0;
      while (cut < event.entries.length && overBudget()) {
        chars -= entrySize(event.entries[cut++]);
        count--;
      }
      if (cut === event.entries.length) events.shift();
      else events[0] = { ...event, entries: event.entries.slice(cut) };
      return;
    }
    events.shift();
    count--;
    chars -= eventSize(event);
    carried.trimmed(event);
  };
  return {
    push(event) {
      // Attachment results settle a request from a specific snapshot.
      // Unlike view hints, they still matter across a conversation reset.
      if (isTransientEvent(event) || event.type === "attachment-result") return;
      // Only retain output while its step is still part of the snapshot.
      if (event.type === "step-start") live.set(event.id, null);
      if (event.type === "step-progress") {
        if (!live.has(event.id)) return;
        live.set(event.id, { ...event, text: appendTail(live.get(event.id)?.text ?? "", event.text) });
        return;
      }
      if (event.type === "step-finish") live.delete(event.id);
      if (event.type === "finished") live.clear();
      if (event.type === "reset") {
        // The command list is sent once, when the chat starts. A /resume
        // right after must not lose it for a view that hydrates later.
        events = events.filter((earlier) => earlier.type === "initialize").slice(-1);
        count = events.length;
        toolHistory = 0;
        carried.reset();
        chars = events.reduce((sum, earlier) => sum + eventSize(earlier), 0);
        truncated = false;
        live.clear();
      }
      const last = events.at(-1);
      // Consecutive streamed text for one entry is stored as one event.
      if (event.type === "append" && last?.type === "append" && last.id === event.id) {
        events[events.length - 1] = { ...last, text: last.text + event.text, seq: event.seq };
      } else {
        events.push(event);
        if (event.type === "history") {
          count += event.entries.length;
          for (const entry of event.entries) if (isDetail(entry)) toolHistory++;
        } else {
          count++;
          if (event.type === "message" && isDetail(event.entry)) toolHistory++;
        }
      }
      chars += eventSize(event);
      if (toolHistory && overBudget()) dropDetails();
      while (overBudget()) dropOldest();
    },
    view() {
      const tails = [...live.values()].filter(Boolean);
      return { events: [...carried.events(), ...events, ...tails], truncated };
    },
  };
}
