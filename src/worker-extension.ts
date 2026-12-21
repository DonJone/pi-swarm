/**
 * Pi extension loaded into every pi-swarm worker via `pi -e`.
 * Exposes native-aligned `swarm`, `swarm_post`, and `swarm_read` tools over
 * local Unix socket/named pipe IPC (`PI_SWARM_SOCKET`) or HTTP TCP/tunnel IPC (`PI_SWARM_IPC_URL`).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import http from "node:http";

interface HubTarget {
  ipcUrl?: string;
  socketPath?: string;
}

function callHub(
  target: HubTarget,
  token: string,
  endpoint: string,
  payload: Record<string, unknown>,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload ?? {});
    const headers = {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
      "x-pi-swarm-token": token,
    };

    const handleResponse = (res: http.IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        try {
          const parsed = JSON.parse(text);
          if (!parsed.ok) {
            reject(new Error(parsed.error || `IPC error (${res.statusCode})`));
            return;
          }
          resolve(parsed.data);
        } catch (err) {
          reject(new Error(`Invalid IPC response: ${(err as Error).message}`));
        }
      });
    };

    let req: http.ClientRequest;
    if (target.ipcUrl) {
      let url: URL;
      try {
        url = new URL(endpoint, target.ipcUrl);
      } catch (err) {
        reject(new Error(`Invalid PI_SWARM_IPC_URL "${target.ipcUrl}": ${(err as Error).message}`));
        return;
      }
      if (url.protocol !== "http:") {
        reject(new Error(`Unsupported PI_SWARM_IPC_URL protocol "${url.protocol}" (only http: is supported).`));
        return;
      }
      req = http.request(url, { method: "POST", headers, timeout: 30_000 }, handleResponse);
    } else {
      req = http.request(
        {
          socketPath: target.socketPath,
          path: endpoint,
          method: "POST",
          headers,
          timeout: 30_000,
        },
        handleResponse,
      );
    }

    req.on("timeout", () => req.destroy(new Error(`IPC request to ${endpoint} timed out`)));
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

function asTextResult(data: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
    details: typeof data === "object" && data !== null ? data : { value: data },
    ...(isError ? { isError: true } : {}),
  };
}

export default function piSwarmWorkerExtension(pi: ExtensionAPI) {
  const ipcUrl = process.env.PI_SWARM_IPC_URL?.trim() || undefined;
  const socketPath = process.env.PI_SWARM_SOCKET?.trim() || undefined;
  const token = process.env.PI_SWARM_TOKEN?.trim() || undefined;
  const selfName = process.env.PI_SWARM_MEMBER || "worker";
  const debug = process.env.PI_SWARM_DEBUG === "1";

  if ((!ipcUrl && !socketPath) || !token) {
    // A plain pi session with no PI_SWARM_* variables set at all is the
    // normal, expected case outside a swarm; stay quiet so standalone pi
    // usage is not cluttered with diagnostic noise. Only log when the user
    // asked for debug output, or when the config is partial (some but not
    // all PI_SWARM_* variables set), which usually signals a mistake.
    const hasPartialConfig = Boolean(
      process.env.PI_SWARM_IPC_URL || process.env.PI_SWARM_SOCKET || process.env.PI_SWARM_TOKEN || process.env.PI_SWARM_MEMBER,
    );
    if (debug || hasPartialConfig) {
      const missing = [
        !ipcUrl && !socketPath ? "PI_SWARM_SOCKET or PI_SWARM_IPC_URL" : null,
        !token ? "PI_SWARM_TOKEN" : null,
      ].filter(Boolean);
      console.error(
        `[NOTE] pi-swarm worker extension disabled: missing required env var(s) ${missing.join(", ")}. This session runs as a plain pi session.`,
      );
    }
    return;
  }

  const hubTarget: HubTarget = { ipcUrl, socketPath };

  const ThinkingLevelSchema = Type.Union([
    Type.Literal("off"),
    Type.Literal("minimal"),
    Type.Literal("low"),
    Type.Literal("medium"),
    Type.Literal("high"),
    Type.Literal("xhigh"),
    Type.Literal("max"),
  ]);

  pi.registerTool({
    name: "swarm",
    label: "Swarm",
    description:
      "Manage the swarm: check `status`, inspect cluster `nodes`, list `models`, `add` helper workers in your workspace (or `share`/`branch` of it), switch `model`/`thinking` for yourself or helpers you added, or `kill` helpers you added.",
    promptSnippet: "Manage swarm roster, nodes, helpers, and models (status, nodes, models, add, model, kill)",
    promptGuidelines: [
      `Use swarm(action="add") only for bounded subtasks; helpers work in your workspace (or share/branch) and should report back to @${selfName}.`,
      "Helpers added without an explicit model or thinking default to low thinking level.",
      "You may kill only helpers you added, and switch model/thinking only for yourself or helpers you added.",
    ],
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("status"),
        Type.Literal("nodes"),
        Type.Literal("models"),
        Type.Literal("add"),
        Type.Literal("model"),
        Type.Literal("kill"),
      ]),
      name: Type.Optional(Type.String({ description: "Worker roster name (or base name with n / unnamed tasks)." })),
      brief: Type.Optional(Type.String({ description: "Worker assignment, posted publicly on the board (for add)." })),
      n: Type.Optional(Type.Number({ description: "Number of homogeneous copies <name>-1..<name>-n (for add)." })),
      tasks: Type.Optional(
        Type.Array(
          Type.Union([
            Type.String(),
            Type.Object({
              name: Type.Optional(Type.String({ description: "Explicit helper name." })),
              brief: Type.Optional(Type.String({ description: "Per-helper assignment." })),
              task: Type.Optional(Type.String({ description: "Alias for brief." })),
              thinking: Type.Optional(ThinkingLevelSchema),
              model: Type.Optional(Type.String({ description: "Per-helper model spec override." })),
              workspace: Type.Optional(
                Type.Union([Type.Literal("inherit"), Type.Literal("share"), Type.Literal("branch")]),
              ),
              node: Type.Optional(Type.String({ description: "Target node ID or @tag override." })),
              fork: Type.Optional(Type.String({ description: "Existing worker name whose session to fork." })),
            }),
          ]),
          { description: "Parallel batch of string slices or heterogeneous task objects (for add)." },
        ),
      ),
      model: Type.Optional(
        Type.String({ description: 'Model spec (e.g. "provider/model:low") for add or model. Omit on add to use :low for helpers.' }),
      ),
      thinking: Type.Optional(
        Type.Union(
          [
            Type.Literal("off"),
            Type.Literal("minimal"),
            Type.Literal("low"),
            Type.Literal("medium"),
            Type.Literal("high"),
            Type.Literal("xhigh"),
            Type.Literal("max"),
          ],
          { description: "Shortcut thinking level for add or in-place model switching." },
        ),
      ),
      fork: Type.Optional(Type.String({ description: "Existing worker name whose session to fork (for add)." })),
      workspace: Type.Optional(
        Type.Union([Type.Literal("inherit"), Type.Literal("share"), Type.Literal("branch")], {
          description: '"inherit" (default), "share" (git worktree), or "branch" (isolated git clone).',
        }),
      ),
      node: Type.Optional(
        Type.String({ description: 'Optional target node ID or "@tag" for add or models (omit for automatic scheduling).' }),
      ),
      all: Type.Optional(Type.Boolean({ description: "For models: list all available models." })),
      reason: Type.Optional(Type.String({ description: "Why the model or thinking level is being switched (for model)." })),
    }),
    async execute(_toolCallId, params) {
      try {
        const data = await callHub(hubTarget, token, "/swarm", params as Record<string, unknown>);
        return asTextResult(data);
      } catch (err) {
        return asTextResult(`swarm(${params.action}) failed: ${(err as Error).message}`, true);
      }
    },
  });

  pi.registerTool({
    name: "swarm_post",
    label: "Swarm Post",
    description:
      "Post a message to the shared swarm board. Mention peers with @<name>, the coordinator with @coordinator, or everyone with @all to wake them.",
    promptSnippet: "Post a message to the shared swarm board with @mentions",
    promptGuidelines: [
      "Send handoffs and final reports with swarm_post; plain assistant text is not visible on the board.",
      "Do not @coordinator for routine progress; mention @coordinator only when DONE or [BLOCKED] (use `@coordinator [BLOCKED] <reason>` so all_idle wakes immediately), and mention only the exact peer who must act next.",
      "Keep posts concise (under ~1500 chars) with path:line evidence and verification results inline; write long specs or dumps to a file and post only the summary and path.",
    ],
    parameters: Type.Object({
      text: Type.String({ description: "Message text including @<name>, @coordinator, or @all." }),
    }),
    async execute(_toolCallId, params) {
      try {
        const data = await callHub(hubTarget, token, "/post", { text: params.text });
        return asTextResult(data);
      } catch (err) {
        return asTextResult(`swarm_post failed: ${(err as Error).message}`, true);
      }
    },
  });

  pi.registerTool({
    name: "swarm_read",
    label: "Swarm Read",
    description: "Read messages from the shared swarm board and advance your read cursor.",
    promptSnippet: "Read unread or recent messages from the shared swarm board",
    parameters: Type.Object({
      since_seq: Type.Optional(Type.Number({ description: "Return messages with seq > since_seq. Omit to read unread." })),
      limit: Type.Optional(Type.Number({ description: "Max messages to return (default 50)." })),
    }),
    async execute(_toolCallId, params) {
      try {
        const data = await callHub(hubTarget, token, "/read", params as Record<string, unknown>);
        return asTextResult(data);
      } catch (err) {
        return asTextResult(`swarm_read failed: ${(err as Error).message}`, true);
      }
    },
  });
}
