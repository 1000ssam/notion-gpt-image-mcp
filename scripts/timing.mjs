/**
 * Measures real gpt-image-2 latency through the deployed MCP server.
 *
 * The point of this script is one decision: how long a synchronous tool call
 * actually takes, and therefore which quality tiers are safe to run through
 * `generate_image` versus which must go through `start_image_job`.
 *
 * Every run costs money. Usage:
 *   MCP_TOKEN=... node scripts/timing.mjs https://<worker>.workers.dev/mcp
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const url = process.argv[2];
const token = process.env.MCP_TOKEN;
if (!url) {
  console.error("usage: MCP_TOKEN=... node scripts/timing.mjs <mcp-url>");
  process.exit(2);
}

const PROMPT =
  "A minimal flat-design infographic panel about renewable energy, three labelled icons in a row, " +
  "muted teal and sand palette, generous white space, no text";

const CASES = [
  { label: "sync low / square", quality: "low", size: "square" },
  { label: "sync high / wide_16_9", quality: "high", size: "wide_16_9" },
];

const transport = new StreamableHTTPClientTransport(new URL(url), {
  requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
});
const client = new Client({ name: "timing", version: "0.1.0" });

// The whole question is how long a call can take, so the client must not be the
// thing that gives up first.
const CALL_TIMEOUT_MS = 300_000;

await client.connect(transport);
console.log(`connected to ${url}\n`);

for (const testCase of CASES) {
  const started = Date.now();
  try {
    const response = await client.callTool(
      { name: "generate_image", arguments: { prompt: PROMPT, quality: testCase.quality, size: testCase.size } },
      undefined,
      { timeout: CALL_TIMEOUT_MS },
    );
    const elapsed = ((Date.now() - started) / 1000).toFixed(1);
    if (response.isError) {
      console.log(`✗ ${testCase.label} — failed after ${elapsed}s`);
      console.log(`   ${response.content[0].text.slice(0, 300)}\n`);
      continue;
    }
    const result = JSON.parse(response.content[0].text);
    console.log(`✓ ${testCase.label} — ${elapsed}s, ${(result.bytes / 1024).toFixed(0)} KB`);
    console.log(`   ${result.image_url}\n`);
  } catch (error) {
    console.log(`✗ ${testCase.label} — threw after ${((Date.now() - started) / 1000).toFixed(1)}s`);
    console.log(`   ${error?.message ?? error}\n`);
  }
}

// The async path, at the size most likely to blow a synchronous budget.
const jobStarted = Date.now();
const queued = await client.callTool({
  name: "start_image_job",
  arguments: { prompt: PROMPT, quality: "high", size: "uhd_16_9" },
});
if (queued.isError) {
  console.log(`✗ start_image_job refused: ${queued.content[0].text.slice(0, 200)}`);
} else {
  const { job_id } = JSON.parse(queued.content[0].text);
  console.log(`✓ start_image_job returned in ${Date.now() - jobStarted}ms (async high / uhd_16_9)`);

  for (let attempt = 1; attempt <= 60; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const polled = await client.callTool({ name: "get_image_job", arguments: { job_id } });
    const record = JSON.parse(polled.content[0].text);
    if (record.status === "done") {
      console.log(`✓ job done after ${((Date.now() - jobStarted) / 1000).toFixed(1)}s (${attempt} polls)`);
      console.log(`   ${(record.result.bytes / 1024).toFixed(0)} KB — ${record.result.image_url}`);
      break;
    }
    if (record.status === "error") {
      console.log(`✗ job failed after ${((Date.now() - jobStarted) / 1000).toFixed(1)}s`);
      console.log(`   ${record.error.slice(0, 300)}`);
      break;
    }
    if (attempt === 60) console.log(`✗ job still "${record.status}" after 180s`);
  }
}

await client.close();
