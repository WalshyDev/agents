import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * A small customer-support MCP server: documentation search, tickets and
 * projects. The data is in memory, so the example runs without any setup.
 */

type Project = { id: string; name: string; plan: string };
type Ticket = {
  id: string;
  project: string;
  title: string;
  status: "open" | "pending" | "solved";
  priority: "low" | "normal" | "urgent";
};

const PROJECTS: Project[] = [
  { id: "storefront", name: "Storefront", plan: "Business" },
  { id: "billing-api", name: "Billing API", plan: "Enterprise" },
  { id: "docs-site", name: "Docs site", plan: "Free" }
];

const DOCS = [
  {
    title: "Rotate an API token",
    url: "https://support.example.com/docs/api-tokens",
    body: "Create a new token, deploy it, then revoke the old token from the dashboard."
  },
  {
    title: "Why was my card declined?",
    url: "https://support.example.com/docs/billing-declines",
    body: "Declines usually come from the issuing bank. Retry with 3-D Secure or another card."
  },
  {
    title: "Custom domains and TLS",
    url: "https://support.example.com/docs/custom-domains",
    body: "Point a CNAME at your project and certificates are issued within minutes."
  },
  {
    title: "Rate limits",
    url: "https://support.example.com/docs/rate-limits",
    body: "The API allows 1,200 requests per five minutes per token. Back off on HTTP 429."
  }
];

// Isolate-local, like any in-memory state in a Worker: fine for a demo.
const tickets = new Map<string, Ticket>([
  [
    "T-1042",
    {
      id: "T-1042",
      project: "billing-api",
      title: "Webhooks arriving twice",
      status: "pending",
      priority: "normal"
    }
  ],
  [
    "T-1043",
    {
      id: "T-1043",
      project: "storefront",
      title: "Checkout times out for EU customers",
      status: "open",
      priority: "urgent"
    }
  ]
]);

function text(value: string): CallToolResult {
  return { content: [{ type: "text", text: value }] };
}

function toolError(value: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: value }] };
}

/** A new server for each request, as `createMcpHandler` expects. */
export function createSupportServer() {
  const server = new McpServer({ name: "support", version: "1.4.0" });

  server.registerTool(
    "search_docs",
    {
      description: "Search the support documentation",
      inputSchema: { query: z.string().describe("What to search for") }
    },
    async ({ query }) => {
      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      const matches = DOCS.filter((doc) =>
        words.some((word) =>
          `${doc.title} ${doc.body}`.toLowerCase().includes(word)
        )
      );

      if (matches.length === 0) {
        return text(`No articles match "${query}".`);
      }

      return text(
        matches
          .map((doc) => `## ${doc.title}\n${doc.body}\n${doc.url}`)
          .join("\n\n")
      );
    }
  );

  server.registerTool(
    "list_projects",
    {
      description: "List the customer's projects and their plans",
      inputSchema: {}
    },
    async () => text(JSON.stringify(PROJECTS, null, 2))
  );

  server.registerTool(
    "get_ticket",
    {
      description: "Look up a support ticket by its ID, such as T-1042",
      inputSchema: { id: z.string().describe("The ticket ID") }
    },
    async ({ id }) => {
      const ticket = tickets.get(id.toUpperCase());

      if (ticket === undefined) {
        return toolError(`Ticket ${id} does not exist.`);
      }

      return text(JSON.stringify(ticket, null, 2));
    }
  );

  server.registerTool(
    "create_ticket",
    {
      description:
        "Open a support ticket for one of the customer's projects. The ticketing backend is sometimes busy; retry when it says so.",
      inputSchema: {
        project: z.string().describe("A project ID from list_projects"),
        title: z.string().describe("A one-line summary of the problem"),
        priority: z.enum(["low", "normal", "urgent"]).default("normal")
      }
    },
    async ({ project, title, priority }) => {
      if (!PROJECTS.some((candidate) => candidate.id === project)) {
        return toolError(
          `Unknown project "${project}". Call list_projects for valid IDs.`
        );
      }

      // A flaky dependency, so the traces show tool errors next to successes.
      if (Math.random() < 0.25) {
        return toolError("The ticketing backend is busy. Try again.");
      }

      const id = `T-${1044 + tickets.size}`;
      tickets.set(id, { id, project, title, status: "open", priority });

      return text(`Opened ${id} for ${project}: ${title} (${priority}).`);
    }
  );

  return server;
}
