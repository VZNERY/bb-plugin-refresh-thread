# bb-plugin-refresh-thread

Bounce a BB thread (or every thread on a given agent) so a freshly-installed
or freshly-updated provider plugin (pi, claude, codex, …) actually takes
effect. **Stop preserves history** — the next send restarts a fresh session
against the new code.

Built for IH-Brain. Installed as a path install from this directory.

## Install / update

```bash
cd ~/IH-Brain/tools/bb-plugin-refresh-thread
bb plugin install . --yes          # one-time install
# After editing:
npx tsc --noEmit && bb plugin build && bb plugin reload refresh-thread
```

## Commands

See `bb refresh-thread --help` and `bb refresh-thread <command> --help` for
the full reference. The plugin also ships a SKILL (`skills/refresh-thread/`)
that agents discover automatically.

## Plugin shape

- **Backend-only** — no `bb.app`, no frontend bundle.
- `server.ts` — the only runtime artifact.
- `skills/refresh-thread/SKILL.md` — agent-facing documentation.
- Settings: `defaultBounceMessage`, `defaultAgents`.
- `bb plugin config refresh-thread` to read/write settings.

See `skills/refresh-thread/SKILL.md` for the user-facing usage guide.