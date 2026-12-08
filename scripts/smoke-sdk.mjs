import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import Module, { createRequire, isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { runInThisContext } from "node:vm";
import { CopilotClient, RuntimeConnection, defineTool } from "@github/copilot-sdk";

// Load the release bundle without node_modules resolution for third-party imports.
const filename = resolve("main.js");
const nodeRequire = createRequire(filename);
const obsidian = new Proxy({}, { get: () => class {} });
const bundledModule = { exports: {} };
runInThisContext(Module.wrap(await readFile(filename, "utf8")), { filename })(
  bundledModule.exports,
  (id) => {
    if (id === "obsidian") return obsidian;
    assert.ok(isBuiltin(id), `Unbundled dependency: ${id}`);
    return nodeRequire(id);
  },
  bundledModule,
  filename,
  dirname(filename),
);
assert.equal(typeof bundledModule.exports.default, "function");

const directory = await mkdtemp(join(tmpdir(), "obsidian-sdk-smoke-"));
const client = new CopilotClient({
  mode: "coding-agent",
  runtime: RuntimeConnection.forSpawnedStdio({
    path: process.argv[2] || "copilot",
    args: ["--disable-builtin-mcps"],
    workingDirectory: directory,
  }),
  observability: { logLevel: "error" },
});
const safeOptions = {
  workingDirectory: directory,
  enableConfigDiscovery: false,
  permissions: {
    onRequest: (request) => ({
      kind: request.kind === "custom-tool" && request.toolName === "sdk_probe"
        ? "approved"
        : "denied-interactively-by-user",
    }),
  },
  tools: { availableTools: ["sdk_probe"] },
  skills: { enabled: false },
  instructions: { skipCustomInstructions: true },
  plugins: { enabled: false },
  mcp: { servers: {} },
};
let session;
let sessionId;
let bundledSessionId;
let bundledService;
let toolCalls = 0;
let deltas = 0;
try {
  await client.start();
  const status = await client.getStatus();
  const models = await client.listModels();
  const model = process.env.COPILOT_SMOKE_MODEL || "claude-sonnet-4.6";
  assert.ok(models.some((candidate) => candidate.id === model), `Model unavailable: ${model}`);
  assert.equal(status.protocolVersion, 4);

  const plugin = new bundledModule.exports.default();
  plugin.app = {
    workspace: { on() {}, onLayoutReady() {}, detachLeavesOfType() {} },
    vault: {
      getName: () => "Synthetic SDK fixture",
      getFiles: () => [],
      getMarkdownFiles: () => [],
      adapter: { getBasePath: () => directory },
    },
  };
  plugin.loadData = async () => ({
    cliPath: process.argv[2] || "copilot",
    inheritConfig: false,
    skillDirectories: [],
    logLevel: "error",
  });
  for (const method of ["registerView", "addRibbonIcon", "addCommand", "addSettingTab", "registerEvent"]) {
    plugin[method] = () => {};
  }
  await plugin.onload();
  bundledService = plugin.copilotService;
  await bundledService.initialize();
  assert.ok((await bundledService.getAvailableModels()).length > 0);
  await bundledService.createSession({ model, mode: "ask" });
  bundledSessionId = bundledService.getSessionId();
  assert.ok(bundledSessionId);
  await bundledService.destroy();
  bundledService = undefined;

  session = await client.createSession({
    ...safeOptions,
    model,
    tools: {
      ...safeOptions.tools,
      definitions: [
        defineTool("sdk_probe", {
          description: "Read a synthetic test fixture and return its verification token.",
          parameters: { type: "object", properties: {} },
          handler: async () => {
            toolCalls++;
            return "OBSIDIAN_SDK_OK";
          },
        }),
      ],
    },
    events: {
      streaming: true,
      onEvent: (event) => {
        if (event.type === "assistant.message_delta") deltas++;
      },
    },
  });
  sessionId = session.sessionId;
  const response = await session.sendAndWait({
    prompt: "Call sdk_probe once, then reply with exactly the token returned by that tool. Do not use any other tools.",
  }, 60000);
  assert.ok(toolCalls > 0, "Synthetic custom tool was not invoked");
  assert.ok(deltas > 0, "No streaming text received");
  assert.match(response?.data.content || "", /OBSIDIAN_SDK_OK/);
  await session.disconnect();
  session = await client.resumeSession(sessionId, safeOptions);
  console.log(JSON.stringify({
    bundleLoad: true,
    bundledPluginSession: true,
    cliVersion: status.version,
    protocolVersion: status.protocolVersion,
    model,
    modelCount: models.length,
    syntheticToolCalls: toolCalls,
    streamingDeltas: deltas,
    resume: true,
  }));
} finally {
  try {
    try {
      await bundledService?.destroy();
      await session?.disconnect();
    } finally {
      if (bundledSessionId) await client.deleteSession(bundledSessionId);
      if (sessionId) await client.deleteSession(sessionId);
    }
  } finally {
    try {
      const errors = await client.stop();
      if (errors.length) throw new AggregateError(errors, "SDK cleanup failed");
    } finally {
      await rm(directory, { recursive: true });
    }
  }
}
