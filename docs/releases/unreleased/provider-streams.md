Gizmo now recognizes progress while Claude Code or Codex is thinking, even
before text appears. It keeps separate Codex messages from running together
and changing a tool request. It explains when the conversation is too long,
when Claude declines a request and when Claude runs out of room to finish
a reply. With load balancing on, Gizmo temporarily skips a provider that
starts a reply and then stalls.
