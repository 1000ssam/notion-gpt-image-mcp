import { resolveSize } from "./sizes";

export const MODEL = "gpt-image-2";

export type Quality = "low" | "medium" | "high" | "auto";
export type OutputFormat = "png" | "jpeg" | "webp";

export interface GenerateInput {
  prompt: string;
  size?: string;
  quality?: Quality;
  output_format?: OutputFormat;
  /** 0-100, only meaningful for jpeg/webp */
  output_compression?: number;
}

export interface GeneratedImage {
  bytes: Uint8Array;
  mimeType: string;
  extension: string;
  size: string;
  quality: Quality;
  revisedPrompt?: string;
  /** usage block echoed back for cost tracking */
  usage?: unknown;
}

const MIME_BY_FORMAT: Record<OutputFormat, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

export class OpenAIError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export async function generateImage(
  apiKey: string,
  input: GenerateInput,
  signal?: AbortSignal,
): Promise<GeneratedImage> {
  const size = resolveSize(input.size);
  const quality = input.quality ?? "auto";
  const format: OutputFormat = input.output_format ?? "png";

  const body: Record<string, unknown> = {
    model: MODEL,
    prompt: input.prompt,
    size,
    quality,
    output_format: format,
    n: 1,
  };
  // output_compression is rejected for png
  if (format !== "png" && typeof input.output_compression === "number") {
    body.output_compression = input.output_compression;
  }

  const response = await fetch("https://api.openai.com/v1/images/generations", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    // A 403 here is usually geographic, not authentication: the request left
    // from a Cloudflare datacenter in a region OpenAI blocks. Name the actual
    // egress location so the fix is obvious.
    const where = response.status === 403 ? ` [egress: ${await egressLocation()}]` : "";
    throw new OpenAIError(
      `OpenAI images/generations failed (${response.status})${where}: ${truncate(detail, 600)}`,
      response.status,
    );
  }

  const json = (await response.json()) as {
    data?: Array<{ b64_json?: string; revised_prompt?: string }>;
    usage?: unknown;
  };

  const b64 = json.data?.[0]?.b64_json;
  if (!b64) {
    throw new OpenAIError("OpenAI returned no image data (missing b64_json).", 502);
  }

  return {
    bytes: base64ToBytes(b64),
    mimeType: MIME_BY_FORMAT[format],
    extension: format === "jpeg" ? "jpg" : format,
    size,
    quality,
    revisedPrompt: json.data?.[0]?.revised_prompt,
    usage: json.usage,
  };
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Where this code's outbound requests actually come from — which, inside a
 * Durable Object, is the DO's location rather than the client's.
 */
export async function egressLocation(): Promise<string> {
  try {
    const response = await fetch("https://www.cloudflare.com/cdn-cgi/trace");
    const body = await response.text();
    const loc = /^loc=(.*)$/m.exec(body)?.[1] ?? "?";
    const colo = /^colo=(.*)$/m.exec(body)?.[1] ?? "?";
    return `${loc}/${colo}`;
  } catch {
    return "unknown";
  }
}
