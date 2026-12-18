import path from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ReviewAuthorization } from "../providers/providerRegistry.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { ElicitResultSchema, type ServerNotification, type ServerRequest } from "@modelcontextprotocol/sdk/types.js";

export function reviewLanguage(metadata?: Record<string, unknown>): "ru" | "en" {
  const hint = metadata?.["openai/locale"] ?? metadata?.locale ?? metadata?.["io.modelcontextprotocol/locale"];
  return typeof hint === "string" && !/^ru(?:$|[-_])/i.test(hint) ? "en" : "ru";
}

export async function createReviewAuthorization(
  server: McpServer,
  extra: RequestHandlerExtra<ServerRequest, ServerNotification>,
): Promise<ReviewAuthorization> {
  const capabilities = server.server.getClientCapabilities();
  const forms = capabilities?.elicitation;
  const language = reviewLanguage(extra._meta);
  const russian = language === "ru";
  if (!forms || (!forms.form && Object.keys(forms).length > 0)) {
    if (!russian) throw new Error("Review blocked. A client with manual MCP form elicitation is required.");
    throw new Error("Отправка остановлена. Для ручного подтверждения нужен клиент с поддержкой MCP elicitation/form.");
  }
  const options = { signal: extra.signal, relatedRequestId: extra.requestId };
  const configuredRoots = (process.env.CONSILIUM_ALLOWED_ROOTS ?? "").split(path.delimiter).filter(Boolean);
  const allowedRoots = capabilities.roots
    ? (await server.server.listRoots(undefined, options)).roots.map((root) => fileURLToPath(root.uri))
    : configuredRoots.length ? configuredRoots : [process.cwd()];
  const clientName = server.server.getClientVersion()?.name.toLowerCase() ?? "";
  return {
    initiatingProvider: clientName.includes("codex") ? "codex"
      : clientName.includes("claude") ? "claude"
        : clientName.includes("antigravity") ? "antigravity" : undefined,
    language,
    allowedRoots,
    signal: extra.signal,
    async confirm(message, signal) {
      // По спецификации пустой объект elicitation означает поддержку прежних форм без поля mode.
      const answer = await extra.sendRequest({ method: "elicitation/create", params: {
        ...(forms.form ? { mode: "form" as const } : {}),
        message,
        requestedSchema: {
          type: "object",
          properties: {
            sendReview: { type: "boolean", title: russian ? "Разрешаю эту отправку" : "Approve this review", default: false },
          },
          required: ["sendReview"],
        },
      } }, ElicitResultSchema, { signal, timeout: 120_000 });
      return answer.action === "accept" && answer.content?.sendReview === true;
    },
    async onDispatch(message) {
      const progressToken = extra._meta?.progressToken;
      if (progressToken === undefined) return;
      await extra.sendNotification({
        method: "notifications/progress", params: { progressToken, progress: 0, message },
      });
    },
  };
}
