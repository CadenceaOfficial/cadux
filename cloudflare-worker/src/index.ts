import { handlePushWorkerRequest } from "./handler";

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    try {
      return await handlePushWorkerRequest(request, env);
    } catch (error) {
      console.error(
        JSON.stringify({
          message: "unhandled_worker_error",
          path: new URL(request.url).pathname,
          error: error instanceof Error ? error.message : "unknown",
        }),
      );
      return Response.json({ error: "Internal server error." }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
