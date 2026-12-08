/**
 * Tiny typed wrapper around the plugin's RPC endpoint for callers that run
 * outside a React component (e.g. `sidebarFooterAction.run`, which can't
 * call hooks). Mirrors the contract shape in `./contract`.
 */
import type { z } from "zod";
import type { rpcContract } from "./contract";

type RpcContract = typeof rpcContract;
type Methods = keyof RpcContract & string;
// The values stored on the contract are Zod schemas, so look up the field
// and z.infer it; the bare "input"/"output" properties would otherwise be
// the schema types, not the runtime value shapes.
type Input<M extends Methods> = z.infer<RpcContract[M]["input"]>;
type Output<M extends Methods> = z.infer<RpcContract[M]["output"]>;

const PLUGIN_ID = "refresh-thread";

export async function callPluginRpc<M extends Methods>(
  method: M,
  body: Input<M>,
): Promise<Output<M>> {
  const response = await fetch(
    `/api/v1/plugins/${PLUGIN_ID}/rpc/${encodeURIComponent(method)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  const json: unknown = await response.json();
  if (
    typeof json === "object" &&
    json !== null &&
    "ok" in json &&
    (json as { ok: unknown }).ok === true &&
    "result" in json
  ) {
    return (json as { result: Output<M> }).result;
  }
  const message =
    typeof json === "object" &&
    json !== null &&
    "error" in json &&
    typeof (json as { error?: { message?: unknown } }).error?.message === "string"
      ? (json as { error: { message: string } }).error.message
      : `RPC ${method} failed (HTTP ${response.status})`;
  throw new Error(message);
}