import { generateImage } from "./openai";
import { DEFAULT_NOTION_VERSION, uploadImageToPage } from "./notion";
import { resolveBaseUrl } from "./origin";
import type { Env, JobInput, JobResult } from "../types";

export interface PipelineOutput {
  result: JobResult;
  /** Kept in memory so callers can inline the image without a second R2 read. */
  bytes: Uint8Array;
}

export class DeliveryError extends Error {}

/**
 * generate → (optional) archive in R2 → (optional) attach to a Notion page.
 *
 * Page attachment is deliberately non-fatal: if the OpenAI call succeeded we
 * already paid for the image, so a Notion failure downgrades to `page_error`
 * and the caller still gets the bytes rather than losing the render.
 */
export async function runPipeline(env: Env, input: JobInput): Promise<PipelineOutput> {
  const image = await generateImage(env.OPENAI_API_KEY, {
    prompt: input.prompt,
    size: input.size,
    quality: input.quality,
    output_format: input.output_format,
  });

  const result: JobResult = {
    mime_type: image.mimeType,
    bytes: image.bytes.byteLength,
    model: "gpt-image-2",
    size: image.size,
    quality: image.quality,
    revised_prompt: image.revisedPrompt,
  };

  if (env.IMAGES) {
    const key = `${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}.${image.extension}`;
    await env.IMAGES.put(key, image.bytes as unknown as ArrayBufferView, {
      httpMetadata: {
        contentType: image.mimeType,
        cacheControl: "public, max-age=31536000, immutable",
      },
      customMetadata: {
        model: "gpt-image-2",
        size: image.size,
        quality: image.quality,
        prompt: input.prompt.slice(0, 1000),
      },
    });
    result.image_key = key;
    const base = await resolveBaseUrl(env);
    if (base) result.image_url = `${base}/img/${key}`;
  }

  if (input.page_id) {
    if (!env.NOTION_API_KEY) {
      result.page_error =
        "NOTION_API_KEY is not configured on the MCP server, so the image could not be attached to the page.";
    } else {
      try {
        const attached = await uploadImageToPage(
          { token: env.NOTION_API_KEY, version: env.NOTION_VERSION ?? DEFAULT_NOTION_VERSION },
          {
            pageId: input.page_id,
            bytes: image.bytes,
            mimeType: image.mimeType,
            filename: `gpt-image-2-${Date.now()}.${image.extension}`,
            caption: input.caption,
          },
        );
        result.page = { page_id: input.page_id, block_id: attached.blockId };
      } catch (error) {
        result.page_error = error instanceof Error ? error.message : String(error);
      }
    }
  }

  return { result, bytes: image.bytes };
}

/**
 * A queued job hands its result back through Durable Object storage, which
 * cannot carry image bytes. So unlike the synchronous tool, a job must have a
 * durable destination — R2 or a Notion page — decided before we spend money.
 */
export function assertJobDeliverable(env: Env, input: JobInput): void {
  if (!env.IMAGES && !input.page_id) {
    throw new DeliveryError(
      "This server has no R2 bucket bound, so a background job has nowhere to leave the image. " +
        "Either pass page_id to insert it into a Notion page, or use generate_image (which returns the " +
        "image inline) with quality low or medium.",
    );
  }
}

