import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpServer as StatelessMcpServer } from "@modelcontextprotocol/server";
import { Agent } from "agents";
import { McpAgent } from "agents/mcp";
import { createMcpHandler, type McpTracingSetting } from "agents/mcp/server";

// The documented opt-out compiles as a plain class field.
export class QuietAgent extends Agent {
  mcpTracing = false;
}

export class QuietMcpAgent extends McpAgent {
  server = new McpServer({ name: "quiet", version: "1.0.0" });
  mcpTracing = false;

  async init() {}
}

// `true` asks for the defaults.
export class DefaultAgent extends Agent {
  mcpTracing = true;
}

// Options, with a per-tool function typed through the setting's type.
export class SelectiveMcpAgent extends McpAgent {
  server = new McpServer({ name: "selective", version: "1.0.0" });
  mcpTracing: McpTracingSetting = {
    storeArguments: (toolName) => toolName !== "login",
    storeResults: false,
    maxPayloadBytes: 16 * 1024
  };

  async init() {}
}

createMcpHandler(() => new StatelessMcpServer({ name: "s", version: "1" }), {
  mcpTracing: false
});
createMcpHandler(() => new StatelessMcpServer({ name: "s", version: "1" }), {
  mcpTracing: {
    redact: (toolName, { arguments: args, result, error }) => ({
      arguments: toolName === "login" ? undefined : args,
      result,
      error
    })
  }
});

export class WrongAgent extends Agent {
  // @ts-expect-error a string is not a tracing setting.
  mcpTracing = "off";
}
