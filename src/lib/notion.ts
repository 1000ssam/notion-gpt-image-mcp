const API = "https://api.notion.com/v1";

export const DEFAULT_NOTION_VERSION = "2026-03-11";

export class NotionError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

interface NotionCtx {
  token: string;
  version: string;
}

/**
 * Notion page ids arrive in three shapes from an LLM:
 *   - dashed uuid       "1a2b3c4d-...."
 *   - bare 32-hex       "1a2b3c4d...."
 *   - a full page URL   "https://www.notion.so/Title-1a2b3c4d...?pvs=4"
 * Normalize all of them to a dashed uuid, or throw.
 */
export function normalizePageId(input: string): string {
  const hex = input.replace(/[^0-9a-fA-F]/g, "");
  // A URL slug can carry extra hex from the title; the id is always the last 32.
  if (hex.length < 32) {
    throw new NotionError(`"${input}" does not contain a 32-character Notion id.`, 400);
  }
  const id = hex.slice(-32).toLowerCase();
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
}

async function notionFetch(
  ctx: NotionCtx,
  path: string,
  init: RequestInit & { json?: unknown } = {},
): Promise<any> {
  const { json, ...rest } = init;
  const headers = new Headers(rest.headers);
  headers.set("Authorization", `Bearer ${ctx.token}`);
  headers.set("Notion-Version", ctx.version);
  if (json !== undefined) headers.set("Content-Type", "application/json");

  const response = await fetch(`${API}${path}`, {
    ...rest,
    headers,
    body: json !== undefined ? JSON.stringify(json) : rest.body,
  });

  const text = await response.text();
  if (!response.ok) {
    throw new NotionError(`Notion ${path} failed (${response.status}): ${text.slice(0, 600)}`, response.status);
  }
  return text ? JSON.parse(text) : null;
}

export interface PageCandidate {
  id: string;
  title: string;
  url: string;
  lastEdited: string;
}

/**
 * Fallback for when the Custom Agent does not hand us a page id: let the model
 * search the workspace by title and pick one. Only pages shared with this
 * integration are visible.
 */
export async function searchPages(
  ctx: NotionCtx,
  query: string,
  limit = 10,
): Promise<PageCandidate[]> {
  const result = await notionFetch(ctx, "/search", {
    method: "POST",
    json: {
      query,
      filter: { property: "object", value: "page" },
      page_size: Math.min(Math.max(limit, 1), 25),
    },
  });

  return (result.results ?? []).map((page: any) => ({
    id: page.id,
    title: extractTitle(page),
    url: page.url ?? "",
    lastEdited: page.last_edited_time ?? "",
  }));
}

function extractTitle(page: any): string {
  const props = page.properties ?? {};
  for (const value of Object.values<any>(props)) {
    if (value?.type === "title") {
      const text = (value.title ?? []).map((t: any) => t.plain_text).join("");
      if (text) return text;
    }
  }
  return "(untitled)";
}

/**
 * Single-part upload: create the file upload object, POST the bytes as
 * multipart/form-data, then append an image block referencing the upload id.
 *
 * Notion expires unattached upload ids after 1 hour, so all three steps run
 * back-to-back inside one job.
 */
export async function uploadImageToPage(
  ctx: NotionCtx,
  args: {
    pageId: string;
    bytes: Uint8Array;
    mimeType: string;
    filename: string;
    caption?: string;
  },
): Promise<{ blockId: string; fileUploadId: string }> {
  const pageId = normalizePageId(args.pageId);

  const created = await notionFetch(ctx, "/file_uploads", {
    method: "POST",
    json: {
      mode: "single_part",
      filename: args.filename,
      content_type: args.mimeType,
    },
  });

  if (!created?.upload_url || !created?.id) {
    throw new NotionError("Notion did not return an upload_url for the file upload.", 502);
  }

  const form = new FormData();
  // Do NOT set Content-Type manually — fetch must generate the multipart boundary.
  form.append("file", new Blob([args.bytes], { type: args.mimeType }), args.filename);

  const sendResponse = await fetch(created.upload_url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ctx.token}`,
      "Notion-Version": ctx.version,
    },
    body: form,
  });

  if (!sendResponse.ok) {
    const detail = await sendResponse.text().catch(() => "");
    throw new NotionError(
      `Notion file upload send failed (${sendResponse.status}): ${detail.slice(0, 600)}`,
      sendResponse.status,
    );
  }

  const imageBlock: Record<string, unknown> = {
    type: "image",
    image: {
      type: "file_upload",
      file_upload: { id: created.id },
    },
  };
  if (args.caption) {
    (imageBlock.image as Record<string, unknown>).caption = [
      { type: "text", text: { content: args.caption.slice(0, 2000) } },
    ];
  }

  const appended = await notionFetch(ctx, `/blocks/${pageId}/children`, {
    method: "PATCH",
    json: { children: [imageBlock] },
  });

  const blockId = appended?.results?.[0]?.id;
  if (!blockId) {
    throw new NotionError("Notion accepted the block append but returned no block id.", 502);
  }

  return { blockId, fileUploadId: created.id };
}
