import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Requests through the Worker's own entry point, each in its own request
 * context, to a sink behind a real binding that takes 200 ms a batch: what
 * production sees, and what a shared exporter got wrong. More requests run
 * at once than an exporter has send slots (4).
 */
const worker = (
  exports as unknown as {
    default: { fetch(input: string, init?: RequestInit): Promise<Response> };
  }
).default;

const BASE = "http://example.com/tracing-burst";

async function received(): Promise<string[]> {
  return (await worker.fetch(`${BASE}/stats`)).json();
}

/** Waits until every tag in `tags` has reached the sink. */
async function delivered(tags: readonly string[]) {
  await vi.waitFor(
    async () => {
      expect(await received()).toEqual(expect.arrayContaining([...tags]));
    },
    { timeout: 15_000, interval: 100 }
  );
}

function toolCall(tag: string) {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "echo",
      arguments: { tag },
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "burst", version: "1" },
        "io.modelcontextprotocol/clientCapabilities": {}
      }
    }
  });
}

async function callMcp(tag: string, query = "") {
  const response = await worker.fetch(`${BASE}/mcp${query}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": "echo"
    },
    body: toolCall(tag)
  });
  expect(await response.text()).toContain(tag);
}

async function callAgent(tag: string) {
  const response = await worker.fetch(`${BASE}/agent?tag=${tag}`, {
    method: "POST"
  });
  expect(await response.text()).toBe("ok");
}

const tags = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${prefix}-${index}`);

describe("tracing under concurrent requests", () => {
  beforeEach(async () => {
    await worker.fetch(`${BASE}/reset`, { method: "POST" });
  });

  it("delivers every MCP span from bursts of requests, then from requests one at a time", async () => {
    const bursts = [tags("mcp-a", 12), tags("mcp-b", 12), tags("mcp-c", 12)];
    for (const burst of bursts) {
      await Promise.all(burst.map((tag) => callMcp(tag)));
    }

    const sequential = tags("mcp-seq", 5);
    for (const tag of sequential) {
      await callMcp(tag);
    }

    await delivered([...bursts.flat(), ...sequential]);
  });

  it("keeps requests that pass no ctx from stopping later requests' spans", async () => {
    for (const tag of tags("noctx", 5)) {
      await callMcp(tag, "?noctx");
    }

    const later = tags("after-noctx", 6);
    await Promise.all(later.map((tag) => callMcp(tag)));

    await delivered(later);
  });

  it("delivers every agent span from bursts of requests sharing one tracing", async () => {
    const bursts = [tags("agent-a", 12), tags("agent-b", 12)];
    for (const burst of bursts) {
      await Promise.all(burst.map((tag) => callAgent(tag)));
    }

    const sequential = tags("agent-seq", 5);
    for (const tag of sequential) {
      await callAgent(tag);
    }

    await delivered([...bursts.flat(), ...sequential]);
  });

  it("delivers every span from many McpAgents sharing the isolate", async () => {
    const post = (body: string, sessionId?: string) =>
      worker.fetch(`${BASE}/agent-mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(sessionId && { "mcp-session-id": sessionId })
        },
        body
      });

    const sessions = await Promise.all(
      tags("session", 6).map(async () => {
        const response = await post(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 0,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "burst", version: "1" }
            }
          })
        );
        await response.text();
        return response.headers.get("mcp-session-id")!;
      })
    );

    const calls = sessions.flatMap((sessionId, index) =>
      tags(`do-${index}`, 3).map((tag) => ({ sessionId, tag }))
    );
    await Promise.all(
      calls.map(async ({ sessionId, tag }) => {
        const response = await post(
          JSON.stringify({
            jsonrpc: "2.0",
            id: tag,
            method: "tools/call",
            params: { name: "echo", arguments: { tag } }
          }),
          sessionId
        );
        expect(await response.text()).toContain(tag);
      })
    );

    await delivered(calls.map(({ tag }) => tag));
  });
});
