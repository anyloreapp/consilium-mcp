import http from "node:http";
import { ConsiliumProviderRegistry } from "../providers/providerRegistry.js";
import type { PersistedConsiliumState } from "../types.js";
import { loadBundledUiHtmlContent } from "./mcpServer.js";
import { ConsiliumStateStore } from "./stateStore.js";

/**
 * Опциональный локальный веб-сервер (только 127.0.0.1) для пользователей консольных CLI
 * (claude, codex, agy в терминале): отдаёт тот же самый UI-бандл и синхронизирует общий state.json.
 */
export async function startLocalWebControlPanel(requestedPort = 4747): Promise<{
  url: string;
  server: http.Server;
}> {
  const stateStore = new ConsiliumStateStore();
  const registry = new ConsiliumProviderRegistry(stateStore);

  const readJsonBody = (request: http.IncomingMessage): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      request.on("data", (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > 512 * 1024) {
          reject(new Error("Payload too large"));
          request.destroy();
          return;
        }
        chunks.push(chunk);
      });
      request.on("end", () => {
        try {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve(text.length > 0 ? JSON.parse(text) : {});
        } catch (parseError) {
          reject(parseError);
        }
      });
      request.on("error", reject);
    });

  const server = http.createServer(async (request, response) => {
    try {
      const method = request.method ?? "GET";
      const urlPath = (request.url ?? "/").split("?")[0];

      if (method === "GET" && urlPath === "/") {
        const html = loadBundledUiHtmlContent();
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        response.end(html);
        return;
      }

      if (method === "GET" && urlPath === "/api/state") {
        const providers = await registry.listProviderStatuses(false);
        const state = stateStore.loadState();
        response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({ viewType: "panel", providers, state }));
        return;
      }

      if (method === "POST" && urlPath === "/api/refresh") {
        const providers = await registry.listProviderStatuses(true);
        const state = stateStore.loadState();
        response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({ viewType: "panel", providers, state }));
        return;
      }

      if (method === "POST" && urlPath === "/api/save") {
        const body = (await readJsonBody(request)) as Partial<PersistedConsiliumState>;
        const updatedState = stateStore.updateState((current) => ({
          ...current,
          selectionMode: body.selectionMode ?? current.selectionMode,
          activeReviewer: body.activeReviewer ?? current.activeReviewer,
          councilReviewers:
            Array.isArray(body.councilReviewers) && body.councilReviewers.length > 0
              ? body.councilReviewers
              : current.councilReviewers,
          preferredReviewMode: body.preferredReviewMode ?? current.preferredReviewMode,
          redactSecrets:
            typeof body.redactSecrets === "boolean"
              ? body.redactSecrets
              : current.redactSecrets,
        }));
        const providers = await registry.listProviderStatuses(false);
        response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({ viewType: "panel", providers, state: updatedState }));
        return;
      }

      response.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: "Not found" }));
    } catch (serverError) {
      const diagnosticMessage =
        serverError instanceof Error ? serverError.message : String(serverError);
      process.stderr.write(`[consilium-mcp ui] Request error: ${diagnosticMessage}\n`);
      response.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: "Internal server error" }));
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, "127.0.0.1", () => {
      const address = server.address();
      const boundPort =
        typeof address === "object" && address ? address.port : requestedPort;
      resolve({
        url: `http://127.0.0.1:${boundPort}`,
        server,
      });
    });
  });
}
