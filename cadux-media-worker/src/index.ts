import { handleMediaWorkerRequest, handleScheduledMediaMaintenance } from "./handler";
import type { Env } from "./types";

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    try {
      return await handleMediaWorkerRequest(request, env);
    } catch (error) {
      const rec = (error && typeof error === "object") ? error as {
        name?: string;
        Code?: string;
        $metadata?: { httpStatusCode?: number; requestId?: string };
        stack?: string;
      } : {};
      console.error(
        JSON.stringify({
          message: "unhandled_media_worker_error",
          path: new URL(request.url).pathname,
          errorName: rec.name ?? null,
          errorCode: rec.Code ?? null,
          httpStatusCode: rec.$metadata?.httpStatusCode ?? null,
          error: error instanceof Error ? error.message : "unknown",
          stack: typeof rec.stack === "string" ? rec.stack.split("\n").slice(0, 4).join(" | ") : null,
        }),
      );
      return Response.json({ error: "Internal server error." }, { status: 500 });
    }
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      handleScheduledMediaMaintenance(env).catch((error) => {
        console.error(
          JSON.stringify({
            message: "scheduled_media_maintenance_failed",
            error: error instanceof Error ? error.message : "unknown",
          }),
        );
      }),
    );
  },
} satisfies ExportedHandler<Env>;
