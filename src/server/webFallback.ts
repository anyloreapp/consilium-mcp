import { randomBytes } from "node:crypto";
import { selectionSchema } from "../reviewSchemas.js";
import http from "node:http";
import { ConsiliumProviderRegistry, ReviewerUnavailableError } from "../providers/providerRegistry.js";
import { loadBundledUiHtmlContent } from "./mcpServer.js";
import { ConsiliumStateStore } from "./stateStore.js";
import { availableNetworkInterfaces, NetworkGuardError } from "../security/networkGuard.js";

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
  const sessionToken = randomBytes(32).toString("hex");
  let host = "";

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

      response.setHeader("Cache-Control", "no-store");
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
      if (request.headers.host !== host ||
          (request.headers.origin !== undefined && request.headers.origin !== "http://" + host) ||
          (method === "POST" && request.headers.origin !== "http://" + host)) {
        response.writeHead(403).end();
        return;
      }
      if (method === "GET" && urlPath === "/") {
        const html = loadBundledUiHtmlContent().replace(/<head>|<body>/, (tag) => `${tag}<meta name="consilium-session" content="${sessionToken}">`);
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        response.end(html);
        return;
      }

      if (request.headers["x-consilium-session"] !== sessionToken) {
        response.writeHead(403).end();
        return;
      }
      if (method === "GET" && urlPath === "/api/state") {
        const providers = await registry.listProviderStatuses(false);
        const state = stateStore.loadState();
        response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({ viewType: "panel", providers, state, interfaces: availableNetworkInterfaces() }));
        return;
      }

      if (method === "POST" && urlPath === "/api/refresh") {
        const providers = await registry.listProviderStatuses(true);
        const state = stateStore.loadState();
        response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({ viewType: "panel", providers, state, interfaces: availableNetworkInterfaces() }));
        return;
      }

      // Политика сети меняется только из локальной панели с проверкой сессии и Origin.
      if (method === "POST" && urlPath === "/api/network") {
        if (request.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
          response.writeHead(415).end();
          return;
        }
        const body = await readJsonBody(request).catch(() => null);
        const device = body && typeof body === "object" && "requiredVpnInterface" in body
          ? body.requiredVpnInterface : undefined;
        if (typeof device !== "string" || (device !== "" && !availableNetworkInterfaces().includes(device))) {
          response.writeHead(400).end();
          return;
        }
        const state = await stateStore.updateState((current) => ({ ...current, requiredVpnInterface: device }));
        response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({ state }));
        return;
      }

      if (method === "POST" && urlPath === "/api/save") {
        if (request.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
          response.writeHead(415).end();
          return;
        }
        const body = selectionSchema.safeParse(await readJsonBody(request).catch(() => null));
        if (!body.success) {
          response.writeHead(400).end();
          return;
        }
        const updatedState = await registry.savePanelSelection(body.data);
        const providers = await registry.listProviderStatuses();
        response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({ viewType: "panel", providers, state: updatedState }));
        return;
      }

      response.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: "Not found" }));
    } catch (serverError) {
      if (serverError instanceof NetworkGuardError) {
        response.writeHead(409, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: "vpnBlocked" }));
        return;
      }
      if (serverError instanceof ReviewerUnavailableError) {
        response.writeHead(409, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: serverError.message }));
        return;
      }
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
      host = `127.0.0.1:${boundPort}`;
      resolve({
        url: `http://127.0.0.1:${boundPort}`,
        server,
      });
    });
  });
}
