import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CreateMessageRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { parseArgs } from "node:util";
import { createBugsprayMcpServer } from "../apps/server/src/mcp.js";
import { createLocalSuiteSamplingHost } from "../apps/server/src/suite-planning-local-ai.js";
import { planningCandidateSchema } from "../apps/shared/suite-planning-coordinator.js";

// A local MCP sampling host, using the same registered tool and API connection as
// normal Bugspray MCP. No execution/approval/dispatch tools are invoked here.
const { values } = parseArgs({ options: { repository: { type: "string" }, pr: { type: "string" }, candidate: { type: "string" }, account: { type: "string" }, save: { type: "boolean", default: false } } });
if (!values.account) throw new Error("Pass --account explicitly; verify normal Wrangler sign-in first. This consumes Workers AI quota.");
const request = planningCandidateSchema.parse({ repository: values.repository, pr: Number(values.pr), candidate: values.candidate });
const server = createBugsprayMcpServer();
const host = await createLocalSuiteSamplingHost(values.account);
const client = new Client({ name: "bugspray-workers-ai-suite-host", version: "1.0.0" }, { capabilities: { sampling: {} } });
client.setRequestHandler(CreateMessageRequestSchema, (request, extra) => host.sampler.createMessage(request.params, { signal: extra.signal }));
const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
try {
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const result = await client.callTool({ name: values.save ? "plan_and_save_pr_suites" : "plan_pr_suites", arguments: request }, undefined, { timeout: 120_000 });
  console.log(JSON.stringify({ result: result.structuredContent, host: host.evidence, isError: result.isError ?? false }, null, 2));
} finally { await Promise.all([client.close(), server.close(), host.dispose()]); }
