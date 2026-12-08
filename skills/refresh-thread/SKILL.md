---
name: refresh-thread
description: Bounce a BB thread so a freshly-installed or freshly-updated provider plugin (pi, claude, codex, …) actually takes effect. Stop preserves the conversation history; the next send restarts a fresh session with the new runtime.
---

# refresh-thread

BB keeps long-lived agent runtimes per thread. When you update the underlying
agent (e.g. `npm update -g @earendil-works/pi-coding-agent`, or after
`bb plugin update codex`, or a fresh build of a provider plugin), the threads
that were already running are still attached to the **old** process — BB has
no `/reload` command for that. This plugin gives you a safe "bounce":

- `stop` releases the live runtime without touching the SQLite history.
  The next message you send restarts a fresh session against the new code.
- `bounce` does the stop and immediately fires a short nudge in
  `mode: "start"`, so the fresh session is up and the new behavior is
  observable right away.

It is always lossless: messages, attachments, queued items, and the thread
itself are preserved. The only thing that changes is the live agent process.

## Quick reference

```bash
# Find the threads and their current provider
bb refresh-thread list
bb refresh-thread list --agent pi

# One thread
bb refresh-thread stop thr_abc123                      # release runtime, no nudge
bb refresh-thread bounce thr_abc123                    # release + fresh-session nudge
bb refresh-thread bounce thr_abc123 --message "Continue with the migration plan."

# Bulk — all threads on a freshly-updated agent
bb refresh-thread stop-all --agent pi --dry-run        # preview only
bb refresh-thread stop-all --agent pi                  # actually stop them
bb refresh-thread bounce-all --agent codex             # stop + nudge every codex thread
bb refresh-thread bounce-all --agent claude --project <projectId>
```

Every subcommand has its own `--help` and supports `--json` for machine
output. Bulk commands refuse to run without `--agent` so you never refresh
the wrong provider by accident.

## When to use it

- Right after `npm update -g <agent>` for any provider plugin — pi, claude,
  codex, or any future one.
- Right after `bb plugin update <provider-plugin>` rebuilds a provider.
- After a custom provider plugin is rebuilt locally during development.
- Any time the user says "the new behavior isn't taking effect" — that is
  almost always a stale thread, and a bounce fixes it.

## Agent tool

The plugin also exposes a `refresh_thread` tool. Agents should call it on
**their own** thread when they detect that an update landed mid-conversation.
The conversation history is preserved across the restart, but the agent
itself is replaced, so the next turn runs against the new code.

## Safety

- `stop` is documented by the SDK to release any active, idle, or stuck
  runtime and preserve the thread. There is no data loss path.
- Bulk commands require `--agent` and accept `--dry-run` so you always
  preview before changing many threads at once.
- Hidden / background threads are excluded from listings by default; pass
  `--include-hidden` if you really want to bounce them.

## Settings

- `defaultBounceMessage` — the nudge sent after every `bounce` /
  `bounce-all` / `refresh_thread` tool call when no `--message` is given.
  Defaults to a short "session restarted, pick up where we left off" line.
- `defaultAgents` — comma-separated provider ids the bulk commands are
  typically scoped to. Default `pi,claude,codex`. Used as a hint in the
  README, not enforced by the CLI.