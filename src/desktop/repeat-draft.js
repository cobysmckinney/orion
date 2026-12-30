import { containsSecret } from '../learning/redact.js';
import { sentMessageParts } from './renderer/composer-input.js';

// Older messages can include a saved attachment description and inline
// contents. New messages distinguish a typed paperclip from a real file.
export function repeatDraft(request) {
  const names = request?.attachmentNames;
  const recorded = Array.isArray(names);
  const sent = typeof request?.text === 'string' ? request.text : '';
  const text = recorded ? sentMessageParts(sent, names, request.prompt).prompt : sent;
  const at = text.search(recorded ? /(?:^|[\r\n])[ \t]*ATTACHED FILES \(copies saved by / : /(?:^|[\r\n])[ \t]*(?:📎|ATTACHED FILES \(copies saved by )/u);
  const attached = at >= 0 || (recorded && names.length > 0) || request?.attached === true;
  const original = (at < 0 ? text : text.slice(0, at)).trim();
  const privateText = original.length > 1000 || containsSecret(original) ||
    /(?:https?:\/\/\S+[?#@]\S+|\b(?:approv(?:e|ed|al|als)|authori[sz](?:e|ed|ation)|consent|permission|go ahead|without asking|you (?:may|can) (?:send|publish|delete|share))\b)/i.test(original) ||
    /\b(?:confidential|sensitive|access token|private (?:key|document|report|data)|pass(?:word|phrase|code)|credit card|bank account|social security|medical record)\b/i.test(original) ||
    /(?:^|\n)\s*(?:[>|]|~{3}|\x60{3}|(?:begin |pasted )?(?:document|file|transcript|email|report) (?:body|content|text)|\S+\t\S+\t)/i.test(original) ||
    /[^\s<>]+@[^\s<>]+\.[a-z]{2,}|\b\d[\d .()-]{7,}\d\b/i.test(original);
  const instructions = privateText ? '' : original;
  const needsContext = !instructions || attached || /\b(?:this|that|these|those|attached|above|previous|earlier|same as|it|them)\b/i.test(instructions);
  return { instructions, name: instructions.split(/\r?\n/)[0].slice(0, 64).toWellFormed(), needsContext, attached };
}
