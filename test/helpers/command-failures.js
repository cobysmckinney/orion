// The same completed calls in the desktop detail and both terminal views.
export const commandFailures = [
  {
    name: "a nonzero exit with only stdout",
    tool: { name: "run_shell", args: {} },
    result: { exit_code: 7, stdout: "building\n".repeat(800) + "Undefined reference to generateReport", stderr: "" },
    expected: ["Exit 7", "Undefined reference to generateReport"],
  },
  {
    name: "a timeout with both streams and a partial file",
    tool: { name: "run_shell", args: {} },
    result: {
      error: "Command timed out.", timed_out: true, exit_code: null,
      stdout: "🚀".repeat(5_000) + "Last completed step", stderr: "⏳".repeat(5_000) + "Resource still busy",
      full_output_path: "/fixture/command log.txt", full_output_truncated: true,
    },
    expected: ["Command timed out.", "Last completed step", "Resource still busy", "/fixture/command log.txt", "incomplete"],
  },
  {
    name: "a verbose success before a remote failure",
    tool: { name: "run_remote", args: { hosts: ["web01", "web02"] } },
    result: {
      error: "1 of 2 hosts failed. Review each result. Do not repeat successful operations.",
      results: [
        { host: "web01", ok: true, exit_code: 0, output_head: "A".repeat(3_000), output_tail: "Z".repeat(3_000) },
        { host: "web02", ok: false, exit_code: 1, had_errors: true, error: "Access is denied." },
      ],
      full_output_path: "/fixture/remote.txt",
    },
    expected: ["1 of 2 hosts failed", "web02", "Access is denied.", "/fixture/remote.txt"],
  },
];
