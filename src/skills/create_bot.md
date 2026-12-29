# Create a specialist

Set up a bot for a job you do often, with its own instructions, folder and browser.

## When to use

Use when the user wants a new, lasting specialist in Gizmo. A one-off question, a reusable procedure or another task for an existing bot can stay with the current bot.

## Before starting

Agree on the role. Reuse the details the user gave. If they asked for a design or a draft, return proposed instructions only. Creating a bot needs an interactive chat.

## Procedure

1. Load the bots group if needed. Check bot_list for an existing specialist with the same job or name. Use bot_get to resolve a likely match. If the choice matters, ask whether to reuse it or create a distinct bot.
2. Write a short mission in the user’s terms. Include the inputs, desired result, what the bot may change and when to stop for review. Make it usable without this conversation. Leave out credentials and one-time details.
3. Call bot_create with name, mission and specialty. Summarize the agreed role in a short phrase such as “Supplier quotes and order tracking”. All bots see this specialty. Leave out private details, instructions and account names. Include schedule only for an agreed schedule for the whole mission. Check for bot_created and keep the returned id.
4. Read that id with bot_get. Check the name, mission, working folder, browser profile and timing. After an uncertain result, check bot_list before considering another creation.

## Pitfalls

A new specialist starts with its own files area, browser profile, personal skills and memory. Connections may be shared. Website sign-ins in a separate profile need the user in that bot’s Browser. Never promise account isolation or copy a sign-in.

## Report

Name the bot, its job and when it runs. Give one first message to try and flag any setup still needed.

## Verification

Distinguish a proposed mission, a saved bot and a completed run. Creating a specialist alone does not run it.
