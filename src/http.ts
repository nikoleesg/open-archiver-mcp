import { createHash, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { requestApiKey } from "./context.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

// Stateless Streamable HTTP: every POST gets a fresh McpServer and transport, so there
// is no session map to grow, expire or leak. Every tool is a plain API call, so
// nothing needs to survive between requests.

export type HttpConfig = {
  host: string;
  port: number;
  allowedHosts: Set<string> | null;
  bearerDigest: Buffer | null;
  cfAccess: { issuer: string; audience: string; certsUrl: string } | null;
  authDisabled: boolean;
  maxBodyBytes: number;
  // Set when OPENARCHIVER_KEY_SOURCE=header: the lower-case header carrying each
  // request's OpenArchiver API key.
  keyHeader: string | null;
};

const MCP_PATH = "/mcp";
const HEALTH_PATH = "/health";
const MIN_TOKEN_LENGTH = 32;

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function httpConfigFromEnv(
  env: NodeJS.ProcessEnv,
  keyFromHeader = false,
): HttpConfig {
  let keyHeader: string | null = null;
  if (keyFromHeader) {
    keyHeader = (env.OPENARCHIVER_KEY_HEADER || "x-openarchiver-key")
      .trim()
      .toLowerCase();
    if (!/^[a-z0-9-]+$/.test(keyHeader) || keyHeader === "authorization")
      throw new Error(
        "OPENARCHIVER_KEY_HEADER must be a plain header name other than Authorization",
      );
  }
  const host = env.MCP_HTTP_HOST || "127.0.0.1";
  const port = Number.parseInt(env.MCP_HTTP_PORT ?? "9000", 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error("MCP_HTTP_PORT must be an integer from 0 to 65535");

  const allowedHosts = env.MCP_ALLOWED_HOSTS
    ? new Set(
        env.MCP_ALLOWED_HOSTS.split(",")
          .map((value) => value.trim().toLowerCase())
          .filter(Boolean),
      )
    : null;

  const token = env.MCP_BEARER_TOKEN;
  if (token !== undefined && token.length < MIN_TOKEN_LENGTH)
    throw new Error(
      `MCP_BEARER_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters`,
    );

  const team = env.CF_ACCESS_TEAM_DOMAIN?.trim().replace(/\/+$/, "");
  const audience = env.CF_ACCESS_AUD?.trim();
  if (Boolean(team) !== Boolean(audience))
    throw new Error(
      "CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD must be set together",
    );
  let cfAccess: HttpConfig["cfAccess"] = null;
  if (team && audience) {
    if (!/^[a-z0-9.-]+$/i.test(team))
      throw new Error(
        "CF_ACCESS_TEAM_DOMAIN must be a bare host name, e.g. team.cloudflareaccess.com",
      );
    cfAccess = {
      issuer: `https://${team}`,
      audience,
      certsUrl:
        env.CF_ACCESS_CERTS_URL || `https://${team}/cdn-cgi/access/certs`,
    };
  }

  const authMode = env.MCP_AUTH;
  if (authMode !== undefined && authMode !== "none")
    throw new Error('MCP_AUTH accepts only "none"');
  const authDisabled = authMode === "none";
  if (authDisabled && (token !== undefined || cfAccess))
    throw new Error(
      "MCP_AUTH=none conflicts with MCP_BEARER_TOKEN or CF_ACCESS_* settings",
    );
  // In header mode the OpenArchiver key is itself the credential: OpenArchiver
  // rejects a wrong one. The other methods stay available as an extra layer.
  if (!authDisabled && !keyHeader && token === undefined && !cfAccess)
    throw new Error(
      "HTTP mode needs MCP_BEARER_TOKEN, CF_ACCESS_TEAM_DOMAIN + CF_ACCESS_AUD, OPENARCHIVER_KEY_SOURCE=header, or an explicit MCP_AUTH=none",
    );

  const maxBodyBytes = Number.parseInt(env.MCP_MAX_BODY_BYTES ?? "1048576", 10);
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1024)
    throw new Error("MCP_MAX_BODY_BYTES must be an integer of at least 1024");

  return {
    host,
    port,
    allowedHosts,
    bearerDigest: token === undefined ? null : digest(token),
    cfAccess,
    authDisabled,
    maxBodyBytes,
    keyHeader,
  };
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) {
  res
    .writeHead(status, { "Content-Type": "application/json", ...headers })
    .end(JSON.stringify(body));
}

function rpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
) {
  sendJson(res, status, { jsonrpc: "2.0", error: { code, message }, id: null });
}

function hostName(header: string | undefined): string | null {
  if (!header) return null;
  try {
    return new URL(`http://${header}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

class BodyTooLarge extends Error {}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) {
      reject(new BodyTooLarge());
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new BodyTooLarge());
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function makeAuthenticator(config: HttpConfig) {
  const jwks = config.cfAccess
    ? createRemoteJWKSet(new URL(config.cfAccess.certsUrl))
    : null;

  return async (req: IncomingMessage): Promise<string | null> => {
    if (config.authDisabled) return "none";
    if (config.keyHeader && !config.bearerDigest && !config.cfAccess)
      return "openarchiver-key";

    const bearer = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? "");
    if (config.bearerDigest && bearer) {
      if (timingSafeEqual(digest(bearer[1]), config.bearerDigest))
        return "bearer";
    }

    const assertion = req.headers["cf-access-jwt-assertion"];
    if (jwks && config.cfAccess && typeof assertion === "string" && assertion) {
      try {
        await jwtVerify(assertion, jwks, {
          issuer: config.cfAccess.issuer,
          audience: config.cfAccess.audience,
          algorithms: ["RS256"],
        });
        return "cf-access";
      } catch (error) {
        console.error(
          `Rejected Cloudflare Access token: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return null;
  };
}

export async function startHttp(
  buildServer: () => McpServer,
  config: HttpConfig,
  toolset: string,
): Promise<Server> {
  const authenticate = makeAuthenticator(config);

  const httpServer = createServer(async (req, res) => {
    const path = (req.url ?? "/").split("?")[0];

    // Unauthenticated and host-agnostic so a container healthcheck on 127.0.0.1 works.
    // It reveals nothing beyond "the process is up".
    if (path === HEALTH_PATH) {
      if (req.method === "GET" || req.method === "HEAD")
        return sendJson(res, 200, { status: "ok" });
      return sendJson(
        res,
        405,
        { error: "Method not allowed" },
        { Allow: "GET" },
      );
    }

    if (config.allowedHosts) {
      const host = hostName(req.headers.host);
      if (!host || !config.allowedHosts.has(host))
        return rpcError(res, 403, -32000, "Forbidden: host not allowed");
    }

    if (path !== MCP_PATH) return sendJson(res, 404, { error: "Not found" });

    let authMethod: string | null;
    try {
      authMethod = await authenticate(req);
    } catch (error) {
      console.error("Authentication error:", error);
      return rpcError(res, 500, -32603, "Internal error");
    }
    if (!authMethod) return rpcError(res, 401, -32001, "Unauthorized");

    let apiKey: string | undefined;
    if (config.keyHeader) {
      const value = req.headers[config.keyHeader];
      apiKey = typeof value === "string" ? value.trim() : undefined;
      if (!apiKey)
        return rpcError(
          res,
          401,
          -32001,
          `Unauthorized: missing ${config.keyHeader} header`,
        );
    }

    // Stateless: no server-initiated SSE stream and no session to delete.
    if (req.method !== "POST")
      return sendJson(
        res,
        405,
        {
          jsonrpc: "2.0",
          error: { code: -32000, message: "Method not allowed" },
          id: null,
        },
        { Allow: "POST" },
      );

    let body: unknown;
    try {
      const raw = await readBody(req, config.maxBodyBytes);
      body = raw ? JSON.parse(raw) : undefined;
    } catch (error) {
      if (error instanceof BodyTooLarge)
        return rpcError(res, 413, -32000, "Request body too large");
      return rpcError(res, 400, -32700, "Parse error");
    }

    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      const handle = () => transport.handleRequest(req, res, body);
      await (apiKey === undefined
        ? handle()
        : requestApiKey.run(apiKey, handle));
    } catch (error) {
      console.error("MCP request failed:", error);
      if (!res.headersSent) rpcError(res, 500, -32603, "Internal error");
    }
  });

  httpServer.requestTimeout = 120_000;
  httpServer.headersTimeout = 30_000;

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(config.port, config.host, () => resolve());
  });

  const { port } = httpServer.address() as AddressInfo;
  const auth = config.authDisabled
    ? "NO AUTH"
    : [
        config.bearerDigest && "bearer",
        config.cfAccess && "cf-access",
        config.keyHeader && `openarchiver key from ${config.keyHeader}`,
      ]
        .filter(Boolean)
        .join(" + ");
  console.error(
    `OpenArchiver MCP Server listening on http://${config.host}:${port}${MCP_PATH} (${toolset} toolset, auth: ${auth})`,
  );

  const shutdown = () => {
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);

  return httpServer;
}
