/**
 * Refresh Thread — frontend bundle.
 *
 * Surfaces the refresh action in four places so the user never has to type a
 * CLI command:
 *
 *   1. experimental_threadHeaderAction → "Refresh" icon button on every open
 *      thread's header (next to workspace/git/panel). One click bounces the
 *      current thread.
 *
 *   2. sidebarFooterAction             → "Refresh threads" host-rendered icon
 *      button in the sidebar footer. Bounces every thread on the most-recent
 *      provider.
 *
 *   3. contentScripts (kebab injection) → a trusted same-origin content script
 *      watches Radix dropdowns and injects a "Refresh thread" item into every
 *      per-row thread kebab menu. Resolves which thread the menu is for by
 *      finding the currently-open "Thread actions" trigger and walking up its
 *      row to the `<a href="/threads/thr_xxx">` link BB stores on every row.
 *
 *   4. app.commands                    → "Refresh current thread" and
 *      "Refresh all threads" commands in the command palette (Cmd+Shift+P /
 *      Ctrl+Shift+P). The current thread comes from the palette context, so
 *      this is the most reliable entry point.
 */
import { useState } from "react";
import {
  definePluginApp,
  experimental_Icon as Icon,
  useRpc,
  type PluginThreadHeaderActionProps,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { rpcContract } from "./lib/contract";
import { callPluginRpc } from "./lib/frontend-rpc";

/* --------------------------------------------------------------------- */
/* Thread header button — bounces the current thread on click.            */
/* --------------------------------------------------------------------- */

function RefreshThreadHeaderButton({ threadId }: PluginThreadHeaderActionProps) {
  const rpc = useRpc<typeof rpcContract>();
  const [busy, setBusy] = useState(false);

  async function onClick() {
    if (busy) return;
    setBusy(true);
    try {
      const result = await rpc.call("refresh", {
        threadIds: [threadId],
        mode: "bounce",
      });
      const row = result.results[0];
      if (!row) {
        toast.error("Refresh returned no result");
        return;
      }
      if (!row.ok) {
        toast.error(`Refresh failed: ${row.error ?? "unknown error"}`);
        return;
      }
      if (row.action === "bounced") {
        toast.success("Thread refreshed — fresh session is up");
      } else if (row.action === "stopped") {
        toast.message("Thread stopped (send failed). Next message starts a fresh session.");
      } else {
        toast.message("Thread was already idle — no restart needed");
      }
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Refresh failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      aria-label="Refresh this thread's agent runtime"
      title="Refresh thread"
      className={
        "inline-flex size-7 items-center justify-center rounded-md text-muted-foreground " +
        "transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
      }
    >
      <Icon
        name="RefreshCw"
        className={"size-4" + (busy ? " animate-spin" : "")}
        aria-hidden="true"
      />
    </button>
  );
}

/* --------------------------------------------------------------------- */
/* Content script — inject the "Refresh" item into kebab menus.            */
/* --------------------------------------------------------------------- */

const ITEM_ID = "bb-plugin-refresh-thread-item";
const PLUGIN_NAMESPACE = "bb-plugin-refresh-thread";
const MARK = `data-bb-plugin-refresh-thread`;

type ThreadContext =
  | { kind: "thread"; threadId: string }
  | { kind: "bulk" };

function showMountBadge(): void {
  // Tiny pill in the corner so the user can see at a glance that the
  // content script is alive. Remove it after 6 seconds — it has served its
  // purpose by then.
  if (document.getElementById(`${PLUGIN_NAMESPACE}-badge`)) return;
  const badge = document.createElement("div");
  badge.id = `${PLUGIN_NAMESPACE}-badge`;
  badge.textContent = "Refresh-thread ready";
  badge.style.cssText = [
    "position:fixed",
    "bottom:12px",
    "left:50%",
    "transform:translateX(-50%)",
    "z-index:2147483647",
    "background:#0f172a",
    "color:#f8fafc",
    "padding:4px 10px",
    "border-radius:9999px",
    "font-size:11px",
    "font-family:ui-monospace,monospace",
    "box-shadow:0 4px 12px rgba(0,0,0,.25)",
    "opacity:0",
    "transition:opacity .2s ease",
    "pointer-events:none",
  ].join(";");
  document.body.append(badge);
  requestAnimationFrame(() => (badge.style.opacity = "0.85"));
  setTimeout(() => {
    badge.style.opacity = "0";
    setTimeout(() => badge.remove(), 250);
  }, 6000);
}

function findOpenKebabTrigger(): HTMLElement | null {
  const kebabs = Array.from(
    document.querySelectorAll<HTMLElement>(
      'button[aria-label="Thread actions"]',
    ),
  );
  for (const kebab of kebabs) {
    if (
      kebab.getAttribute("aria-expanded") === "true" ||
      kebab.dataset["state"] === "open"
    ) {
      return kebab;
    }
  }
  // Fallback: any button with `data-state="open"` that mentions kebab/icon
  // and is a row-action in the sidebar.
  const fallback = Array.from(
    document.querySelectorAll<HTMLElement>('button[data-state="open"]'),
  ).find((b) => {
    const label = (b.getAttribute("aria-label") ?? "").toLowerCase();
    return (
      label.includes("thread") ||
      label.includes("actions") ||
      label.includes("menu") ||
      label.includes("more")
    );
  });
  return fallback ?? null;
}

function threadIdOfRow(kebab: HTMLElement): string | null {
  let node: HTMLElement | null = kebab;
  while (node) {
    const link = node.querySelector<HTMLAnchorElement>(
      'a[href*="/threads/thr_"]',
    );
    if (link) {
      const match = /\/thr_([a-z0-9]+)/.exec(link.getAttribute("href") || "");
      if (match && match[1]) return `thr_${match[1]}`;
    }
    node = node.parentElement;
  }
  return null;
}

function findThreadContext(_menu: HTMLElement): ThreadContext | null {
  // Correlate this menu back to its trigger by finding the open kebab. The
  // menu DOM is portaled into a Radix overlay so it has no threadId of its
  // own; the trigger does.
  const trigger = findOpenKebabTrigger();
  const threadId = trigger ? threadIdOfRow(trigger) : null;
  if (threadId) return { kind: "thread", threadId };

  // Fallback: maybe this menu is the sidebar overflow / footer / anything
  // else. If the menu's items look like thread-row actions, fall back to
  // bulk refresh.
  return { kind: "bulk" };
}

function isThreadActionMenu(menu: HTMLElement): boolean {
  const items = Array.from(
    menu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  );
  const text = items
    .map((it) => (it.textContent ?? "").toLowerCase())
    .join("|");
  if (
    text.includes("project name") ||
    text.includes("environment actions") ||
    text.includes("customize list") ||
    text.includes("hide from list") ||
    text.includes("add to list")
  ) {
    return false;
  }
  return (
    text.includes("archive") ||
    text.includes("rename") ||
    text.includes("mark unread") ||
    text.includes("copy thread link") ||
    text.includes("open in split") ||
    text.includes("delete") ||
    text.includes("pin")
  );
}

function makeMenuItem(
  context: ThreadContext,
  hostMenu: HTMLElement,
): { item: HTMLDivElement; separator: HTMLElement | null } {
  const existingItem = hostMenu.querySelector<HTMLElement>(
    '[role="menuitem"]:not([data-bb-refresh-thread-injected])',
  );

  // Radix menus often place a separator element (`<div role="separator">` or
  // a div with class containing "separator") between destructive actions
  // and the rest. Insert one above our item so it doesn't look glued to
  // Delete.
  const existingSeparator = hostMenu.querySelector<HTMLElement>(
    '[role="separator"], [data-radix-menu-separator]',
  );
  let separatorClone: HTMLElement | null = null;
  if (existingSeparator) {
    separatorClone = existingSeparator.cloneNode(true) as HTMLElement;
    separatorClone.setAttribute("data-bb-refresh-thread-injected", "true");
  }

  const item = document.createElement("div");
  item.setAttribute("role", "menuitem");
  item.setAttribute("tabindex", "-1");
  item.setAttribute("data-bb-refresh-thread-injected", "true");
  item.id = ITEM_ID;
  item.dataset["bbPluginRefreshThread"] = context.kind === "thread" ? context.threadId : "bulk";

  if (existingItem) {
    item.className = existingItem.className;
  } else {
    item.className =
      "relative flex cursor-pointer select-none items-center gap-2 rounded-sm px-2 py-1.5 text-xs outline-none transition-colors hover:bg-state-hover focus:bg-state-hover";
  }

  // The host's items have an icon span as the first child carrying a glyph.
  // We clone it for visual parity and rewrite the inner SVG / fallback
  // glyph with a circular-arrow.
  const existingIcon = existingItem?.querySelector("svg, span");
  if (existingIcon) {
    const iconClone = existingIcon.cloneNode(true) as HTMLElement;
    iconClone.setAttribute("data-icon-name", "RefreshCw");
    // Replace whatever the clone carries with a simple refresh glyph. If the
    // host re-renders and clears our textContent, the bb-portaled-overlay
    // glyph replacement is what users see; this textContent is a fallback.
    while (iconClone.firstChild) iconClone.removeChild(iconClone.firstChild);
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("class", "size-4");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(ns, "path");
    path.setAttribute("d", "M21 12a9 9 0 0 1-15 6.7L3 16");
    path.setAttribute("d", "M21 12a9 9 0 1 0-9 9");
    // Use a full refresh icon path.
    svg.innerHTML =
      '<path d="M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15 6.7L3 16"/><path d="M3 21v-5h5"/>';
    item.append(svg);
  } else {
    const icon = document.createElement("span");
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = "↻";
    item.append(icon);
  }

  const label = document.createElement("span");
  label.textContent =
    context.kind === "thread" ? "Refresh thread" : "Refresh all visible threads";
  item.append(label);

  item.addEventListener("click", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    await runRefresh(context);
    document.body.click();
  });

  return { item, separator: separatorClone };
}

async function runRefresh(context: ThreadContext): Promise<void> {
  try {
    if (context.kind === "thread") {
      const result = await callPluginRpc("refresh", {
        threadIds: [context.threadId],
        mode: "bounce",
      });
      const row = result.results[0];
      if (!row || !row.ok) {
        showToast("error", `Refresh failed: ${row?.error ?? "unknown error"}`);
        return;
      }
      if (row.action === "bounced") {
        showToast("success", "Thread refreshed — fresh session is up");
      } else if (row.action === "stopped") {
        showToast("info", "Thread stopped. Next message starts a fresh session.");
      } else {
        showToast("info", "Thread was already idle — no restart needed");
      }
      return;
    }

    const listed = await callPluginRpc("list", { archived: false });
    const ids = listed.threads.map((t) => t.id);
    if (ids.length === 0) {
      showToast("info", "No visible threads to refresh");
      return;
    }
    const summary = await callPluginRpc("refresh", {
      threadIds: ids,
      mode: "bounce",
    });
    showToast(
      summary.failedCount > 0 ? "error" : "success",
      `Refreshed ${summary.bouncedCount} of ${ids.length} threads${
        summary.failedCount > 0 ? ` (${summary.failedCount} failed)` : ""
      }`,
    );
  } catch (cause) {
    showToast(
      "error",
      cause instanceof Error ? cause.message : "Refresh failed",
    );
  }
}

function showToast(
  kind: "success" | "error" | "info",
  message: string,
): void {
  window.dispatchEvent(
    new CustomEvent("bb:toast", { detail: { kind, message }, bubbles: true }),
  );
  const banner = document.createElement("div");
  banner.dataset["bbPluginRefreshThread"] = "toast";
  banner.textContent = message;
  banner.style.cssText = `position:fixed;bottom:16px;right:16px;z-index:2147483647;
    background:${kind === "error" ? "#dc2626" : kind === "success" ? "#16a34a" : "#1f2937"};
    color:white;padding:8px 12px;border-radius:6px;font-size:13px;max-width:340px;
    box-shadow:0 4px 12px rgba(0,0,0,.2);opacity:0;transition:opacity .15s ease;`;
  document.body.append(banner);
  requestAnimationFrame(() => (banner.style.opacity = "1"));
  setTimeout(() => {
    banner.style.opacity = "0";
    setTimeout(() => banner.remove(), 200);
  }, 3500);
}

function isLikelyThreadMenu(node: HTMLElement): boolean {
  if (node.getAttribute("role") !== "menu") return false;
  return isThreadActionMenu(node);
}

function tryInjectIntoMenu(menu: HTMLElement): void {
  if (menu.dataset["bbPluginRefreshThread"] === "injected") return;
  if (menu.querySelector(`#${ITEM_ID}`)) {
    menu.dataset["bbPluginRefreshThread"] = "injected";
    return;
  }
  const context = findThreadContext(menu);
  if (context === null) return;
  try {
    const { item, separator } = makeMenuItem(context, menu);
    if (separator) menu.append(separator);
    menu.append(item);
    menu.dataset["bbPluginRefreshThread"] = "injected";
  } catch {
    // The menu DOM may have been torn down between detection and append
    // (Radix dismiss animations). Swallow the error and let the next
    // observation of the same menu try again.
  }
}

let activeObserver: MutationObserver | null = null;

function installObserver(): void {
  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of Array.from(mutation.addedNodes)) {
        if (!(node instanceof HTMLElement)) continue;
        if (node.getAttribute("role") === "menu" && isLikelyThreadMenu(node)) {
          tryInjectIntoMenu(node);
        }
        const descendants = Array.from(
          node.querySelectorAll<HTMLElement>('[role="menu"]'),
        );
        for (const menu of descendants) {
          if (isLikelyThreadMenu(menu)) tryInjectIntoMenu(menu);
        }
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  activeObserver = observer;
}

/* --------------------------------------------------------------------- */
/* App setup                                                                */
/* --------------------------------------------------------------------- */

export default definePluginApp((app) => {
  // 1. Thread header action — "Refresh this thread".
  app.slots.experimental_threadHeaderAction({
    id: "refresh-thread-header",
    title: "Refresh thread",
    component: RefreshThreadHeaderButton,
  });

  // 2. Sidebar footer action — "Refresh threads" (most-recent provider).
  app.slots.sidebarFooterAction({
    id: "refresh-thread-bulk",
    title: "Refresh threads",
    icon: "RefreshCw",
    async run() {
      const probe = await callPluginRpc("list", {
        archived: false,
        includeHidden: false,
      });
      const recentlyActive = probe.threads
        .slice()
        .sort((a, b) => b.updatedAt - a.updatedAt)[0];
      const agent = recentlyActive?.providerId;

      const toastId = toast.loading(
        agent === undefined
          ? "Refreshing all visible threads…"
          : `Refreshing ${agent} threads…`,
      );
      try {
        const listed = await callPluginRpc("list", {
          agent,
          archived: false,
        });
        const ids = listed.threads.map((t) => t.id);
        if (ids.length === 0) {
          toast.dismiss(toastId);
          toast.message("No matching threads to refresh");
          return;
        }
        const summary = await callPluginRpc("refresh", {
          threadIds: ids,
          mode: "bounce",
        });
        toast.dismiss(toastId);
        if (summary.failedCount > 0) {
          toast.error(
            `Refreshed ${summary.bouncedCount} of ${ids.length}; ${summary.failedCount} failed. ` +
              `Run \`bb refresh-thread list${agent === undefined ? "" : ` --agent ${agent}`}\` for details.`,
          );
        } else {
          const what = agent ?? "";
          toast.success(
            `Refreshed ${summary.bouncedCount} ${what} thread${summary.bouncedCount === 1 ? "" : "s"}`,
          );
        }
      } catch (cause) {
        toast.dismiss(toastId);
        toast.error(cause instanceof Error ? cause.message : "Refresh failed");
      }
    },
  });

  // 3. Command palette entries — Cmd+Shift+P → "Refresh current thread".
  // This is the most reliable entry point because the palette always
  // surfaces commands with a working context.
  app.commands.register({
    id: "refresh-current-thread",
    title: "Refresh Thread: reload current thread",
    isAvailable(ctx) {
      return ctx.threadId !== null;
    },
    async run(context) {
      if (context.threadId === null) {
        toast.error("No thread in view");
        return;
      }
      const result = await callPluginRpc("refresh", {
        threadIds: [context.threadId],
        mode: "bounce",
      });
      const row = result.results[0];
      if (!row || !row.ok) {
        toast.error(`Refresh failed: ${row?.error ?? "unknown error"}`);
        return;
      }
      if (row.action === "bounced") {
        toast.success("Thread refreshed — fresh session is up");
      } else if (row.action === "stopped") {
        toast.message("Thread stopped. Next message starts a fresh session.");
      } else {
        toast.message("Thread was already idle — no restart needed");
      }
    },
  });

  app.commands.register({
    id: "refresh-all-threads",
    title: "Refresh Thread: reload all visible threads",
    async run() {
      const listed = await callPluginRpc("list", { archived: false });
      const ids = listed.threads.map((t) => t.id);
      if (ids.length === 0) {
        toast.message("No visible threads to refresh");
        return;
      }
      const summary = await callPluginRpc("refresh", {
        threadIds: ids,
        mode: "bounce",
      });
      if (summary.failedCount > 0) {
        toast.error(
          `Refreshed ${summary.bouncedCount} of ${ids.length}; ${summary.failedCount} failed`,
        );
      } else {
        toast.success(
          `Refreshed ${summary.bouncedCount} thread${summary.bouncedCount === 1 ? "" : "s"}`,
        );
      }
    },
  });

  app.commands.register({
    id: "refresh-current-agent",
    title: "Refresh Thread: reload all threads on current provider",
    async run(context) {
      if (context.threadId === null) {
        toast.error("No thread in view");
        return;
      }
      const probe = await callPluginRpc("list", {
        archived: false,
      });
      const match = probe.threads.find((t) => t.id === context.threadId);
      const agent = match?.providerId;
      if (agent === undefined) {
        toast.error("Could not determine current provider");
        return;
      }
      const listed = await callPluginRpc("list", { agent, archived: false });
      const ids = listed.threads.map((t) => t.id);
      if (ids.length === 0) {
        toast.message(`No ${agent} threads to refresh`);
        return;
      }
      const summary = await callPluginRpc("refresh", {
        threadIds: ids,
        mode: "bounce",
      });
      if (summary.failedCount > 0) {
        toast.error(
          `Refreshed ${summary.bouncedCount} of ${ids.length} ${agent} threads; ${summary.failedCount} failed`,
        );
      } else {
        toast.success(
          `Refreshed ${summary.bouncedCount} ${agent} thread${summary.bouncedCount === 1 ? "" : "s"}`,
        );
      }
    },
  });

  // 4. Content script — inject "Refresh" into per-row thread kebab menus.
  app.contentScripts.register({
    id: "refresh-thread-kebab",
    mount({ signal }) {
      showMountBadge();
      installObserver();
      Array.from(document.querySelectorAll<HTMLElement>('[role="menu"]')).forEach(
        (menu) => {
          if (isLikelyThreadMenu(menu)) tryInjectIntoMenu(menu);
        },
      );

      signal.addEventListener(
        "abort",
        () => {
          activeObserver?.disconnect();
          activeObserver = null;
          Array.from(document.querySelectorAll(`#${ITEM_ID}`)).forEach((el) =>
            el.remove(),
          );
          Array.from(
            document.querySelectorAll<HTMLElement>(`[${MARK}="injected"]`),
          ).forEach((el) => delete el.dataset["bbPluginRefreshThread"]);
          Array.from(document.querySelectorAll(`[${MARK}="toast"]`)).forEach(
            (el) => el.remove(),
          );
        },
        { once: true },
      );
    },
  });
});