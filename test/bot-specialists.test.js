import test from "node:test";
import assert from "node:assert/strict";
import { matchSpecialists } from "../src/bot-specialists.js";

const roles = [
  { id: "general", name: "Ash", prompt: "Help with requests I send here. Ask what I need before starting a task." },
  { id: "desk", name: "Mica", prompt: "Diagnose network connectivity, routers and Wi-Fi configuration." },
  { id: "meeting", name: "Cedar", prompt: "Manage the calendar, meeting rooms, appointments and available times." },
  { id: "orders", name: "Dune", prompt: "Track package shipments, shipping carriers and delivery schedules for our warehouse." },
  { id: "accounts", name: "Maple", prompt: "Review supplier invoices, match purchase orders and check payment terms." },
];
const match = (text, bots = roles) => matchSpecialists(text, bots, new AbortController().signal);

test("a specialist's role can match under an unrelated name, and the hint uses just the user's words", async () => {
  const message = "What are the payment terms for the supplier invoice?";
  const expected = [{ id: "accounts", topics: ["payment", "terms", "supplier"] }];
  assert.deepEqual(await match(message), expected);
  const renamed = roles.map(bot => ({ ...bot, name: "New name" }));
  assert.deepEqual(await match(message, renamed), expected);
  const reassigned = renamed.map(bot => ({ ...bot, prompt: "Compare airline fares." }));
  assert.deepEqual(await match(message, reassigned), []);
});

test("the local model recognizes a paraphrase without copying anything out of the matching role", async () => {
  assert.deepEqual(await match("How do I connect to wireless internet?"), [{ id: "desk", topics: [] }]);
  assert.deepEqual(await match("When will my parcel arrive?"), [{ id: "orders", topics: [] }]);
});

test("swapping only Cedar and Maple's public specialties moves the recommendation and keeps the user's words", async () => {
  const message = "What are the payment terms for the supplier invoice?";
  const invoices = "Supplier invoices and payment terms";
  const calendar = "Calendars and appointments";
  const cedar = roles.find(bot => bot.name === "Cedar");
  const maple = roles.find(bot => bot.name === "Maple");
  const roster = (first, second) => [{ ...cedar, specialty: first }, { ...maple, specialty: second }];
  const expected = id => [{ id, topics: ["payment", "terms", "supplier"] }];
  assert.deepEqual(await match(message, roster(calendar, invoices)), expected(maple.id));
  assert.deepEqual(await match(message, roster(invoices, calendar)), expected(cedar.id));
  assert.deepEqual(await match(message, roster(calendar, calendar)), []);
  assert.deepEqual(await match(message, roster(calendar, "  ")), expected(maple.id));
});

test("a public role also controls paraphrases and writer detection", async () => {
  const roles = [
    { id: "one", name: "Fern", prompt: "Write emails and reports.", specialty: "Network connectivity, routers and Wi-Fi configuration" },
    { id: "two", name: "Ash", prompt: "Diagnose network connectivity and routers.", specialty: "Writing and editing emails and reports" },
  ];
  assert.deepEqual(await match("How do I connect to wireless internet?", roles), [{ id: "one", topics: [] }]);
  assert.equal((await match("Write an email to Maya.", roles))[0]?.id, "two");
});

test("a question about a free time can find an unnamed calendar, without routing free products to it", async () => {
  const bots = [
    { id: "calendar", name: "Fern", prompt: "Manage the meeting calendar and look for scheduling conflicts." },
    { id: "travel", name: "Rowan", prompt: "Plan work trips and compare flights, hotels and train fares." },
  ];
  for (const text of ["Is Tuesday at noon free?", "Am I available at 2pm tomorrow?", "When are my next appointments?",
    "Is next Tuesday at 12 free?", "Is 3:30 p.m. available?", "Is 15:00 free?", "Is the 14th free?",
    "Am I still free tomorrow?", "Do I have free time next week?"]) {
    const [first] = await match(text, bots);
    assert.equal(first?.id, "calendar", text);
    assert.ok(first.topics.every(word => text.includes(word)));
  }
  for (const text of ["Is this app free?", "How do I free up space?", "Is parking on Sunday free?", "Is shipping on Monday free?"]) {
    assert.ok(!(await match(text, bots)).some(bot => bot.id === "calendar"), text);
  }
  assert.equal((await match("Are train tickets free on Tuesday?", bots))[0]?.id, "travel");
});

test("an inbox request prefers the mail specialist over a writer who happens to draft emails", async () => {
  const bots = [
    { id: "writer", name: "Rook", prompt: "Turn rough notes into clear emails and reports. Keep my tone and ask before sharing." },
    { id: "inbox", name: "Iris", prompt: "Review new mail, flag important messages and draft replies for me to check." },
  ];
  assert.equal((await match("Check my inbox for urgent messages.", bots))[0]?.id, "inbox");
  for (const text of ["Draft a professional email from these rough notes.", "Write an email to Maya.",
    "Draft an email.", "Can you help me write an email?", "Compose a thank-you note to our sponsor."]) {
    const matches = await match(text, bots);
    assert.equal(matches[0]?.id, "writer", text);
    assert.ok(matches[0].topics.every(topic => text.includes(topic)));
  }
  for (const text of ["Check my email.", "Find the draft email.", "Show my new mail."]) {
    assert.equal((await match(text, bots))[0]?.id, "inbox", text);
  }
});

test("a second role can cover another part of a request, but an identical role does not duplicate a suggestion", async () => {
  const sameJob = { ...roles.at(-1), id: "duplicate" };
  const matches = await match("Check the supplier invoice and the shipment delivery date.", [...roles, sameJob]);
  assert.deepEqual(new Map(matches.map(bot => [bot.id, bot.topics])), new Map([
    ["accounts", ["supplier", "invoice"]], ["orders", ["shipment", "delivery"]],
  ]));
});

test("a handle, a number, or everyday wording alone is not a specialty", async () => {
  for (const text of ["@Cedar", "4 + 2", "What time is it?", "Can you help me with a task?", "Tell me a joke.", "Hello!"]) {
    assert.deepEqual(await match(text), [], text);
  }
});

test("an ordinary action alone does not turn a reporting bot into a poetry specialist", async () => {
  const reporter = { id: "status", name: "Ash", prompt: "Write the weekly status report." };
  assert.deepEqual(await match("Write a poem about autumn.", [reporter]), []);
  assert.equal((await match("Write the weekly status report.", [reporter]))[0]?.id, "status");
});

test("a stopped request cannot return a recommendation", async () => {
  await assert.rejects(matchSpecialists("Check supplier invoices.", roles, AbortSignal.abort()), { name: "AbortError" });
});

test("combined jobs surface both current public owners despite swapped names and old missions", async () => {
  const items = [
    ["research", "Source research"], ["drafts", "Response drafts"],
    ["calendar", "Shared calendar"], ["tickets", "Urgent tickets"],
    ["statistics", "Weekly statistics"], ["briefing", "Executive briefing"],
    ["diagnostics", "Router diagnostics"], ["rollout", "Rollout sequence"],
    ["quotes", "Supplier quotes"], ["delivery", "Delivery fees"],
    ["contracts", "Contract clauses"], ["translation", "Japanese translation"],
  ];
  const bots = items.map(([id, label], i) => ({
    id, name: items[items.length - 1 - i][1], prompt: "Old role " + items[(i + 1) % items.length][1],
    specialty: "Operations", contributions: { [["inputs", "outputs", "checks"][i % 3]]: label, limits: "No calendar checks" },
  }));
  for (let i = 0; i < items.length; i += 2) {
    const text = "Check the " + items[i][1] + " and the " + items[i + 1][1] + ".";
    const expect = [items[i][0], items[i + 1][0]].sort();
    assert.deepEqual((await match(text, bots)).map(bot => bot.id).sort(), expect, text);
    assert.deepEqual((await match(text, bots.map(bot => ({ ...bot, name: "Maple" })))).map(bot => bot.id).sort(), expect, text);
  }
  const text = "Check the shared calendar.";
  const swap = bots.map((bot, i) => ({ ...bot, contributions: bots[i ^ 1].contributions }));
  assert.deepEqual((await match(text, swap)).map(bot => bot.id), ["tickets"]);
  swap[3].folderUnavailable = true;
  assert.deepEqual(await match(text, swap), []);
});
