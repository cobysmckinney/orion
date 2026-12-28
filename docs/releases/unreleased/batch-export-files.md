CSV batch exports now show when an approval would replace a file. Gizmo
preserves edits made during approval, checks for protected destinations,
and finishes writing the new results before replacing the old file.
Checking large documents before replacement also uses less memory.
