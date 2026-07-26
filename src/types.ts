import type { ImageJob } from "./jobs";
import type { ImageMcp } from "./mcp";
import type { Quality, OutputFormat } from "./lib/openai";

export interface Env {
  /** OpenAI key — never exposed to Notion or to tool inputs. */
  OPENAI_API_KEY: string;
  /** Bearer token Notion must present on /mcp. */
  MCP_TOKEN?: string;
  /** Notion integration token; required for page insertion. */
  NOTION_API_KEY?: string;
  /** Set to "true" only for the phase-1 connectivity experiment. */
  ALLOW_UNAUTHENTICATED?: string;
  /** Optional. Auto-detected from the first request; set only for a custom domain. */
  PUBLIC_BASE_URL?: string;
  NOTION_VERSION?: string;
  /** Region OpenAI calls egress from. Defaults to "enam"; see jobs.ts. */
  DO_LOCATION_HINT?: string;
  /** Diagnostic only: log incoming header names (never values) on /mcp. */
  LOG_HEADERS?: string;

  /**
   * Optional. Without it the server still works — images go straight to Notion
   * via the File Upload API and are returned inline — but there is no permanent
   * URL and no archive.
   */
  IMAGES?: R2Bucket;
  IMAGE_JOB: DurableObjectNamespace<ImageJob>;
  MCP_OBJECT: DurableObjectNamespace<ImageMcp>;
}

export interface JobInput {
  prompt: string;
  size?: string;
  quality?: Quality;
  output_format?: OutputFormat;
  page_id?: string;
  caption?: string;
}

export interface JobResult {
  /** Absent when no R2 bucket is bound. */
  image_url?: string;
  image_key?: string;
  mime_type: string;
  bytes: number;
  model: string;
  size: string;
  quality: string;
  revised_prompt?: string;
  page?: { page_id: string; block_id: string };
  page_error?: string;
}

export type JobRecord =
  | { status: "queued"; input: JobInput; createdAt: number }
  | { status: "running"; input: JobInput; createdAt: number; startedAt: number }
  | { status: "done"; input: JobInput; createdAt: number; finishedAt: number; result: JobResult }
  | { status: "error"; input: JobInput; createdAt: number; finishedAt: number; error: string };
