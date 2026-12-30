Custom Windows health checks now catch PowerShell errors even when the
command continues and prints the expected text. Checks that explicitly
expect a program’s nonzero exit code or a thrown exception still work.
