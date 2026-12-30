If a shell command ends without a reliable exit code, Gizmo now marks its
outcome as unknown and blocks an identical retry until it checks what changed.
