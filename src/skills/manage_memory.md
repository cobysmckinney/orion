# Manage what a bot remembers

Keep a preference with the right bot or project, update it or ask the bot to forget it.

## When to use

Use when the user asks what this bot remembers, changes a standing preference or wants a fact forgotten. For an earlier conversation use history. For steps to follow use a skill.

## Before starting

Identify the bot and narrowest useful scope. Check whether the request applies just this time. For a specialist’s standing instructions use teach_bot. Only the user can edit Gizmo’s own standing instructions in Memory. Keep credentials, private paths and temporary task state out of memory.

## Procedure

1. Use memory_search. Check names, project and app. Clarify conflicting scopes and read the exact record before editing.
2. If the user asks to save or correct a durable fact, call memory_save with name, description, type and concise content. For “through Friday”, set valid_through to the last local day (YYYY-MM-DD), or none to remove it. Ask if unclear. Never infer expiry from age. Preserve scope and distinguish statements from inferences. Correct under the same name. Use replaces only to retire a different fact.
3. Use memory_delete only on the requested record. Check if an earlier fact became active. Avoid quoting deleted details.
4. Verify the result by searching the relevant scope. Replaced records remain available by exact name.

## Pitfalls

A memory cannot authorize future changes. Removing a memory leaves messages, other bots’ libraries and specialist notebooks in place. Never claim those copies were erased.

## Report

Say which bot and scope changed or what still needs clarification. For a review, summarize only the entries the user asked about.

## Verification

Confirm the active entry reflects the correction or that the forgotten fact is absent from active results. Report a failed or partial change plainly.
