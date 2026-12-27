The background scheduler now handles a stop request during its first check.
It gives an interrupted task time to record its result and releases both
scheduler locks before exiting.
