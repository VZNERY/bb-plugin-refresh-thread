/**
 * Shared RPC contract — imported by server.ts (the registrant) and app.tsx
 * (the typed client). Living here keeps the wire shape in one place so the
 * server's handlers and the frontend's useRpc<typeof rpcContract> call sites
 * stay in lockstep.
 */
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const rpcContract = defineRpcContract({
  list: {
    input: z
      .object({
        projectId: z.string().min(1).optional(),
        agent: z.string().min(1).optional(),
        archived: z.boolean().optional(),
        includeHidden: z.boolean().optional(),
      })
      .strict(),
    output: z
      .object({
        threads: z.array(
          z.object({
            id: z.string(),
            title: z.string().nullable(),
            providerId: z.string(),
            projectId: z.string(),
            status: z.string(),
            archived: z.boolean(),
            updatedAt: z.number(),
          }),
        ),
      })
      .strict(),
  },
  refresh: {
    input: z
      .object({
        threadIds: z.array(z.string().min(1)).min(1).max(500),
        mode: z.enum(["stop", "bounce"]),
        message: z.string().min(1).max(2000).optional(),
      })
      .strict(),
    output: z
      .object({
        results: z.array(
          z.object({
            threadId: z.string(),
            title: z.string().nullable(),
            providerId: z.string(),
            status: z.string(),
            ok: z.boolean(),
            action: z.enum(["stopped", "bounced", "noop"]),
            error: z.string().optional(),
          }),
        ),
        stoppedCount: z.number(),
        bouncedCount: z.number(),
        noopCount: z.number(),
        failedCount: z.number(),
      })
      .strict(),
  },
});