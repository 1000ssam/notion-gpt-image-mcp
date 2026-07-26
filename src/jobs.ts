import { DurableObject } from "cloudflare:workers";
import { runPipeline } from "./lib/pipeline";
import { bytesToBase64 } from "./lib/openai";
import type { Env, JobInput, JobRecord, JobResult } from "./types";

const KEY = "job";
/** Delete finished job state this long after completion. */
const RETENTION_MS = 24 * 60 * 60 * 1000;

/**
 * Where OpenAI requests must leave from.
 *
 * Cloudflare routes Korean traffic through its Hong Kong datacenter, and OpenAI
 * rejects Hong Kong with `unsupported_country_region_territory`. A Worker's
 * outbound fetch egresses from wherever its code runs, and Smart Placement does
 * not move Durable Objects — so every OpenAI call is funnelled through this
 * object, pinned to North America at creation time.
 */
export const DEFAULT_LOCATION_HINT: DurableObjectLocationHint = "enam";

/** Base64 over RPC, used only when there is no R2 bucket to read the bytes from. */
const RPC_INLINE_MAX_BYTES = 600_000;

export function jobStub(env: Env, name: string) {
  return env.IMAGE_JOB.get(env.IMAGE_JOB.idFromName(name), {
    locationHint: (env.DO_LOCATION_HINT as DurableObjectLocationHint) || DEFAULT_LOCATION_HINT,
  });
}

/**
 * Background executor for image generation.
 *
 * Why a Durable Object with an alarm rather than `waitUntil` in the Worker:
 * gpt-image-2 can take up to ~2 minutes, and Notion's MCP tool-call timeout is
 * not documented. So `start` must return within a second and the actual work
 * has to outlive that response. An alarm gives us a fresh execution context
 * with its own CPU budget, and the status guard below makes it idempotent —
 * a re-fired alarm will never bill a second OpenAI generation.
 */
export class ImageJob extends DurableObject<Env> {
  /**
   * Synchronous generation. Same pipeline as a queued job, but the caller waits
   * — this exists so that `generate_image` also egresses from this object's
   * region rather than from the MCP agent's.
   */
  async runSync(input: JobInput, wantInline: boolean): Promise<{ result: JobResult; inlineB64?: string }> {
    const { result, bytes } = await runPipeline(this.env, input);
    // When R2 holds the image the caller reads it from there; only ship bytes
    // over RPC when that is the sole way back.
    if (wantInline && !result.image_key && bytes.byteLength <= RPC_INLINE_MAX_BYTES) {
      return { result, inlineB64: bytesToBase64(bytes) };
    }
    return { result };
  }

  async start(input: JobInput): Promise<void> {
    const existing = await this.ctx.storage.get<JobRecord>(KEY);
    if (existing) return; // already claimed — never double-charge

    const record: JobRecord = { status: "queued", input, createdAt: Date.now() };
    await this.ctx.storage.put(KEY, record);
    await this.ctx.storage.setAlarm(Date.now() + 10);
  }

  async status(): Promise<JobRecord | null> {
    return (await this.ctx.storage.get<JobRecord>(KEY)) ?? null;
  }

  override async alarm(): Promise<void> {
    const record = await this.ctx.storage.get<JobRecord>(KEY);
    if (!record) return;

    if (record.status === "done" || record.status === "error") {
      // Retention sweep alarm.
      await this.ctx.storage.deleteAll();
      return;
    }
    if (record.status === "running") return; // guard against a duplicate alarm

    await this.ctx.storage.put(KEY, {
      status: "running",
      input: record.input,
      createdAt: record.createdAt,
      startedAt: Date.now(),
    } satisfies JobRecord);

    try {
      const { result } = await runPipeline(this.env, record.input);
      await this.ctx.storage.put(KEY, {
        status: "done",
        input: record.input,
        createdAt: record.createdAt,
        finishedAt: Date.now(),
        result,
      } satisfies JobRecord);
    } catch (error) {
      await this.ctx.storage.put(KEY, {
        status: "error",
        input: record.input,
        createdAt: record.createdAt,
        finishedAt: Date.now(),
        error: error instanceof Error ? error.message : String(error),
      } satisfies JobRecord);
    }

    await this.ctx.storage.setAlarm(Date.now() + RETENTION_MS);
  }
}
