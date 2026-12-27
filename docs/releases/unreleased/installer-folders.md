Installation stops if another program adds files to the destination while
Gizmo downloads. Updates preserve per-user folder permissions on Windows.
Machine updates leave your personal update record alone.
If Windows holds an update lock file open after a download, Gizmo retries
cleanup so the next update can start without restarting Gizmo.
On macOS and Linux, a failed or incomplete Node.js version check stops
the installer before any download and explains which version to install.
