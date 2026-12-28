# Gizmo desktop design

Run these commands from the checkout after installing the project dependencies.

```sh
npm run build:site
npm run design:review
```

Open the **Gizmo.html** path printed at the end. Each run writes a new file in a temporary folder. Copy it elsewhere if you want to keep it. It opens offline with no server or installed app.

Use the screen selector or the left and right arrows to step through the bot workspace, Settings, scheduled reports, collaboration, the browser and pending approvals. Switch themes and zoom in to inspect details. When zoomed, the arrow keys pan the focused image. Append a fragment such as `#reports`, `#appearance`, `#color`, `#working`, `#bookmarks` or `#review` to open a specific example.

Run `npm run design:review -- --check` to exercise the same controls and check that each scene opens without writing images or a gallery. The Windows smoke tests run this check in CI.

The gallery shows snapshots of the real renderer with the original animated SVG avatars. The controls inside each snapshot are illustrative. Run `npm run test:a11y` to exercise the live controls. Both commands load the built demo in an isolated, offline window using sample profiles and events. They never open a personal profile, read an account or take a screenshot of your desktop.

- [Gizmo app icon](orion.svg)
- [Original Gizmo logo](orion.png)
- [Tool and feature review](orion-tool-review.md)

## Account marks

The app directory bundles local SVG elements in [AppMarks.jsx](../src/desktop/renderer/AppMarks.jsx). Better Stack, Calendly, HubSpot, Render, Toggl Track and Webflow use [Simple Icons](https://github.com/simple-icons/simple-icons) via `@iconify-json/simple-icons` 1.2.107. The Raindrop.io row uses a custom cloud. [Readwise](https://readwise.io/read), [Tanium](https://www.tanium.com/_assets/favicon.svg) and [Workflowy](https://workflowy.com/media/home/images/workflowy-logo.svg) use the marks from their respective sites. The other marks come from [SVG Logos](https://github.com/gilbarbara/logos) via `@iconify-json/logos` 1.2.21. Both icon collections are distributed under CC0. The marks identify third-party services and belong to their respective owners.
