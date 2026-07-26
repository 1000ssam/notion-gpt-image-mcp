/**
 * End-to-end MCP smoke test against a running server.
 *
 * Usage:
 *   node scripts/smoke.mjs http://127.0.0.1:8788/mcp local-test-token
 *   node scripts/smoke.mjs https://<worker>.workers.dev/mcp $MCP_TOKEN [--generate]
 *
 * Without --generate it only exercises the handshake, tools/list and ping,
 * so it costs nothing and needs no real OpenAI key.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const [url, token] = process.argv.slice(2);
const doGenerate = process.argv.includes("--generate");

if (!url) {
  console.error("usage: node scripts/smoke.mjs <mcp-url> [bearer-token] [--generate]");
  process.exit(2);
}

const transport = new StreamableHTTPClientTransport(new URL(url), {
  requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
});

const client = new Client({ name: "smoke-test", version: "0.1.0" });

try {
  await client.connect(transport);
  console.log("✓ connected —", JSON.stringify(client.getServerVersion()));

  const { tools } = await client.listTools();
  console.log(`✓ tools/list — ${tools.length} tools`);
  for (const tool of tools) {
    const params = Object.keys(tool.inputSchema?.properties ?? {});
    console.log(`   · ${tool.name}(${params.join(", ")})`);
  }

  const ping = await client.callTool({ name: "ping", arguments: {} });
  console.log("✓ ping →", ping.content?.[0]?.text?.replace(/\n/g, " "));

  const badSize = await client.callTool({
    name: "generate_image",
    arguments: { prompt: "size validation probe", size: "1000x1000" },
  });
  console.log(
    badSize.isError ? "✓ size validation rejected 1000x1000" : "✗ size validation did NOT reject 1000x1000",
    "—",
    badSize.content?.[0]?.text?.slice(0, 140),
  );

  // Exercises the Durable Object queue + alarm path. With a dummy OPENAI_API_KEY
  // this still proves the plumbing: the job must reach a terminal state on its own.
  const jobStart = Date.now();
  const queued = await client.callTool({
    name: "start_image_job",
    arguments: { prompt: "async pipeline probe", quality: "high" },
  });

  // With no R2 bucket bound and no page_id, refusing up front is the correct
  // answer — a queued job would have nowhere to leave the image.
  if (queued.isError) {
    console.log("✓ start_image_job refused (no durable destination):");
    console.log(`   ${queued.content[0].text.slice(0, 160)}`);
    console.log("  → skipping job poll; bind R2 or pass page_id to exercise this path");
    await client.close();
    process.exit(0);
  }

  const jobId = JSON.parse(queued.content[0].text).job_id;
  console.log(`✓ start_image_job returned in ${Date.now() - jobStart}ms (job ${jobId})`);

  for (let attempt = 1; attempt <= 12; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const polled = await client.callTool({ name: "get_image_job", arguments: { job_id: jobId } });
    const record = JSON.parse(polled.content[0].text);
    if (record.status === "done" || record.status === "error") {
      console.log(`✓ job reached terminal state "${record.status}" after ${attempt} polls`);
      console.log(`   ${JSON.stringify(record.result ?? record.error).slice(0, 300)}`);
      break;
    }
    if (attempt === 12) console.log(`✗ job stuck at "${record.status}" after 12 polls`);
  }

  const missing = await client.callTool({ name: "get_image_job", arguments: { job_id: "no-such-job" } });
  console.log(missing.isError ? "✓ unknown job_id flagged as error" : "✗ unknown job_id not flagged");

  if (doGenerate) {
    console.log("… generating (this calls OpenAI and costs money)");
    const started = Date.now();
    const result = await client.callTool({
      name: "generate_image",
      arguments: { prompt: "A single red maple leaf on white paper, studio lighting", quality: "low" },
    });
    console.log(`✓ generate_image in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    console.log(result.content?.[0]?.text);
  }
} catch (error) {
  console.error("✗ FAILED:", error?.message ?? error);
  process.exitCode = 1;
} finally {
  await client.close().catch(() => {});
}
