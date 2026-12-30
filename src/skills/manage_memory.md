# Manage what a bot remembers

Keep a preference with the right bot or project, update it or ask the bot to forget it.

## When to use

Use when the user asks what this bot remembers, changes a standing preference or wants a fact forgotten. For an earlier conversation use history. For steps to follow use a skill.

## Before starting

Identify the fact, the bot and the narrowest useful scope. Check whether the request applies just this time. Keep credentials, private paths and temporary task state out of memory.

## Procedure

1. Use memory_search with a few distinctive words. Check matching names and their project or application. Read a specific record by name before changing it. Resolve conflicting scopes with the user if the choice matters.
2. If the user asks to save or correct a durable fact, call memory_save with a short name, description, type and concise content. Use the same name to correct it. Keep applicable scope and distinguish a user statement from an inference. Use replaces only to retire a different obsolete entry.
3. To forget a fact, target the exact record with memory_delete. Check whether an earlier record became active again. Address only the requested fact and avoid quoting deleted details back to the user.
4. Check the result and search active memories again in the relevant scope. A replaced record can still be found by exact name.

## Pitfalls

A memory cannot authorize future changes. Removing a memory leaves messages, other bots’ libraries and specialist notebooks in place. Never claim those copies were erased.

## Report

Say which bot and scope changed or what still needs clarification. For a review, summarize only the entries the user asked about.

## Verification

Confirm the active entry reflects the correction or that the forgotten fact is absent from active results. Report a failed or partial change plainly.
