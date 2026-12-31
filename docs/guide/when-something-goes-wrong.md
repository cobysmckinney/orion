# When something goes wrong

Most problems are a task that went the wrong way, a model service that does not answer, or a website that changed. Here is what to try, in order.

## A task goes the wrong way

- Tell Gizmo while it works: a message sent during a task is a correction it applies before its next step.
- **Stop** in the bot's header ends the task. Stopping does not undo a step that already ran; ask Gizmo to check what it did, or see [Undo something](undo-something.md).

## A request failed

When a reply ends with an error, **Try again** repeats the request. If it keeps failing:

- Open Settings, AI model and check the connection: the service may be down, the key may have changed, or a usage limit may have been reached. When a service reports a usage limit, Gizmo pauses it until the limit resets and uses another one you have connected.
- Select the bot’s name above the conversation, then select the current model to try another one.

## A website does not work

Open the Browser panel and look at the page: it may want a sign-in, a code or a cookie banner closed. Do it, then tell Gizmo to carry on. See [Have Gizmo use a website](use-a-website.md).

## Gizmo closed or a part of the window failed

Gizmo starts again where it was, and says so once. A part of the window that hit an error shows **Reload view**; the rest keeps working.

## Report a bug or suggest a feature

Ask in chat, for example, “File a Gizmo bug. After I switch bots and restart Gizmo, saved chats are missing every time.” For a feature, try “Request a way to search chat history across bots so I can find things faster.”

Gizmo shows you the full title and body of a **public GitHub issue**. Review it and choose **Allow once** to post it through Gizmo’s GitHub App. You don’t need a GitHub account. Choose **Don’t allow** to stop, then tell Gizmo what to change. Every submission needs a new approval.

If something important is missing, such as how often a bug happens, Gizmo may ask you first. The more you can say about when it happens and what you tried, the easier it is to fix.

Gizmo builds the report from fixed choices and its release number. It can describe steps, symptoms and expected results without copying anything from your chat, files or logs. To a bug it adds a few technical facts, such as “Windows 11”, the kind of model connection and which of Gizmo’s own tools recently failed and how. They never include your name, file names, addresses, error messages or times. You see them in the preview. To file without them, choose **Don’t allow** and tell Gizmo to leave them out.

If the choices don’t fit, Gizmo should explain what it can’t describe. Keep sensitive information and security vulnerabilities out of public reports.

Gizmo returns a link to the new issue or to a matching recent report. If the shared submission limit is reached, Gizmo shows how long to wait before asking again. It won’t retry on its own. If Gizmo loses the reply, check the issue list before asking it to try again.

## Debug packs

When something fails, Gizmo saves a debug pack on this computer with the error, recent events and what was running. It leaves out your conversations, page content, keys, passwords and what tools were asked to do. Open **⋯ → Run details** in the chat header to copy or open a pack. You decide whether to share it.

The reference is in [Troubleshooting](../troubleshooting.md).
