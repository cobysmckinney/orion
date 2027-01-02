# Have Gizmo use a website

Gizmo has its own browser, built into the desktop app. It works on websites there, never in your own browser, and you can watch every step.

## Ask

Tell Gizmo which site to use and what to do there.

```
On the supplier portal, download last month's invoices and list their totals.
```

Open **Browser** in the bot’s header to watch it work. You can also go to a site yourself and choose **Ask about this page**. Gizmo adds the tab number to your draft. Finish the request and send it when you’re ready.

## Take over

Use **Take over** below a page to pause the bot. Choose **Hand back** when you’re ready. You can leave a note about what you did.

For a sign-in, one-time code or CAPTCHA, the bot waits until you choose **Done, continue** or **I can’t do this**. If you’re on a different tab, a banner takes you back to the request.

A site that asks for a smart card or another client certificate waits for you to choose it in the Browser panel. Gizmo never chooses one for you, and the card's PIN is asked by the operating system, not by Gizmo.

A site or network proxy can also ask for a name and password through the browser. Type them in the Browser panel, never in the chat. Bots don't see them. On Windows you can list work sites that [sign you in with your Windows account](../desktop.md#sign-in-prompts-and-windows-sign-in).

## Teach a browser skill

Open the site in the browser of the bot that should learn the skill. Choose **Take over to teach** (or **Take over** if the bot is working), then **Start teaching**.

As you work through the page, describe each action and choose **Confirm step** or press Enter. The field is then ready for the next step. Teaching keeps only the descriptions you confirm. It does not record clicks, keystrokes, page contents or screenshots.

- For a weekly export, add an **Action** such as “Choose Weekly activity”.
- Choose **Input name** and enter `report_week`. Leave out the actual week and any private details.
- Add a **Check** such as “The displayed period matches the requested week”.
- If the site asks you to sign in, confirm a **Sign-in pause**. Sign in on the site, then choose **Resume teaching**. The step just tells the bot to wait for you.

Choose **Stop and review** to change the steps, reorder them or add checks. **Preview instructions** shows the complete skill before **Save skill** adds it to this bot’s library. Use a new name for each skill.

**Discard** drops the draft and leaves you in control. Closing the tab or handing it back also drops an unsaved draft. No steps go into a hand-back note.

After saving, **Try it** starts a separate task with the usual approvals. You keep control of the original tab.

## Sign in for this bot

Select the bot that will use the site, then open **Browser** and sign in yourself. The bot can work with pages in that account while the sign-in lasts. Its scheduled tasks use the same sign-in, with fresh tabs that close at the end of each run.

New specialists have separate browser profiles. Select the bot’s name at the top of the browser to check which sign-ins it uses. **Folder and browser profile** lets specialists switch to shared sign-ins and history. Signing out or clearing data affects every bot using that profile. Bookmarks are shared across profiles.

Each profile belongs to a bot, not to a site. For a sensitive site, such as a bank, use a separate bot and sign in only there. The same menu has **Clear website sign-ins when Gizmo quits**, which is off at first. Gizmo does not encrypt cookies: a program running as you could copy them. See [how website sign-ins are stored](../tools.md#how-website-sign-ins-are-stored).

## Good to know

- Each bot sees its own tabs. Switching bots switches the tabs in the panel.
- Gizmo never reads stored cookies, site data or the contents of password fields. It can read the pages you open for the bot.
- Leave the desktop app running for website tasks. A scheduled run that needs you to sign in will report the blocked step.

The reference is in [Desktop app](../desktop.md#gizmos-browser).
