import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const TOKEN = "t".repeat(40);
const TEAM = "team.example.cloudflareaccess.com";
const AUD = "test-audience-tag";
const children = [];
const apiRequests = [];
let api;
let apiUrl;
let jwks;
let certsUrl;
let privateKey;

function listen(server) {
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve(`http://127.0.0.1:${server.address().port}`),
    ),
  );
}

before(async () => {
  api = http.createServer(async (request, response) => {
    apiRequests.push({ url: request.url, key: request.headers["x-api-key"] });
    if (request.headers["x-api-key"] === "rejected-key") {
      response.writeHead(401, { "content-type": "application/json" });
      return response.end(JSON.stringify({ message: "Invalid API key" }));
    }
    // Random latency so concurrent requests interleave.
    if (/[?&]keywords=k-/.test(request.url ?? ""))
      await sleep(Math.random() * 40);
    response.writeHead(200, { "content-type": "application/json" });
    const body = "x".repeat(5000) + "invoice" + "y".repeat(5000);
    response.end(
      JSON.stringify({
        total: 1,
        hits: [
          {
            id: "hit",
            body,
            _formatted: { body },
            _matchesPosition: { body: [{ start: 5000, length: 7 }] },
          },
        ],
      }),
    );
  });
  apiUrl = await listen(api);

  const keys = await generateKeyPair("RS256");
  privateKey = keys.privateKey;
  const publicJwk = {
    ...(await exportJWK(keys.publicKey)),
    kid: "k1",
    alg: "RS256",
  };
  jwks = http.createServer((_, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ keys: [publicJwk] }));
  });
  certsUrl = `${await listen(jwks)}/cdn-cgi/access/certs`;
});

after(async () => {
  for (const child of children) child.kill("SIGTERM");
  await new Promise((resolve) => api.close(resolve));
  await new Promise((resolve) => jwks.close(resolve));
});

function launch(env) {
  const child = spawn(process.execPath, [entry], {
    env: {
      PATH: process.env.PATH,
      OPENARCHIVER_API_KEY: "test-key",
      OPENARCHIVER_API_URL: apiUrl,
      TRANSPORT: "http",
      MCP_HTTP_PORT: "0",
      ...env,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  children.push(child);
  return new Promise((resolve, reject) => {
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      const match = /listening on (http:\/\/\S+)\/mcp/.exec(stderr);
      if (match) resolve({ base: match[1], child });
    });
    child.on("exit", (code) =>
      reject(
        Object.assign(new Error(`exited ${code}: ${stderr}`), { code, stderr }),
      ),
    );
  });
}

function exitOf(env) {
  return launch(env).then(
    () => assert.fail("server started but should have refused"),
    (error) => error,
  );
}

const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "http-test", version: "1.0.0" },
  },
};

function post(base, headers = {}, body = initialize) {
  return fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function client(base, headers) {
  const c = new Client({ name: "http-test", version: "1.0.0" });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers },
    }),
  );
  return c;
}

function accessToken(overrides = {}) {
  return new SignJWT({ email: "owner@example.com" })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(overrides.issuer ?? `https://${TEAM}`)
    .setAudience(overrides.audience ?? AUD)
    .setIssuedAt()
    .setExpirationTime(overrides.exp ?? "5m")
    .sign(privateKey);
}

test("refuses to start without an explicit auth decision", async () => {
  const error = await exitOf({});
  assert.equal(error.code, 1);
  assert.match(error.stderr, /needs MCP_BEARER_TOKEN/);
});

test("refuses short tokens, half-set Access config and conflicting modes", async () => {
  assert.match(
    (await exitOf({ MCP_BEARER_TOKEN: "short" })).stderr,
    /at least 32/,
  );
  assert.match(
    (await exitOf({ CF_ACCESS_TEAM_DOMAIN: TEAM })).stderr,
    /must be set together/,
  );
  assert.match(
    (await exitOf({ MCP_AUTH: "none", MCP_BEARER_TOKEN: TOKEN })).stderr,
    /conflicts/,
  );
  assert.match(
    (await exitOf({ TRANSPORT: "sse", MCP_AUTH: "none" })).stderr,
    /TRANSPORT/,
  );
});

test("bearer auth: rejects missing and wrong tokens, serves tools with the right one", async () => {
  const { base } = await launch({ MCP_BEARER_TOKEN: TOKEN });

  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  assert.equal(health.headers.get("access-control-allow-origin"), null);

  assert.equal((await post(base)).status, 401);
  assert.equal(
    (await post(base, { authorization: `Bearer ${"x".repeat(40)}` })).status,
    401,
  );
  assert.equal((await post(base, { authorization: TOKEN })).status, 401);

  const ok = await post(base, { authorization: `bearer ${TOKEN}` });
  assert.equal(ok.status, 200);
  assert.equal(
    ok.headers.get("mcp-session-id"),
    null,
    "stateless: no session id",
  );
  const init = await ok.json();
  assert.equal(init.result.serverInfo.name, "open-archiver-mcp");

  const c = await client(base, { authorization: `Bearer ${TOKEN}` });
  const tools = (await c.listTools()).tools.map((tool) => tool.name);
  assert.ok(tools.includes("search_emails"));
  assert.ok(!tools.includes("delete_user"), "core toolset by default");
  const before = apiRequests.length;
  const result = await c.callTool({
    name: "search_emails",
    arguments: { keywords: "invoice" },
  });
  assert.equal(result.isError, undefined);
  assert.equal(apiRequests.length, before + 1);
  assert.match(apiRequests.at(-1).url, /^\/api\/v1\/search\?keywords=invoice/);
  assert.doesNotMatch(
    apiRequests.at(-1).url,
    /bodyChars/,
    "bodyChars stays in the MCP",
  );
  assert.equal(apiRequests.at(-1).key, "test-key");
  const hit = JSON.parse(result.content[0].text).hits[0];
  assert.equal(hit._formatted, undefined);
  assert.equal(hit.bodyTruncated, true);
  assert.equal(hit.bodyLength, 10007);
  assert.ok(hit.body.includes("invoice") && hit.body.length <= 2002);
  const whole = await c.callTool({
    name: "search_emails",
    arguments: { keywords: "invoice", bodyChars: 0 },
  });
  assert.equal(JSON.parse(whole.content[0].text).hits[0].body.length, 10007);
  await c.close();
});

test("methods, paths and body size are constrained", async () => {
  const { base } = await launch({
    MCP_BEARER_TOKEN: TOKEN,
    MCP_MAX_BODY_BYTES: "2048",
  });
  const auth = { authorization: `Bearer ${TOKEN}` };

  const get = await fetch(`${base}/mcp`, { headers: auth });
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST");
  assert.equal(
    (await fetch(`${base}/mcp`, { method: "DELETE", headers: auth })).status,
    405,
  );
  assert.equal((await fetch(`${base}/other`, { headers: auth })).status, 404);
  assert.equal((await post(base, auth, "{not json")).status, 400);
  assert.equal(
    (await post(base, auth, JSON.stringify({ pad: "x".repeat(4096) }))).status,
    413,
  );
});

test("host allowlist rejects other Host headers but not the healthcheck", async () => {
  const { base } = await launch({
    MCP_AUTH: "none",
    MCP_ALLOWED_HOSTS: "open-archiver.mcp-server.example, 127.0.0.1",
  });
  assert.equal((await post(base)).status, 200, "127.0.0.1 is allowed");

  const port = new URL(base).port;
  const status = await new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: { host: "evil.example", "content-type": "application/json" },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode);
      },
    );
    request.on("error", reject);
    request.end(JSON.stringify(initialize));
  });
  assert.equal(status, 403);
});

test("Cloudflare Access: accepts a valid assertion, rejects wrong audience, issuer and expiry", async () => {
  const { base } = await launch({
    CF_ACCESS_TEAM_DOMAIN: TEAM,
    CF_ACCESS_AUD: AUD,
    CF_ACCESS_CERTS_URL: certsUrl,
  });
  const header = (token) => ({ "cf-access-jwt-assertion": token });

  assert.equal((await post(base)).status, 401);
  assert.equal((await post(base, header("not-a-jwt"))).status, 401);
  assert.equal(
    (await post(base, header(await accessToken({ audience: "other" })))).status,
    401,
  );
  assert.equal(
    (
      await post(
        base,
        header(
          await accessToken({ issuer: "https://evil.cloudflareaccess.com" }),
        ),
      )
    ).status,
    401,
  );
  const expired = Math.floor(Date.now() / 1000) - 60;
  assert.equal(
    (await post(base, header(await accessToken({ exp: expired })))).status,
    401,
  );

  const ok = await post(base, header(await accessToken()));
  assert.equal(ok.status, 200);

  const c = await client(base, header(await accessToken()));
  assert.ok((await c.listTools()).tools.length > 0);
  await c.close();
});

test("bearer and Cloudflare Access can be enabled together", async () => {
  const { base } = await launch({
    MCP_BEARER_TOKEN: TOKEN,
    CF_ACCESS_TEAM_DOMAIN: TEAM,
    CF_ACCESS_AUD: AUD,
    CF_ACCESS_CERTS_URL: certsUrl,
  });
  assert.equal(
    (await post(base, { authorization: `Bearer ${TOKEN}` })).status,
    200,
  );
  assert.equal(
    (await post(base, { "cf-access-jwt-assertion": await accessToken() }))
      .status,
    200,
  );
  assert.equal((await post(base)).status, 401);
});

test("OPENARCHIVER_EXCLUDE_TOOLS hides tools and rejects unknown names", async () => {
  const { base } = await launch({
    MCP_AUTH: "none",
    OPENARCHIVER_EXCLUDE_TOOLS: "download_attachment, get_archive_health",
  });
  const c = await client(base, {});
  const tools = (await c.listTools()).tools.map((tool) => tool.name);
  assert.ok(!tools.includes("download_attachment"));
  assert.ok(!tools.includes("get_archive_health"));
  assert.ok(tools.includes("search_emails"));
  await c.close();

  const error = await exitOf({
    MCP_AUTH: "none",
    OPENARCHIVER_EXCLUDE_TOOLS: "delete_user",
  });
  assert.match(error.stderr, /not in the core toolset: delete_user/);
});

test("header key mode: startup rules", async () => {
  const header = { OPENARCHIVER_KEY_SOURCE: "header" };
  assert.match(
    (await exitOf({ ...header })).stderr,
    /OPENARCHIVER_API_KEY must be unset/,
    "no server-held fallback key",
  );
  assert.match(
    (
      await exitOf({
        ...header,
        OPENARCHIVER_API_KEY: undefined,
        TRANSPORT: "stdio",
      })
    ).stderr,
    /requires TRANSPORT=http/,
  );
  assert.match(
    (
      await exitOf({
        ...header,
        OPENARCHIVER_API_KEY: undefined,
        OPENARCHIVER_KEY_HEADER: "Authorization",
      })
    ).stderr,
    /other than Authorization/,
  );
  assert.match(
    (await exitOf({ OPENARCHIVER_KEY_SOURCE: "cookie", MCP_AUTH: "none" }))
      .stderr,
    /OPENARCHIVER_KEY_SOURCE/,
  );
  assert.match(
    (await exitOf({ OPENARCHIVER_API_KEY: undefined, MCP_AUTH: "none" }))
      .stderr,
    /OPENARCHIVER_API_KEY environment variable is required/,
    "env mode still needs a key",
  );
});

test("header key mode: each request uses its own key, concurrently", async () => {
  const { base } = await launch({
    OPENARCHIVER_KEY_SOURCE: "header",
    OPENARCHIVER_API_KEY: undefined,
  });

  const missing = await post(base);
  assert.equal(missing.status, 401);
  assert.match((await missing.json()).error.message, /x-openarchiver-key/);

  const alice = await client(base, { "x-openarchiver-key": "key-alice" });
  const bob = await client(base, { "x-openarchiver-key": "key-bob" });
  const before = apiRequests.length;
  await Promise.all(
    Array.from({ length: 20 }, (_, i) => [
      alice.callTool({
        name: "search_emails",
        arguments: { keywords: `k-alice-${i}` },
      }),
      bob.callTool({
        name: "search_emails",
        arguments: { keywords: `k-bob-${i}` },
      }),
    ]).flat(),
  );
  const seen = apiRequests.slice(before);
  assert.equal(seen.length, 40);
  for (const { url, key } of seen) {
    const who = /keywords=k-(alice|bob)-/.exec(url)[1];
    assert.equal(key, `key-${who}`, `request ${url} used ${key}`);
  }

  const rejected = await client(base, { "x-openarchiver-key": "rejected-key" });
  const result = await rejected.callTool({
    name: "search_emails",
    arguments: { keywords: "anything" },
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /401/);
  assert.doesNotMatch(
    result.content[0].text,
    /rejected-key/,
    "key never echoed",
  );
  await Promise.all([alice.close(), bob.close(), rejected.close()]);
});

test("header key mode: custom header name, and stacking with a bearer token", async () => {
  const { base } = await launch({
    OPENARCHIVER_KEY_SOURCE: "header",
    OPENARCHIVER_API_KEY: undefined,
    OPENARCHIVER_KEY_HEADER: "X-Archive-Key",
    MCP_BEARER_TOKEN: TOKEN,
  });
  const auth = { authorization: `Bearer ${TOKEN}` };
  assert.equal(
    (await post(base, { "x-archive-key": "key-carol" })).status,
    401,
    "bearer still required",
  );
  assert.equal((await post(base, auth)).status, 401, "key still required");
  assert.equal(
    (await post(base, { ...auth, "x-openarchiver-key": "key-carol" })).status,
    401,
    "default name ignored",
  );

  const c = await client(base, { ...auth, "x-archive-key": "key-carol" });
  await c.callTool({ name: "search_emails", arguments: { keywords: "carol" } });
  assert.equal(apiRequests.at(-1).key, "key-carol");
  await c.close();
});
