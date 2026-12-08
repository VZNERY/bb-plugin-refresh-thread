/**
 * Refresh Thread — bounce a thread (or every thread on a given agent) so a
 * freshly-installed or freshly-updated provider plugin (pi, claude, codex, …)
 * actually takes effect. Stopping a thread releases its live runtime but keeps
 * the conversation history in SQLite untouched; the next send restarts a
 * session with the new provider code in place.
 *
 *   bb refresh-thread list [--agent pi] [--project <id>] [--include-archived]
 *   bb refresh-thread stop   <threadId>...
 *   bb refresh-thread bounce <threadId>... [--message <text>]
 *   bb refresh-thread stop-all   --agent <id> [--project <id>] [--dry-run]
 *   bb refresh-thread bounce-all --agent <id> [--project <id>] [--dry-run] [--message <text>]
 *
 * The plugin also exposes a `refresh_thread` agent tool so a thread can
 * restart itself when it knows an update landed.
 */
import {
  type BbPluginApi,
  PluginCliError,
  cliCommand,
  defineCli,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { rpcContract } from "./lib/contract";

/* --------------------------------------------------------------------- */
/* Local structural types for SDK returns we don't get exported types for. */
/* --------------------------------------------------------------------- */

interface ThreadSummary {
  id: string;
  title: string | null;
  titleFallback: string | null;
  providerId: string;
  projectId: string;
  status: string;
  archivedAt: number | null;
  updatedAt: number;
}

interface ThreadDetail {
  id: string;
  title: string | null;
  titleFallback: string | null;
  providerId: string;
  status: string;
  archivedAt: number | null;
  runtime?: {
    displayStatus: string;
  };
}

/* --------------------------------------------------------------------- */
/* Defaults & helpers                                                     */
/* --------------------------------------------------------------------- */

const DEFAULT_BOUNCE_MESSAGE =
  "[session restarted by bb refresh-thread — pick up where we left off; the agent runtime was just refreshed]";

function isArchived(thread: ThreadSummary | ThreadDetail): boolean {
  return typeof thread.archivedAt === "number";
}

function providerIdOf(thread: ThreadSummary | ThreadDetail): string {
  return thread.providerId;
}

function statusOf(thread: ThreadDetail): string {
  return thread.runtime?.displayStatus ?? thread.status;
}

/* --------------------------------------------------------------------- */
/* Core refresh routine                                                   */
/* --------------------------------------------------------------------- */

type RefreshAction = "stopped" | "bounced" | "noop";

async function refreshOne(
  bb: BbPluginApi,
  threadId: string,
  mode: "stop" | "bounce",
  message: string | undefined,
): Promise<{
  threadId: string;
  title: string | null;
  providerId: string;
  status: string;
  ok: boolean;
  action: RefreshAction;
  error?: string;
}> {
  let detail: ThreadDetail;
  try {
    // The runtime payload is included by default on thread.get; passing an
    // unrecognized `include` value returns HTTP 400.
    const raw = (await bb.sdk.threads.get({ threadId })) as unknown;
    detail = raw as ThreadDetail;
  } catch (cause) {
    return {
      threadId,
      title: null,
      providerId: "unknown",
      status: "missing",
      ok: false,
      action: "noop",
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }

  const providerId = providerIdOf(detail);
  const title = detail.title ?? detail.titleFallback ?? null;
  const status = statusOf(detail);

  // Stop is safe on active, idle, or stuck threads: the SDK guarantees
  // "Stop releases an active, idle, or stuck runtime and preserves the
  // thread for a later resume." If there's no live runtime, the next send
  // already starts a fresh session — there is nothing to bounce.
  const hasLiveRuntime =
    status === "active" || status === "starting" || status === "stopping";
  if (!hasLiveRuntime && mode === "stop") {
    return { threadId, title, providerId, status, ok: true, action: "noop" };
  }

  try {
    await bb.sdk.threads.stop({ threadId });
  } catch (cause) {
    return {
      threadId,
      title,
      providerId,
      status,
      ok: false,
      action: "noop",
      error: `stop failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }

  if (mode === "stop") {
    return { threadId, title, providerId, status, ok: true, action: "stopped" };
  }

  // mode === "bounce": force a fresh session start with the installed
  // provider code so the user immediately sees the new behavior.
  const prompt = (message ?? DEFAULT_BOUNCE_MESSAGE).trim();
  try {
    await bb.sdk.threads.send({
      threadId,
      mode: "start",
      input: [{ type: "text", text: prompt, mentions: [] }],
    });
    return { threadId, title, providerId, status, ok: true, action: "bounced" };
  } catch (cause) {
    return {
      threadId,
      title,
      providerId,
      status,
      ok: false,
      action: "stopped",
      error: `bounce failed after stop: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
}

async function listThreads(
  bb: BbPluginApi,
  args: {
    projectId?: string;
    agent?: string;
    archived?: boolean;
    includeHidden?: boolean;
  },
): Promise<ThreadSummary[]> {
  const raw = (await bb.sdk.threads.list({
    projectId: args.projectId,
    archived: args.archived ?? false,
    includeHidden: args.includeHidden ?? false,
  })) as unknown as ThreadSummary[];
  return args.agent === undefined
    ? raw
    : raw.filter((thread) => providerIdOf(thread) === args.agent);
}

async function refreshMany(
  bb: BbPluginApi,
  args: { threadIds: string[]; mode: "stop" | "bounce"; message?: string },
): Promise<{
  results: Array<{
    threadId: string;
    title: string | null;
    providerId: string;
    status: string;
    ok: boolean;
    action: RefreshAction;
    error?: string;
  }>;
  stoppedCount: number;
  bouncedCount: number;
  noopCount: number;
  failedCount: number;
}> {
  const results: Array<{
    threadId: string;
    title: string | null;
    providerId: string;
    status: string;
    ok: boolean;
    action: RefreshAction;
    error?: string;
  }> = [];
  for (const threadId of args.threadIds) {
    results.push(await refreshOne(bb, threadId, args.mode, args.message));
  }
  return {
    results,
    stoppedCount: results.filter((row) => row.action === "stopped").length,
    bouncedCount: results.filter((row) => row.action === "bounced").length,
    noopCount: results.filter((row) => row.action === "noop" && row.ok).length,
    failedCount: results.filter((row) => !row.ok).length,
  };
}

/* --------------------------------------------------------------------- */
/* Plugin                                                                 */
/* --------------------------------------------------------------------- */

export default async function plugin(bb: BbPluginApi) {
  bb.log.info("refresh-thread loaded");

  const settings = bb.settings.define({
    defaultBounceMessage: {
      type: "string",
      label: "Default bounce message",
      default: DEFAULT_BOUNCE_MESSAGE,
      experimental_multiline: true,
    },
    defaultAgents: {
      type: "string",
      label: "Default agents for bulk commands (comma-separated)",
      default: "pi,claude,codex",
    },
  });

  async function getSettings() {
    const values = await settings.get();
    const agents = values.defaultAgents
      .split(",")
      .map((value) => value.trim())
      .filter((value) => value !== "");
    return {
      defaultBounceMessage: values.defaultBounceMessage.trim() || DEFAULT_BOUNCE_MESSAGE,
      defaultAgents: agents,
    };
  }

  /* ---------------- RPC ---------------- */

  bb.rpc.register(
    rpcContract,
    {
      async list(args) {
        const threads = await listThreads(bb, args);
        return {
          threads: threads.map((thread) => ({
            id: thread.id,
            title: thread.title ?? thread.titleFallback ?? null,
            providerId: providerIdOf(thread),
            projectId: thread.projectId,
            status: thread.status,
            archived: isArchived(thread),
            updatedAt: thread.updatedAt,
          })),
        };
      },
      async refresh(args) {
        return refreshMany(bb, args);
      },
    },
    {
      experimental_discoverable: true,
      experimental_description:
        "List threads (optionally by provider) and bounce/stop them safely so a freshly-installed provider plugin takes effect. History is preserved.",
    },
  );

  /* ---------------- CLI ---------------- */

  bb.cli.register(
    defineCli({
      name: "refresh-thread",
      summary:
        "Bounce a thread (or every thread on a given agent) so a freshly-installed provider plugin takes effect. Stops preserve history.",
      commands: {
        list: cliCommand({
          summary: "List threads with their provider, status, and id",
          description: "bb refresh-thread list [--agent <id>] [--project <id>] [--include-archived] [--include-hidden] [--json]",
          options: {
            agent: {
              type: "string",
              description: "Filter by provider plugin id (e.g. pi, claude, codex).",
            },
            project: {
              type: "string",
              description: "Filter by project id.",
            },
            "include-archived": {
              type: "boolean",
              description: "Include archived threads in the listing.",
            },
            "include-hidden": {
              type: "boolean",
              description: "Include hidden/background threads in the listing.",
            },
            json: {
              type: "boolean",
              description: "Emit machine-readable JSON.",
            },
            limit: {
              type: "integer",
              description: "Cap the number of rows (default 200, max 1000).",
              default: 200,
              min: 1,
              max: 1000,
            },
          },
          async run(input, ctx) {
            const projectId = input.options.project ?? ctx.projectId;
            const threads = await listThreads(bb, {
              projectId,
              agent: input.options.agent,
              archived: input.options["include-archived"],
              includeHidden: input.options["include-hidden"],
            });
            const limit = Math.min(1000, Math.max(1, input.options.limit ?? 200));
            const limited = threads.slice(0, limit);
            if (input.options.json === true) {
              return {
                exitCode: 0,
                stdout: `${JSON.stringify({ threads: limited }, null, 2)}\n`,
              };
            }
            if (limited.length === 0) {
              return {
                exitCode: 0,
                stdout:
                  "No threads matched.\nUse --include-archived to see archived ones.\n",
              };
            }
            const lines = [
              "id  status  provider  project  archived  updated  title",
            ];
            for (const thread of limited) {
              const updated = new Date(thread.updatedAt)
                .toISOString()
                .replace("T", " ")
                .slice(0, 19);
              lines.push(
                `${thread.id}  ${thread.status}  ${providerIdOf(thread)}  ` +
                  `${thread.projectId}  ${isArchived(thread) ? "yes" : "no"}  ` +
                  `${updated}  ${thread.title ?? thread.titleFallback ?? ""}`,
              );
            }
            const hint =
              threads.length > limited.length
                ? `\n(showing ${limited.length} of ${threads.length}; raise --limit to see more)\n`
                : "";
            return { exitCode: 0, stdout: `${lines.join("\n")}\n${hint}` };
          },
        }),

        stop: cliCommand({
          summary: "Stop one or more threads (preserves history)",
          description: "bb refresh-thread stop <threadId>... [--json]",
          positionals: [
            {
              name: "threadIds",
              description: "One or more thread ids to stop.",
              required: true,
              variadic: true,
            },
          ],
          options: {
            json: { type: "boolean", description: "Emit machine-readable JSON." },
          },
          async run(input) {
            const summary = await refreshMany(bb, {
              threadIds: input.positionals.threadIds,
              mode: "stop",
            });
            if (input.options.json === true) {
              return {
                exitCode: summary.failedCount > 0 ? 1 : 0,
                stdout: `${JSON.stringify(summary, null, 2)}\n`,
              };
            }
            const lines = summary.results.map((row) =>
              row.ok
                ? row.action === "noop"
                  ? `  ${row.threadId}  noop (already idle) [${row.providerId}]`
                  : `  ${row.threadId}  stopped [${row.providerId}]`
                : `  ${row.threadId}  FAILED: ${row.error ?? "unknown"}`,
            );
            return {
              exitCode: summary.failedCount > 0 ? 1 : 0,
              stdout: `${lines.join("\n")}\nStopped ${summary.stoppedCount}, no-op ${summary.noopCount}, failed ${summary.failedCount}.\n`,
            };
          },
        }),

        bounce: cliCommand({
          summary:
            "Stop one or more threads and start a fresh session with a nudge message",
          description:
            "bb refresh-thread bounce <threadId>... [--message <text>] [--json]",
          positionals: [
            {
              name: "threadIds",
              description: "One or more thread ids to bounce.",
              required: true,
              variadic: true,
            },
          ],
          options: {
            message: {
              type: "string",
              description:
                "Message sent after the stop. Defaults to the plugin's defaultBounceMessage setting.",
            },
            json: { type: "boolean", description: "Emit machine-readable JSON." },
          },
          async run(input) {
            const cfg = await getSettings();
            const message = input.options.message ?? cfg.defaultBounceMessage;
            const summary = await refreshMany(bb, {
              threadIds: input.positionals.threadIds,
              mode: "bounce",
              message,
            });
            if (input.options.json === true) {
              return {
                exitCode: summary.failedCount > 0 ? 1 : 0,
                stdout: `${JSON.stringify(summary, null, 2)}\n`,
              };
            }
            const lines = summary.results.map((row) =>
              row.ok
                ? row.action === "bounced"
                  ? `  ${row.threadId}  bounced [${row.providerId}]`
                  : row.action === "stopped"
                    ? `  ${row.threadId}  stopped only (bounce send failed) [${row.providerId}]`
                    : `  ${row.threadId}  noop (already idle) [${row.providerId}]`
                : `  ${row.threadId}  FAILED: ${row.error ?? "unknown"}`,
            );
            return {
              exitCode: summary.failedCount > 0 ? 1 : 0,
              stdout:
                `${lines.join("\n")}\n` +
                `Bounced ${summary.bouncedCount}, stopped-only ${summary.stoppedCount - summary.bouncedCount}, ` +
                `no-op ${summary.noopCount}, failed ${summary.failedCount}.\n`,
            };
          },
        }),

        "stop-all": cliCommand({
          summary: "Stop every thread on a given agent",
          description:
            "bb refresh-thread stop-all --agent <id> [--project <id>] [--include-archived] [--dry-run] [--json]",
          options: {
            agent: {
              type: "string",
              description:
                "Provider plugin id (e.g. pi, claude, codex). Limits to threads on that agent.",
            },
            project: {
              type: "string",
              description: "Limit to one project id.",
            },
            "include-archived": {
              type: "boolean",
              description:
                "Include archived threads (they have no live runtime; listed for visibility).",
            },
            "dry-run": {
              type: "boolean",
              description:
                "Show what would be stopped without actually stopping anything.",
            },
            json: {
              type: "boolean",
              description: "Emit machine-readable JSON.",
            },
          },
          constraints: [
            { kind: "requires", option: "agent", needs: [] },
          ],
          async run(input) {
            const agent = input.options.agent;
            if (agent === undefined) {
              throw new PluginCliError("--agent is required", {
                code: "missing_required_option",
                hint: "Pass the provider plugin id, e.g. --agent pi",
              });
            }
            const projectId = input.options.project;
            const includeArchived = input.options["include-archived"] === true;
            const dryRun = input.options["dry-run"] === true;
            const threads = await listThreads(bb, {
              projectId,
              agent,
              archived: includeArchived,
            });
            if (threads.length === 0) {
              return {
                exitCode: 0,
                stdout: `No ${agent} threads${projectId === undefined ? "" : ` in project ${projectId}`}.\n`,
              };
            }
            if (dryRun) {
              if (input.options.json === true) {
                return {
                  exitCode: 0,
                  stdout: `${JSON.stringify({ dryRun: true, agent, threads }, null, 2)}\n`,
                };
              }
              const lines = [
                `Dry run — would stop ${threads.length} ${agent} thread(s):`,
                ...threads.map(
                  (thread) =>
                    `  ${thread.id}  ${thread.status}  ${thread.title ?? thread.titleFallback ?? ""}`,
                ),
              ];
              return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
            }
            const ids = threads.map((thread) => thread.id);
            const summary = await refreshMany(bb, {
              threadIds: ids,
              mode: "stop",
            });
            if (input.options.json === true) {
              return {
                exitCode: summary.failedCount > 0 ? 1 : 0,
                stdout: `${JSON.stringify(summary, null, 2)}\n`,
              };
            }
            const lines = summary.results.map((row) =>
              row.ok
                ? row.action === "noop"
                  ? `  ${row.threadId}  noop (already idle)`
                  : `  ${row.threadId}  stopped`
                : `  ${row.threadId}  FAILED: ${row.error ?? "unknown"}`,
            );
            return {
              exitCode: summary.failedCount > 0 ? 1 : 0,
              stdout: `${lines.join("\n")}\nStopped ${summary.stoppedCount}, no-op ${summary.noopCount}, failed ${summary.failedCount}.\n`,
            };
          },
        }),

        "bounce-all": cliCommand({
          summary:
            "Stop every thread on a given agent and start a fresh session on each",
          description:
            "bb refresh-thread bounce-all --agent <id> [--project <id>] [--include-archived] [--dry-run] [--message <text>] [--json]",
          options: {
            agent: {
              type: "string",
              description: "Provider plugin id (e.g. pi, claude, codex).",
            },
            project: {
              type: "string",
              description: "Limit to one project id.",
            },
            "include-archived": {
              type: "boolean",
              description: "Include archived threads.",
            },
            "dry-run": {
              type: "boolean",
              description: "Show what would be bounced without doing anything.",
            },
            message: {
              type: "string",
              description: "Message sent after each stop (default: plugin setting).",
            },
            json: { type: "boolean", description: "Emit machine-readable JSON." },
          },
          constraints: [
            { kind: "requires", option: "agent", needs: [] },
          ],
          async run(input) {
            const agent = input.options.agent;
            if (agent === undefined) {
              throw new PluginCliError("--agent is required", {
                code: "missing_required_option",
                hint: "Pass the provider plugin id, e.g. --agent pi",
              });
            }
            const projectId = input.options.project;
            const includeArchived = input.options["include-archived"] === true;
            const dryRun = input.options["dry-run"] === true;
            const cfg = await getSettings();
            const message = input.options.message ?? cfg.defaultBounceMessage;
            const threads = await listThreads(bb, {
              projectId,
              agent,
              archived: includeArchived,
            });
            if (threads.length === 0) {
              return {
                exitCode: 0,
                stdout: `No ${agent} threads${projectId === undefined ? "" : ` in project ${projectId}`}.\n`,
              };
            }
            if (dryRun) {
              if (input.options.json === true) {
                return {
                  exitCode: 0,
                  stdout: `${JSON.stringify({ dryRun: true, agent, message, threads }, null, 2)}\n`,
                };
              }
              const lines = [
                `Dry run — would bounce ${threads.length} ${agent} thread(s) with:`,
                message,
                "",
                ...threads.map(
                  (thread) =>
                    `  ${thread.id}  ${thread.status}  ${thread.title ?? thread.titleFallback ?? ""}`,
                ),
              ];
              return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
            }
            const ids = threads.map((thread) => thread.id);
            const summary = await refreshMany(bb, {
              threadIds: ids,
              mode: "bounce",
              message,
            });
            if (input.options.json === true) {
              return {
                exitCode: summary.failedCount > 0 ? 1 : 0,
                stdout: `${JSON.stringify(summary, null, 2)}\n`,
              };
            }
            const lines = summary.results.map((row) =>
              row.ok
                ? row.action === "bounced"
                  ? `  ${row.threadId}  bounced`
                  : row.action === "stopped"
                    ? `  ${row.threadId}  stopped only (send failed)`
                    : `  ${row.threadId}  noop (already idle)`
                : `  ${row.threadId}  FAILED: ${row.error ?? "unknown"}`,
            );
            return {
              exitCode: summary.failedCount > 0 ? 1 : 0,
              stdout:
                `${lines.join("\n")}\n` +
                `Bounced ${summary.bouncedCount}, stopped-only ${summary.stoppedCount - summary.bouncedCount}, ` +
                `no-op ${summary.noopCount}, failed ${summary.failedCount}.\n`,
            };
          },
        }),
      },
    }),
  );

  /* ---------------- agent tool ---------------- */

  bb.agents.registerTool({
    name: "refresh_thread",
    description:
      "Restart the current thread so a freshly-installed or freshly-updated provider plugin (pi, claude, codex, …) actually takes effect. Stops the live runtime and starts a fresh session; the conversation history is preserved.",
    instructions:
      "Use refresh_thread when an update to the agent runtime just landed (npm update, plugin reload, etc.) and the running session was started against the old code. The conversation history is preserved — nothing is lost.",
    presentation: {
      label: {
        pending: "Refreshing agent runtime",
        completed: "Refreshed agent runtime",
      },
    },
    parameters: z.object({
      message: z
        .string()
        .min(1)
        .max(2000)
        .optional()
        .describe(
          "Optional message to send after the restart. Defaults to a short nudge.",
        ),
    }),
    async execute({ message }, ctx) {
      const cfg = await getSettings();
      const prompt = (message ?? cfg.defaultBounceMessage).trim();
      const result = await refreshOne(bb, ctx.threadId, "bounce", prompt);
      if (!result.ok) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Refresh failed: ${result.error ?? "unknown error"}`,
            },
          ],
          isError: true,
        };
      }
      const summary =
        result.action === "bounced"
          ? `Thread restarted — fresh session is up with the new runtime. Conversation history preserved.`
          : result.action === "stopped"
            ? `Thread stopped (bounce send failed). Next message will start a fresh session.`
            : `Thread was already idle — no restart needed; the new code will load on the next message.`;
      return summary;
    },
  });

  bb.onDispose(() => {
    bb.log.info("refresh-thread disposed");
  });
}