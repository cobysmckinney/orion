Stopping a browser step now ends waits for busy pages and reloading tabs.
Closing a tab also ends waits for a download or a stalled reload. If Orion
asks you to take over a tab, another request to show that tab can no longer
leave the first request waiting indefinitely.

When two Orion windows reopen after a crash, only one takes over the
browser profile. This keeps new sign-ins in the window that can save them.
