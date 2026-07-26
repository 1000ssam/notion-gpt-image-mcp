import type { Env } from "../types";

/**
 * Where this deployment is reachable from the outside.
 *
 * PUBLIC_BASE_URL cannot be filled in before the first deploy — you do not know
 * your workers.dev hostname until the Worker exists — and asking someone to
 * deploy, copy a URL into a config file, and deploy again is exactly the step
 * where a non-developer gives up. So the Worker records its own origin the
 * first time it is called, and image URLs are built from that.
 *
 * An explicit PUBLIC_BASE_URL always wins, which is what you want on a custom
 * domain.
 */
const ORIGIN_KEY = "__origin";

/** Per-isolate cache so a hot Worker is not writing R2 on every request. */
let cachedOrigin: string | undefined;

export function rememberOrigin(env: Env, origin: string): void {
  if (!env.IMAGES || env.PUBLIC_BASE_URL || cachedOrigin === origin) return;
  cachedOrigin = origin;
  // Fire-and-forget: a failure here only costs us the convenience.
  env.IMAGES.put(ORIGIN_KEY, origin, {
    httpMetadata: { contentType: "text/plain" },
  }).catch(() => {
    cachedOrigin = undefined;
  });
}

export async function resolveBaseUrl(env: Env): Promise<string> {
  const configured = (env.PUBLIC_BASE_URL ?? "").replace(/\/+$/, "");
  if (configured) return configured;
  if (!env.IMAGES) return "";

  const object = await env.IMAGES.get(ORIGIN_KEY);
  if (!object) return "";
  return (await object.text()).replace(/\/+$/, "");
}
