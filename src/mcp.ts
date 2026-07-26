import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { bytesToBase64 } from "./lib/openai";
import { DEFAULT_NOTION_VERSION, searchPages } from "./lib/notion";
import { assertJobDeliverable } from "./lib/pipeline";
import { jobStub } from "./jobs";
import { SIZE_PRESETS } from "./lib/sizes";
import type { Env, JobInput } from "./types";

/**
 * Notion has no documented cap on MCP tool result size. Base64 inflates bytes
 * by ~33%, and a 4K PNG is several MB, so inlining the image can blow up the
 * agent's context for no benefit if Notion does not render ImageContent.
 * Inline is therefore opt-in and hard-capped.
 */
const INLINE_IMAGE_MAX_BYTES = 900_000;

const SIZE_DESCRIPTION =
  `Preset (${Object.keys(SIZE_PRESETS).join(", ")}) or an explicit "WIDTHxHEIGHT". ` +
  `Custom sizes must use edges that are multiples of 16, max edge 3840, aspect ratio <= 3:1.`;

const QUALITY = z.enum(["low", "medium", "high", "auto"]);
const FORMAT = z.enum(["png", "jpeg", "webp"]);

const generationShape = {
  prompt: z.string().min(1).describe("Full image prompt. Write it in English for best fidelity."),
  size: z.string().optional().describe(SIZE_DESCRIPTION),
  quality: QUALITY.optional().describe("Defaults to auto. Use low/medium for the synchronous tool."),
  output_format: FORMAT.optional().describe("Defaults to png."),
  page_id: z
    .string()
    .optional()
    .describe(
      "Notion page id or page URL. When provided, the image is attached to that page as an image block. " +
        "The page must be shared with this server's Notion integration.",
    ),
  caption: z.string().optional().describe("Caption for the inserted image block."),
};

export class ImageMcp extends McpAgent<Env> {
  server = new McpServer({ name: "notion-gpt-image-2", version: "0.1.0" });

  async init(): Promise<void> {
    this.server.registerTool(
      "ping",
      {
        title: "Ping",
        description:
          "Connectivity check. Returns server time and which optional capabilities are configured. " +
          "Call this first when diagnosing a connection.",
        inputSchema: {},
        annotations: { readOnlyHint: true },
      },
      async () => {
        const capabilities = {
          openai: Boolean(this.env.OPENAI_API_KEY),
          notion_page_insert: Boolean(this.env.NOTION_API_KEY),
          // Both are needed: a bucket to hold the bytes and an origin to address them.
          public_image_urls: Boolean(this.env.IMAGES) && Boolean(this.env.PUBLIC_BASE_URL),
          // Without an image store, a queued job must target a Notion page.
          background_jobs_require_page_id: !this.env.IMAGES,
        };
        return text(`pong ${new Date().toISOString()}\n${JSON.stringify(capabilities, null, 2)}`);
      },
    );

    this.server.registerTool(
      "find_page",
      {
        title: "Find a Notion page",
        description:
          "Search Notion pages by title to obtain a page_id for image insertion. " +
          "Use this when the user asks to insert an image into a page but you do not already have its id. " +
          "Only pages shared with this server's integration are returned.",
        inputSchema: {
          query: z.string().min(1).describe("Part of the page title."),
          limit: z.number().int().min(1).max(25).optional(),
        },
        annotations: { readOnlyHint: true },
      },
      async ({ query, limit }) => {
        if (!this.env.NOTION_API_KEY) {
          return errorText("NOTION_API_KEY is not configured on this MCP server, so page search is unavailable.");
        }
        try {
          const pages = await searchPages(
            { token: this.env.NOTION_API_KEY, version: this.env.NOTION_VERSION ?? DEFAULT_NOTION_VERSION },
            query,
            limit ?? 10,
          );
          if (pages.length === 0) {
            return text(
              `No pages matched "${query}". The page may not be shared with this server's Notion integration.`,
            );
          }
          return text(JSON.stringify(pages, null, 2));
        } catch (error) {
          return errorText(message(error));
        }
      },
    );

    this.server.registerTool(
      "generate_image",
      {
        title: "Generate an image (waits for the result)",
        description:
          "Generate an image with OpenAI gpt-image-2 and wait for it. Returns a public image URL, and " +
          "attaches the image to a Notion page when page_id is given. " +
          "Use this only for quality 'low' or 'medium' — 'high' and 4K sizes can take up to two minutes " +
          "and may exceed the client's tool-call timeout. For those, use start_image_job instead.",
        inputSchema: {
          ...generationShape,
          include_inline_image: z
            .boolean()
            .optional()
            .describe(
              "Also return the raw image as MCP image content. Off by default; only enable to test whether " +
                "this client renders inline images. Skipped automatically above ~900KB.",
            ),
        },
        annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
      },
      async (args) => {
        try {
          const input = toJobInput(args);
          // Runs in the pinned job object, not here — see DEFAULT_LOCATION_HINT.
          const stub = jobStub(this.env, crypto.randomUUID());
          const { result, inlineB64 } = await stub.runSync(input, true);
          const content: any[] = [{ type: "text", text: JSON.stringify(result, null, 2) }];

          // If there is neither a stored URL nor a Notion block, inline content is
          // the only way the caller can ever see this image — so do it unasked.
          const hasDurableDestination = Boolean(result.image_url) || Boolean(result.page);
          if (args.include_inline_image || !hasDurableDestination) {
            const data = inlineB64 ?? (await this.readInline(result.image_key, result.bytes));
            if (data) {
              content.push({ type: "image", data, mimeType: result.mime_type });
            } else {
              content.push({
                type: "text",
                text:
                  `Inline image skipped: ${result.bytes} bytes exceeds the ${INLINE_IMAGE_MAX_BYTES} byte cap. ` +
                  (result.image_url
                    ? "Use the image_url instead, or request a smaller size."
                    : "Request a smaller size or a lower quality, or pass page_id to store it in Notion."),
              });
            }
          }
          return { content };
        } catch (error) {
          return errorText(message(error));
        }
      },
    );

    this.server.registerTool(
      "start_image_job",
      {
        title: "Start an image generation job (returns immediately)",
        description:
          "Queue a gpt-image-2 generation and return a job_id right away. Use this for quality 'high' or " +
          "4K sizes. After calling this, poll get_image_job until status is 'done' or 'error' — a high-quality " +
          "render typically needs 20-120 seconds.",
        inputSchema: generationShape,
        annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
      },
      async (args) => {
        try {
          assertJobDeliverable(this.env, toJobInput(args));
          const jobId = crypto.randomUUID();
          await jobStub(this.env, jobId).start(toJobInput(args));
          return text(
            JSON.stringify(
              {
                job_id: jobId,
                status: "queued",
                next: "Call get_image_job with this job_id. Wait a few seconds between polls.",
              },
              null,
              2,
            ),
          );
        } catch (error) {
          return errorText(message(error));
        }
      },
    );

    this.server.registerTool(
      "get_image_job",
      {
        title: "Check an image generation job",
        description:
          "Return the status of a job created by start_image_job. Status is one of queued, running, done, error. " +
          "While it is queued or running, wait a few seconds and call again.",
        inputSchema: { job_id: z.string().min(1) },
        annotations: { readOnlyHint: true },
      },
      async ({ job_id }) => {
        try {
          const record = await jobStub(this.env, job_id).status();
          if (!record) {
            return errorText(`No job found for job_id "${job_id}". It may have expired (jobs are kept 24 hours).`);
          }
          return text(JSON.stringify({ job_id, ...record }, null, 2));
        } catch (error) {
          return errorText(message(error));
        }
      },
    );
  }

  /** Pull an archived image back out of R2 for inline delivery. */
  private async readInline(key: string | undefined, bytes: number): Promise<string | null> {
    if (!key || !this.env.IMAGES || bytes > INLINE_IMAGE_MAX_BYTES) return null;
    const object = await this.env.IMAGES.get(key);
    if (!object) return null;
    return bytesToBase64(new Uint8Array(await object.arrayBuffer()));
  }
}

function toJobInput(args: Record<string, any>): JobInput {
  return {
    prompt: args.prompt,
    size: args.size,
    quality: args.quality,
    output_format: args.output_format,
    page_id: args.page_id,
    caption: args.caption,
  };
}

function text(value: string) {
  return { content: [{ type: "text" as const, text: value }] };
}

function errorText(value: string) {
  return { content: [{ type: "text" as const, text: value }], isError: true };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
