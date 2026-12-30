// Both writers need the same compact representation and byte limit.
// A handoff is optional. Never lose a conversation that fits without it.
export function sessionText(payload, maxBytes) {
  const text = JSON.stringify(payload);
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  if (payload.botHandoff) {
    const { botHandoff, ...conversation } = payload;
    return sessionText(conversation, maxBytes);
  }
  throw new Error(`Session exceeds ${maxBytes} byte limit. Start /new or reduce context.`);
}
