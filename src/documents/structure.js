// The check of a changed part: its XML declaration and every element,
// attribute and text in it must be as before, except what the edit names.
// The part as it was is read with rules that say what the edit was meant to
// do to it, the part as written is read as it is, and the two must come to
// the same. The rules are written from what was asked, never from the text
// the editor spliced in, so a mistake there does not pass. A digest, because
// a sheet can hold millions of elements.
import { createHash } from "node:crypto";
import { walkXml } from "./xml-edit.js";

const FLUSH_AT = 4_096;

// Takes elements in document order. Names are as written: the namespace
// declarations they depend on are attributes, and so compared too.
class Outline {
  #hash = createHash("sha256");
  #tokens = [];
  #text = "";
  #recording = null;

  #add(token) {
    this.#tokens.push(token);
    this.#recording?.push(token);
    if (this.#tokens.length >= FLUSH_AT) this.#flush();
  }
  #flush() {
    this.#hash.update(`${this.#tokens.join("\n")}\n`);
    this.#tokens = [];
  }
  // What stands before the root element: the XML declaration above all.
  prolog(text) { this.#add(JSON.stringify([text])); }
  #endText() {
    if (this.#text) this.#add(JSON.stringify(this.#text));
    this.#text = "";
  }
  open(name, attributes = []) {
    this.#endText();
    this.#add(`<${name} ${JSON.stringify([...attributes].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))}`);
  }
  text(value) { this.#text += value; }
  close() { this.#endText(); this.#add(">"); }
  element(name, attributes, inside) { this.open(name, attributes); inside?.(); this.close(); }

  // What one element comes to, kept to be repeated elsewhere (repeat).
  record(into) { this.#endText(); this.#recording = into; }
  repeat(tokens) {
    for (const token of tokens) {
      // Text runs on into the text around it.
      if (token.startsWith('"')) this.#text += JSON.parse(token);
      else { this.#endText(); this.#add(token); }
    }
  }
  digest() { this.#endText(); this.#flush(); return this.#hash.digest("hex"); }
}

// The digest of a part's text. rules.open(element, outline) is asked about
// each element, { name, start, parent, attributes (a Map it may change) },
// after what it wrote itself, and may return { drop: true } to leave the
// element out, inside() and beforeEnd() to write just after its opening tag
// and just before its closing tag, and record: a list for its tokens.
// rules.closed(end, outline) follows an element that ends at `end`.
export function structureOf(xml, { check, label }, rules = {}) {
  const outline = new Outline();
  walkXml(xml, {
    open(tag, span, stack) {
      const parent = stack.at(-1);
      if (parent?.dropped) return { dropped: true };
      if (!parent) outline.prolog(xml.slice(0, span.start));
      const element = { name: tag.name, start: span.start, parent: parent?.element ?? null,
        attributes: new Map(Object.values(tag.attributes).map(({ name, value }) => [name, value])) };
      const plan = rules.open?.(element, outline) ?? {};
      if (plan.drop) return { dropped: true };
      if (plan.record) outline.record(plan.record);
      outline.open(element.name, element.attributes);
      plan.inside?.();
      return { element, plan };
    },
    text(value, frame) { if (!frame.dropped) outline.text(value); },
    close(frame, span) {
      if (!frame.dropped) {
        frame.plan.beforeEnd?.();
        outline.close();
        if (frame.plan.record) outline.record(null);
      }
      rules.closed?.(span.end, outline);
    },
  }, check, label);
  return outline.digest();
}

// Whether the changed parts of a package are what an edit was meant to make
// of them. expected: part name -> rules, or null for a part that went (which
// verifyUnchanged, src/documents/package-edit.js, checks). rules.verify(after)
// is a further check of its own.
export function asExpected(before, after, expected) {
  return [...expected].every(([part, rules]) => rules === null ||
    (structureOf(before.read(part), before, rules) === structureOf(after.read(part), after) && (rules.verify?.(after) ?? true)));
}
