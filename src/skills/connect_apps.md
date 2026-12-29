# Set up app access

Find out what a bot can read, where to sign in and why a scheduled task might lack access.

## When to use

Use for setup, missing permissions or differences between chat and scheduled access. Reuse an existing connection when it supports the operation.

## Before starting

Identify the service, intended account, operation and whether it must work unattended. Ask for the minimum access the task needs. Never request credentials, client files, tokens, PINs or verification codes in chat.

## Procedure

1. For Google Workspace and other read-only connections, load the apps group and check apps_list. Pass the app id for supported actions and inputs. Use app_read only for a listed operation within the request.
2. For Microsoft 365, check graph_status in the graph group. When sign-in is requested, use graph_sign_in with the right cloud and let the user complete consent. Verify an authorized read with graph_request. A missing permission differs from a missing record.
3. Point to Apps & skills → Apps or Settings → Accounts and explain the missing permission. A shared connection can work in chat while scheduled reads are off.
4. For a website login, use the intended bot’s Browser in the desktop app. Let the user handle sign-in and certificate prompts there. Scheduled runs cannot wait for sign-in. Report the block and the step to take before the next run.

## Pitfalls

A website session, connected app and optional skill are independent. Never switch accounts, widen access or use another route to bypass a restriction. A successful listing confirms only the operations it shows.

## Report

Name the available operation, the check that succeeded and any next step the user controls.

## Verification

Separate connected, readable and usable unattended. Report a missing or incomplete read as a gap. Never call it an empty inbox or a successful scheduled run.
