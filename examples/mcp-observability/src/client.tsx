import { useAgentChat } from "@cloudflare/ai-chat/react";
import {
  Badge,
  Button,
  Empty,
  InputArea,
  PoweredByCloudflare,
  Surface,
  Text
} from "@cloudflare/kumo";
import {
  ChartLineUpIcon,
  GearIcon,
  InfoIcon,
  MoonIcon,
  PaperPlaneRightIcon,
  StopIcon,
  SunIcon,
  TrashIcon,
  WrenchIcon,
  XCircleIcon
} from "@phosphor-icons/react";
import { code } from "@streamdown/code";
import type { MCPServersState } from "agents";
import { useAgent } from "agents/react";
import { getToolName, isToolUIPart, type UIMessage } from "ai";
import { useCallback, useEffect, useRef, useState } from "react";
import { Streamdown } from "streamdown";

type ConnectionStatus = "connecting" | "connected" | "disconnected";

const SUGGESTIONS = [
  "How do I rotate an API token?",
  "What is the status of ticket T-1042?",
  "Checkout is down on the storefront. Open an urgent ticket.",
  "Which projects do I have, and on which plans?"
];

function ConnectionIndicator({ status }: { status: ConnectionStatus }) {
  const dot =
    status === "connected"
      ? "bg-green-500"
      : status === "connecting"
        ? "bg-yellow-500"
        : "bg-red-500";
  const label =
    status === "connected"
      ? "Connected"
      : status === "connecting"
        ? "Connecting..."
        : "Disconnected";

  return (
    <output className="flex items-center gap-2">
      <span className={`size-2 rounded-full ${dot}`} />
      <span className="text-xs text-kumo-subtle">{label}</span>
    </output>
  );
}

function ModeToggle() {
  const [mode, setMode] = useState(
    () => localStorage.getItem("theme") || "light"
  );

  useEffect(() => {
    document.documentElement.setAttribute("data-mode", mode);
    document.documentElement.style.colorScheme = mode;
    localStorage.setItem("theme", mode);
  }, [mode]);

  return (
    <Button
      variant="ghost"
      shape="square"
      aria-label="Toggle theme"
      onClick={() =>
        setMode((current) => (current === "light" ? "dark" : "light"))
      }
      icon={mode === "light" ? <MoonIcon size={16} /> : <SunIcon size={16} />}
    />
  );
}

function getMessageText(message: UIMessage): string {
  return message.parts
    .filter((part) => part.type === "text")
    .map((part) => (part as { type: "text"; text: string }).text)
    .join("");
}

/** Text and reasoning parts use `state: streaming` with empty `text` until the first delta. */
function shouldShowStreamedTextPart(part: {
  text: string;
  state?: "streaming" | "done";
}): boolean {
  return part.text.length > 0 || part.state === "streaming";
}

function formatToolOutput(output: unknown): string {
  return typeof output === "string" ? output : JSON.stringify(output, null, 2);
}

function ToolPart({ part }: { part: UIMessage["parts"][number] }) {
  if (!isToolUIPart(part)) return null;

  const toolName = getToolName(part);
  const output = (part as { output?: unknown }).output;
  const errorText = (part as { errorText?: string }).errorText;
  const isRunning =
    part.state === "input-streaming" || part.state === "input-available";
  const isError = part.state === "output-error";

  return (
    <div className="flex justify-start">
      <Surface className="max-w-[85%] px-4 py-2.5 rounded-xl ring ring-kumo-line overflow-hidden">
        <div className="flex items-center gap-2 mb-1">
          {isError ? (
            <XCircleIcon size={14} className="text-kumo-inactive" />
          ) : (
            <GearIcon
              size={14}
              className={`text-kumo-inactive ${isRunning ? "animate-spin" : ""}`}
            />
          )}
          <Text size="xs" variant="secondary" bold>
            {isRunning ? `Running ${toolName}...` : toolName}
          </Text>
          {part.state === "output-available" && (
            <Badge variant="secondary">Done</Badge>
          )}
          {isError && <Badge variant="destructive">Error</Badge>}
        </div>
        {part.input != null && (
          <div className="mt-2">
            <span className="text-[10px] uppercase tracking-wider text-kumo-inactive font-semibold">
              Input
            </span>
            <pre className="mt-1 p-2 rounded-lg bg-kumo-elevated text-xs font-mono text-kumo-subtle overflow-x-auto max-h-40 overflow-y-auto whitespace-pre-wrap break-all">
              {JSON.stringify(part.input, null, 2)}
            </pre>
          </div>
        )}
        {errorText && (
          <div className="mt-2">
            <span className="text-[10px] uppercase tracking-wider text-red-400 font-semibold">
              Error
            </span>
            <pre className="mt-1 p-2 rounded-lg bg-red-50 text-xs font-mono text-red-600 overflow-x-auto max-h-40 overflow-y-auto whitespace-pre-wrap break-all">
              {errorText}
            </pre>
          </div>
        )}
        {output != null && (
          <div className="mt-2">
            <span className="text-[10px] uppercase tracking-wider text-kumo-inactive font-semibold">
              Output
            </span>
            <pre className="mt-1 p-2 rounded-lg bg-kumo-elevated text-xs font-mono text-kumo-subtle overflow-x-auto max-h-60 overflow-y-auto whitespace-pre-wrap break-all">
              {formatToolOutput(output)}
            </pre>
          </div>
        )}
      </Surface>
    </div>
  );
}

export default function App() {
  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>("connecting");
  const [input, setInput] = useState("");
  const [mcpState, setMcpState] = useState<MCPServersState>({
    prompts: [],
    resources: [],
    servers: {},
    tools: []
  });
  const messagesEndRef = useRef<HTMLDivElement>(null);

  const agent = useAgent({
    agent: "SupportAgent",
    onOpen: useCallback(() => setConnectionStatus("connected"), []),
    onClose: useCallback(() => setConnectionStatus("disconnected"), []),
    onMcpUpdate: useCallback((state: MCPServersState) => setMcpState(state), [])
  });

  const { messages, sendMessage, clearHistory, status, stop } = useAgentChat({
    agent
  });
  const isStreaming = status === "streaming" || status === "submitted";
  const isConnected = connectionStatus === "connected";

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const send = (text = input) => {
    if (!text.trim() || isStreaming) return;

    setInput("");
    void sendMessage({ role: "user", parts: [{ type: "text", text }] });
  };

  const servers = Object.values(mcpState.servers);

  return (
    <div className="flex flex-col h-screen bg-kumo-elevated">
      <header className="px-5 py-4 bg-kumo-base border-b border-kumo-line">
        <div className="max-w-3xl mx-auto flex items-center justify-between">
          <div className="flex items-center gap-3">
            <ChartLineUpIcon
              size={22}
              weight="bold"
              className="text-kumo-accent"
            />
            <h1 className="text-lg font-semibold text-kumo-default">
              MCP Observability
            </h1>
          </div>
          <div className="flex items-center gap-3">
            <ConnectionIndicator status={connectionStatus} />
            <ModeToggle />
            <Button
              variant="secondary"
              icon={<TrashIcon size={16} />}
              onClick={clearHistory}
            >
              Clear
            </Button>
          </div>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto">
        <div className="max-w-3xl mx-auto px-5 py-6 space-y-5">
          <Surface className="p-4 rounded-xl ring ring-kumo-line">
            <div className="flex gap-3">
              <InfoIcon
                size={20}
                weight="bold"
                className="text-kumo-accent shrink-0 mt-0.5"
              />
              <div>
                <Text size="sm" bold>
                  One trace from the agent to the MCP server
                </Text>
                <span className="mt-1 block">
                  <Text size="xs" variant="secondary">
                    This agent answers with tools from a support MCP server in
                    the same Worker. Both send OpenTelemetry spans through the
                    OTLP binding: the agent's turn, model calls and tool calls,
                    and the server's span for each MCP request, joined by the
                    traceparent the client sends in _meta. Ask a question, then
                    open the trace in the Cloudflare dashboard.
                  </Text>
                </span>
              </div>
            </div>
          </Surface>

          {servers.length > 0 && (
            <div className="flex items-center gap-2">
              <WrenchIcon
                size={16}
                weight="bold"
                className="text-kumo-subtle"
              />
              <Text size="xs" variant="secondary">
                {mcpState.tools.length} tools from
              </Text>
              {servers.map((server) => (
                <Badge
                  key={server.name}
                  variant={server.state === "ready" ? "primary" : "secondary"}
                >
                  {server.name}
                </Badge>
              ))}
            </div>
          )}

          {messages.length === 0 && (
            <Empty
              icon={<ChartLineUpIcon size={32} />}
              title="Ask the support agent"
              description="Each answer records a trace you can open in Workers Observability."
              contents={
                <div className="flex flex-wrap justify-center gap-2">
                  {SUGGESTIONS.map((suggestion) => (
                    <Button
                      key={suggestion}
                      variant="secondary"
                      size="sm"
                      disabled={!isConnected}
                      onClick={() => send(suggestion)}
                    >
                      {suggestion}
                    </Button>
                  ))}
                </div>
              }
            />
          )}

          {messages.map((message, index) => {
            if (message.role === "user") {
              return (
                <div key={message.id} className="flex justify-end">
                  <div className="max-w-[85%] px-4 py-2.5 rounded-2xl rounded-br-md bg-kumo-contrast text-kumo-inverse leading-relaxed">
                    {getMessageText(message)}
                  </div>
                </div>
              );
            }

            const isLastAssistant = index === messages.length - 1;

            return (
              <div key={message.id} className="space-y-2">
                {message.parts.map((part, partIndex) => {
                  if (part.type === "text") {
                    if (!shouldShowStreamedTextPart(part)) return null;

                    const isLastTextPart = message.parts
                      .slice(partIndex + 1)
                      .every((next) => next.type !== "text");

                    return (
                      <div key={partIndex} className="flex justify-start">
                        <div className="max-w-[85%] px-4 py-2.5 rounded-2xl rounded-bl-md bg-kumo-base text-kumo-default leading-relaxed">
                          <Streamdown
                            className="sd-theme min-h-[1.25em]"
                            plugins={{ code }}
                            controls={false}
                            isAnimating={
                              isLastAssistant && isLastTextPart && isStreaming
                            }
                          >
                            {part.text}
                          </Streamdown>
                        </div>
                      </div>
                    );
                  }

                  if (part.type === "reasoning") {
                    if (!shouldShowStreamedTextPart(part)) return null;

                    return (
                      <div key={partIndex} className="flex justify-start">
                        <Surface className="max-w-[85%] px-4 py-2.5 rounded-xl ring ring-kumo-line opacity-70">
                          <Text size="xs" variant="secondary" bold>
                            Thinking
                          </Text>
                          <div className="mt-1 whitespace-pre-wrap text-xs text-kumo-subtle italic">
                            {part.text}
                          </div>
                        </Surface>
                      </div>
                    );
                  }

                  return <ToolPart key={partIndex} part={part} />;
                })}
              </div>
            );
          })}

          <div ref={messagesEndRef} />
        </div>
      </div>

      <div className="border-t border-kumo-line bg-kumo-base">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            send();
          }}
          className="max-w-3xl mx-auto px-5 py-4"
        >
          <div className="flex items-end gap-3 rounded-xl border border-kumo-line bg-kumo-base p-3 shadow-sm focus-within:ring-2 focus-within:ring-kumo-ring focus-within:border-transparent transition-shadow">
            <InputArea
              value={input}
              onValueChange={setInput}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  send();
                }
              }}
              placeholder="Try: What is the status of ticket T-1043?"
              disabled={!isConnected || isStreaming}
              rows={2}
              className="flex-1 !ring-0 focus:!ring-0 !shadow-none !bg-transparent !outline-none"
            />
            {isStreaming ? (
              <Button
                type="button"
                variant="secondary"
                shape="square"
                aria-label="Stop streaming"
                onClick={stop}
                icon={<StopIcon size={18} weight="fill" />}
                className="mb-0.5"
              />
            ) : (
              <Button
                type="submit"
                variant="primary"
                shape="square"
                aria-label="Send message"
                disabled={!input.trim() || !isConnected}
                icon={<PaperPlaneRightIcon size={18} />}
                className="mb-0.5"
              />
            )}
          </div>
        </form>
        <div className="flex justify-center pb-3">
          <PoweredByCloudflare href="https://developers.cloudflare.com/agents/" />
        </div>
      </div>
    </div>
  );
}
