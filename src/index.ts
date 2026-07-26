import { ImageMcp } from "./mcp";
import { ImageJob } from "./jobs";
import { rememberOrigin } from "./lib/origin";
import type { Env } from "./types";

export { ImageMcp, ImageJob };

const mcpHandler = ImageMcp.serve("/mcp", { binding: "MCP_OBJECT" });

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    rememberOrigin(env, url.origin);

    if (url.pathname === "/health") {
      // colo/country are here because OpenAI geo-blocks some Cloudflare
      // datacenters; when generation fails with a 403 this is the first thing
      // to look at.
      const cf = request.cf as IncomingRequestCfProperties | undefined;
      return json({
        ok: true,
        service: "notion-gpt-image-2-mcp",
        colo: cf?.colo ?? null,
        country: cf?.country ?? null,
      });
    }

    // Unauthenticated on purpose: keys are random UUIDs, and Notion/browsers
    // must be able to fetch the image without carrying the MCP bearer token.
    if (url.pathname.startsWith("/img/")) {
      return serveImage(url.pathname.slice("/img/".length), env, request);
    }

    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      if (env.LOG_HEADERS === "true") logIncomingHeaders(request);
      const denied = checkAuth(request, env);
      if (denied) return denied;
      return mcpHandler.fetch(request, env, ctx);
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

/**
 * Diagnostic for "can a client send its own credentials as custom headers?".
 *
 * Values are never logged — only the header name, its length, and a 4-character
 * prefix, which is enough to confirm a specific value arrived intact without
 * putting anyone's API key into Cloudflare's log retention. Off unless
 * LOG_HEADERS=true.
 */
function logIncomingHeaders(request: Request): void {
  const seen: Record<string, string> = {};
  for (const [name, value] of request.headers) {
    const lower = name.toLowerCase();
    // Transport noise tells us nothing about what the client chose to send.
    if (lower.startsWith("cf-") || lower.startsWith("x-forwarded-") || lower.startsWith("sec-")) continue;
    if (["accept", "accept-encoding", "connection", "host", "content-length"].includes(lower)) continue;
    seen[name] = `len=${value.length} prefix=${value.slice(0, 4)}`;
  }
  console.log(`[headers] ${request.method} ${new URL(request.url).pathname} ${JSON.stringify(seen)}`);
}

function checkAuth(request: Request, env: Env): Response | null {
  if (env.ALLOW_UNAUTHENTICATED === "true") return null;

  const expected = env.MCP_TOKEN;
  if (!expected) {
    return unauthorized(
      "Server misconfigured: MCP_TOKEN secret is not set. Set it, or set ALLOW_UNAUTHENTICATED=true for testing.",
      500,
    );
  }

  const header = request.headers.get("Authorization") ?? "";
  const presented = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!presented || !timingSafeEqual(presented, expected)) {
    return unauthorized("Missing or invalid bearer token.");
  }
  return null;
}

function timingSafeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  // Length is compared without early return by folding it into the accumulator.
  let diff = left.length ^ right.length;
  const max = Math.max(left.length, right.length);
  for (let i = 0; i < max; i++) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

async function serveImage(key: string, env: Env, request: Request): Promise<Response> {
  if (!key || key.includes("..")) return new Response("Bad request", { status: 400 });
  if (!env.IMAGES) return new Response("No image store is configured on this server", { status: 503 });

  const object = await env.IMAGES.get(key);
  if (!object) return new Response("Not found", { status: 404 });

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("cache-control", "public, max-age=31536000, immutable");

  if (request.headers.get("if-none-match") === object.httpEtag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(object.body, { headers });
}

function unauthorized(detail: string, status = 401): Response {
  return new Response(JSON.stringify({ error: detail }), {
    status,
    headers: {
      "content-type": "application/json",
      "www-authenticate": 'Bearer realm="notion-gpt-image-2-mcp"',
    },
  });
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
}
