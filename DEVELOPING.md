# notion-gpt-image-mcp — 개발자 문서

Remote MCP server that lets a Notion Custom Agent generate images with OpenAI
`gpt-image-2` and insert them into a Notion page.

Cloudflare Worker + Agents SDK (Streamable HTTP) + R2 + Durable Objects.

## Why it is shaped this way

**OpenAI calls must leave from North America.** Cloudflare routes Korean traffic
through its Hong Kong datacenter (`colo: HKG`), and OpenAI rejects Hong Kong with
`403 unsupported_country_region_territory`. A Worker's outbound fetch egresses
from wherever its code runs, and Smart Placement does not move Durable Objects —
so *every* OpenAI call, synchronous or queued, is funnelled through the
`ImageJob` object, which is pinned with `locationHint: "enam"` at creation.
`/health` reports the entry colo, and a 403 from OpenAI is annotated with the
actual egress location, because this failure mode looks like an auth problem and
is not one.

**The timeout is the real constraint.** OpenAI documents that a complex
`gpt-image-2` prompt can take up to two minutes, and Notion does not document a
tool-call timeout for MCP connections. A Worker itself can wait — Cloudflare
imposes no wall-clock limit while the client stays connected — but the Notion
client may not. OpenAI's `background: true` mode is `/v1/responses`-only, so it
cannot queue an Images API call for us.

So there are two entry points:

| Tool | Use for | Behaviour |
| --- | --- | --- |
| `generate_image` | `quality: low` / `medium` | Waits for the render, returns the result |
| `start_image_job` + `get_image_job` | `quality: high`, 4K | Returns a `job_id` in ~1s, work continues in a Durable Object alarm |

Measured end-to-end through the deployed server (2026-07-26):

| Path | Size | Wall clock | PNG bytes |
| --- | --- | --- | --- |
| sync, `low` | 1024x1024 | **18.8s** | 786 KB |
| sync, `high` | 2048x1152 | **83.9s** | 1489 KB |
| queued, `high` | 3840x2160 | tool returns in **1.4s**, done at 94.8s | 3747 KB |

So the split is not theoretical: a high-quality render takes 84-95 seconds. Any
client that gives up at 30 or 60 seconds cannot use the synchronous tool above
`medium`, while the queued tool answers in about a second regardless.

The job path is idempotent: the alarm handler refuses to run twice for the same
job id, so a retried alarm can never bill a second generation.

**Page insertion never loses a render.** If OpenAI succeeded you already paid, so
a Notion failure is reported as `page_error` alongside a working `image_url`
rather than failing the whole call.

**`page_id` has a fallback.** It is not verified that a Notion Custom Agent will
hand a tool the id of the page the user is looking at. `find_page(query)` lets
the agent search for it instead. `page_id` also accepts a full Notion URL.

## Tools

- `ping` — connectivity check; reports which optional capabilities are configured
- `find_page(query, limit)` — search Notion pages by title to obtain a `page_id`
- `generate_image(prompt, size, quality, output_format, page_id, caption, include_inline_image)`
- `start_image_job(prompt, size, quality, output_format, page_id, caption)`
- `get_image_job(job_id)`

### Sizes

Presets: `square` (1024x1024), `landscape` (1536x1024), `portrait` (1024x1536),
`wide_16_9` (2048x1152), `tall_9_16` (1152x2048), `uhd_16_9` (3840x2160).

A raw `"WIDTHxHEIGHT"` is also accepted and validated against the gpt-image-2
rules (edges multiple of 16, max edge 3840, ratio ≤ 3:1, 655,360–8,294,400
pixels). Invalid input returns the nearest valid size rather than a bare error.

### `include_inline_image`

Off by default. When on, the response also carries MCP `ImageContent`, capped at
900 KB — base64 inflates bytes ~33% and a 4K PNG would flood the agent context
for nothing if Notion does not render inline images. Turn it on once to find out
whether it does, then leave it off.

In practice PNG output blows through that cap almost immediately: a `low`
1024x1024 render already weighs 786 KB, and `high` sizes are 1.5-3.7 MB. If
inline delivery matters, pass `output_format: "webp"` with `output_compression`
— the cap exists to protect the agent's context, not to be worked around by
raising it.

## Setup

Prerequisites on the Cloudflare account: the account email must be **verified**,
otherwise every Workers API call fails with `code: 10034`.

```bash
npm install
npx wrangler login
npx wrangler deploy                    # creates the script

npx wrangler secret put OPENAI_API_KEY  # required
npx wrangler secret put MCP_TOKEN       # openssl rand -base64 32
npx wrangler secret put NOTION_API_KEY  # only needed for page insertion
```

Secrets can only be set after the script exists, so deploy first.

`PUBLIC_BASE_URL` does not need setting: the Worker records its own origin on
the first request and builds image URLs from that. Set it only for a custom
domain, where it takes precedence.

### R2

R2 holds the image archive and serves the permanent URLs, with no egress
charges. The Deploy button provisions the bucket automatically; deploying by
hand needs R2 enabled in the dashboard first, then

```bash
npx wrangler r2 bucket create notion-gpt-image-mcp-images
```

Removing the `r2_buckets` binding is supported: images then go out inline and
via Notion page insertion, and `start_image_job` starts requiring a `page_id`
because a queued job would have nowhere to leave the result.

On the Notion side the integration needs to be shared with every page you want
to insert into — Notion's permission model is per-page opt-in.

### Local

```bash
cp .dev.vars.example .dev.vars   # fill in
npx wrangler dev --port 8788
node scripts/smoke.mjs http://127.0.0.1:8788/mcp local-test-token
```

`scripts/smoke.mjs` runs the handshake, `tools/list`, `ping`, size validation and
the full async job path without calling OpenAI. Add `--generate` to also do one
real (billable) low-quality render.

## Connecting to Notion

Requires a Business or Enterprise workspace, and a workspace admin must first
enable custom MCP servers in workspace settings.

Custom Agent → `Settings` → `Tools & Access` → `Add connection` →
`Custom MCP server` → URL `https://<worker>.workers.dev/mcp`, auth
`Bearer <MCP_TOKEN>`.

Keep every tool on **Always ask** until you have watched each one run.

Suggested agent instruction:

```text
When the user asks for an image, use the OpenAI Image MCP.
- For a quick draft, call generate_image with quality "low" or "medium".
- For a final or large image, call start_image_job, then poll get_image_job
  every few seconds until status is "done" or "error". A high-quality render
  takes 20-120 seconds; do not give up before four polls.
- To place the image on a page, pass page_id. If you do not have the page id,
  call find_page first and confirm the match with the user.
- Translate the user's description into a detailed English image prompt.
- Report the returned image_url along with the model and size used. If the
  response contains page_error, tell the user the image was generated but not
  attached, and give them the URL.
```

## Operational notes

- **Retention.** R2 objects are never deleted by this Worker. Set an R2 lifecycle
  rule if images should expire. Durable Object job records self-delete after 24h.
- **Image URLs are capability URLs.** Keys are random UUIDs and `/img/*` is
  unauthenticated so browsers and Notion can load them. Anyone with the URL can
  read that image.
- **Cost.** Every `generate_image` and `start_image_job` call bills OpenAI. Treat
  both as write tools in Notion's approval settings.
- `ALLOW_UNAUTHENTICATED=true` disables bearer auth for the phase-1 connectivity
  experiment. Never leave it on once the URL has been shared.

## Status

Measured on a real deployment (2026-07-26), against the live Notion and OpenAI
APIs rather than mocks:

- MCP handshake over Streamable HTTP, `tools/list` returning all 5 tools
- Bearer auth: 401 without a token, connects with one
- Size validation, including the nearest-valid-size suggestion
- `find_page` against the live Notion API
- Renders at all three tiers, archived to R2 and served back over HTTPS with the
  right content type and dimensions (see the latency table above)
- Page insertion: generated, uploaded through the File Upload API, and appended
  as an image block in 19.0s total, confirmed by reading the page back
- Origin auto-detection with `PUBLIC_BASE_URL` empty

Open question, because it depends on the client rather than this server: Notion's
tool-call timeout is undocumented. The latency table is why `high` is routed
through `start_image_job` regardless.

