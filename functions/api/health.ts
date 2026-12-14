import { edgeJson, type EdgeContext } from "./_shared";

export async function onRequest(context: EdgeContext): Promise<Response> {
  if (context.request.method !== "GET" && context.request.method !== "HEAD") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { allow: "GET, HEAD" },
    });
  }
  return edgeJson(
    context.request,
    context.env,
    200,
    {
      ok: true,
      runtime: "cloudflare-pages",
      streaming: true,
      timestamp: new Date().toISOString(),
    },
    "no-store"
  );
}
