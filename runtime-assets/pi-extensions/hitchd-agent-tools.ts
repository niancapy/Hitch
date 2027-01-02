type Tool = { name: string; description: string; inputSchema: object };
type Pi = {
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    parameters: object;
    execute(id: string, args: object, signal?: AbortSignal): Promise<unknown>;
  }): void;
};

export default async function (pi: Pi) {
  const url = process.env.HITCH_TOOL_BROKER_URL;
  const token = process.env.HITCH_TOOL_BROKER_TOKEN;
  if (!url || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url) || !token) {
    throw new Error("Missing Hitch session tool broker");
  }
  const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
  const list = await fetch(url + "/internal/bot-tools", {
    headers, redirect: "error", signal: AbortSignal.timeout(5000),
  });
  if (!list.ok) throw new Error("Hitch tools unavailable (" + list.status + ")");
  const { tools } = (await list.json()) as { tools: Tool[] };
  // The session broker grants ticket_* only to Direct roots. BotHome loads the ticket pack.
  for (const { name, description, inputSchema } of tools) {
    pi.registerTool({
      name, label: name, description, parameters: inputSchema,
      async execute(_id, args, signal) {
        const reply = await fetch(url + "/internal/bot-tool", {
          method: "POST", headers, redirect: "error", signal,
          body: JSON.stringify({ name, arguments: args }),
        });
        if (!reply.ok) throw new Error("Hitch tool failed (" + reply.status + ")");
        const result = (await reply.json()) as { error?: string };
        const text = JSON.stringify(result);
        if (result.error) throw new Error(text);
        return { content: [{ type: "text", text }], details: result };
      },
    });
  }
}
