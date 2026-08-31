import assert from "node:assert/strict";
import http from "node:http";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const sourceId = "11111111-1111-4111-8111-111111111111";
const userId = "22222222-2222-4222-8222-222222222222";
const roleId = "33333333-3333-4333-8333-333333333333";
const requests = [];
let api;
let apiUrl;

before(async () => {
  api = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      requests.push({ method: request.method, url: request.url, body });
      if (request.method === "DELETE") return response.writeHead(204).end();
      if (request.url === "/api/v1/index-admin/overview") {
        response.writeHead(403, { "content-type": "application/json" });
        return response.end(JSON.stringify({ message: "Forbidden" }));
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  apiUrl = `http://127.0.0.1:${api.address().port}`;
});

after(async () => new Promise((resolve) => api.close(resolve)));

async function connect(toolset) {
  const client = new Client({
    name: "openarchiver-mcp-test",
    version: "1.0.0",
  });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
      env: {
        ...process.env,
        OPENARCHIVER_API_KEY: "test-key",
        OPENARCHIVER_API_URL: apiUrl,
        OPENARCHIVER_TOOLSET: toolset,
        OPENARCHIVER_TIMEOUT_MS: "2000",
      },
    }),
  );
  return client;
}

test("core is read-only and full includes administration", async () => {
  const core = await connect("core");
  const coreList = await core.listTools();
  assert.deepEqual(
    coreList.tools.map((tool) => tool.name),
    [
      "search_emails",
      "get_email",
      "get_archive_stats",
      "list_ingestion_sources",
      "list_archived_emails_for_source",
      "get_archive_health",
    ],
  );
  assert.ok(
    coreList.tools.every((tool) => tool.annotations?.readOnlyHint === true),
  );
  await core.close();

  const full = await connect("full");
  const fullList = await full.listTools();
  assert.deepEqual(
    fullList.tools.map((tool) => tool.name),
    [
      "search_emails",
      "get_email",
      "get_archive_stats",
      "list_ingestion_sources",
      "list_archived_emails_for_source",
      "get_archive_health",
      "list_users",
      "get_user",
      "list_roles",
      "update_user",
      "create_user",
      "delete_user",
      "reindex_archive",
      "get_queues",
    ],
  );
  assert.equal(
    fullList.tools.find((tool) => tool.name === "delete_user")?.annotations
      ?.destructiveHint,
    true,
  );
  await full.close();
});

test("delete_user accepts a successful 204 response", async () => {
  const client = await connect("full");
  const response = await client.callTool({
    name: "delete_user",
    arguments: { id: userId, confirm: true },
  });
  assert.notEqual(response.isError, true);
  assert.deepEqual(requests.at(-1), {
    method: "DELETE",
    url: `/api/v1/users/${userId}`,
    body: "",
  });
  await client.close();
});

test("one reindex tool routes global and source requests", async () => {
  const client = await connect("full");
  await client.callTool({
    name: "reindex_archive",
    arguments: { mode: "full" },
  });
  assert.deepEqual(requests.at(-1), {
    method: "POST",
    url: "/api/v1/ingestion-sources/reindex-all",
    body: JSON.stringify({ mode: "full" }),
  });
  await client.callTool({
    name: "reindex_archive",
    arguments: { sourceId, mode: "missing" },
  });
  assert.deepEqual(requests.at(-1), {
    method: "POST",
    url: `/api/v1/ingestion-sources/${sourceId}/reindex`,
    body: JSON.stringify({ mode: "missing" }),
  });
  await client.close();
});

test("health preserves readable sections when overview is forbidden", async () => {
  const client = await connect("full");
  const response = await client.callTool({
    name: "get_archive_health",
    arguments: { sourceId },
  });
  assert.notEqual(response.isError, true);
  const data = JSON.parse(response.content[0].text);
  assert.equal(data.global.ok, true);
  assert.equal(data.source.ok, true);
  assert.equal(data.searchEngine.ok, false);
  assert.match(data.searchEngine.error, /403/);
  await client.close();
});

test("schemas reject invalid search and incomplete user mutations", async () => {
  const client = await connect("full");
  assert.equal(
    (await client.callTool({ name: "search_emails", arguments: {} })).isError,
    true,
  );
  assert.equal(
    (await client.callTool({ name: "update_user", arguments: { id: userId } }))
      .isError,
    true,
  );
  assert.equal(
    (
      await client.callTool({
        name: "create_user",
        arguments: {
          email: "a@example.com",
          first_name: "A",
          last_name: "B",
          password: "password",
        },
      })
    ).isError,
    true,
  );
  assert.notEqual(
    (
      await client.callTool({
        name: "create_user",
        arguments: {
          email: "a@example.com",
          first_name: "A",
          last_name: "B",
          password: "password",
          roleId,
        },
      })
    ).isError,
    true,
  );
  await client.close();
});
