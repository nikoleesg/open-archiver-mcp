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
const overrides = new Map();
const requestHeaders = [];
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
      requestHeaders.push(request.headers);
      const override = overrides.get(request.url);
      if (override) {
        response.writeHead(override.status, {
          "content-type": override.type ?? "application/json",
        });
        return response.end(override.body ?? "");
      }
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

test("core exposes archive access and downloads; full includes administration", async () => {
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
      "search_attachments",
      "download_attachment",
    ],
  );
  assert.ok(
    coreList.tools.every(
      (tool) =>
        tool.name === "download_attachment" ||
        tool.annotations?.readOnlyHint === true,
    ),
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
      "search_attachments",
      "download_attachment",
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

test("search serializes every filter, boolean false, and pagination", async () => {
  const client = await connect("core");
  try {
    const args = {
      keywords: "a & b",
      sources: [sourceId],
      excludeSources: [userId],
      from: ["a@example.com", "b@example.com"],
      notFrom: ["c@example.com"],
      to: ["d@example.com"],
      notTo: ["e@example.com"],
      mailboxes: ["f@example.com"],
      dateFrom: "2026-01-01",
      dateTo: "2026-01-31",
      hasAttachments: false,
      searchIn: ["subject", "body"],
      sort: "relevance",
      matchingStrategy: "all",
      page: 2,
      limit: 100,
    };
    assert.notEqual(
      (await client.callTool({ name: "search_emails", arguments: args }))
        .isError,
      true,
    );
    const url = new URL(requests.at(-1).url, apiUrl);
    assert.equal(url.pathname, "/api/v1/search");
    for (const [key, value] of Object.entries(args))
      assert.equal(
        url.searchParams.get(key),
        Array.isArray(value) ? value.join(",") : String(value),
      );
    assert.equal(requestHeaders.at(-1)["x-api-key"], "test-key");
    assert.equal(requestHeaders.at(-1).accept, "application/json");
    assert.equal(requestHeaders.at(-1)["content-type"], undefined);
  } finally {
    await client.close();
  }
});

test("all read tools use the expected routes", async () => {
  const client = await connect("full");
  try {
    for (const [name, args, path] of [
      ["list_ingestion_sources", {}, "/api/v1/ingestion-sources"],
      ["get_email", { id: userId }, `/api/v1/archived-emails/${userId}`],
      [
        "list_archived_emails_for_source",
        { ingestionSourceId: sourceId, page: 3, limit: 20 },
        `/api/v1/archived-emails/ingestion-source/${sourceId}?page=3&limit=20`,
      ],
      ["list_users", {}, "/api/v1/users"],
      ["get_user", { id: userId }, `/api/v1/users/${userId}`],
      ["list_roles", {}, "/api/v1/iam/roles"],
      ["get_queues", {}, "/api/v1/jobs/queues"],
    ]) {
      assert.notEqual(
        (await client.callTool({ name, arguments: args })).isError,
        true,
      );
      assert.deepEqual(requests.at(-1), { method: "GET", url: path, body: "" });
    }
    const start = requests.length;
    await client.callTool({
      name: "get_archive_stats",
      arguments: { sourceId },
    });
    assert.deepEqual(
      requests
        .slice(start)
        .map((r) => r.url)
        .sort(),
      [
        "/api/v1/dashboard/stats",
        `/api/v1/ingestion-sources/${sourceId}/stats`,
      ].sort(),
    );
  } finally {
    await client.close();
  }
});

test("user mutations validate roles before writing and send exact JSON", async () => {
  const client = await connect("full");
  try {
    const body = {
      email: "a@example.com",
      first_name: "A",
      last_name: "B",
      password: "test-password",
      roleId,
    };
    let start = requests.length;
    await client.callTool({ name: "create_user", arguments: body });
    assert.deepEqual(requests.slice(start), [
      { method: "GET", url: `/api/v1/iam/roles/${roleId}`, body: "" },
      { method: "POST", url: "/api/v1/users", body: JSON.stringify(body) },
    ]);
    assert.equal(requestHeaders.at(-1)["content-type"], "application/json");
    start = requests.length;
    await client.callTool({
      name: "update_user",
      arguments: { id: userId, first_name: "Changed", roleId },
    });
    assert.deepEqual(requests.slice(start), [
      { method: "GET", url: `/api/v1/iam/roles/${roleId}`, body: "" },
      {
        method: "PUT",
        url: `/api/v1/users/${userId}`,
        body: JSON.stringify({ first_name: "Changed", roleId }),
      },
    ]);
    overrides.set(`/api/v1/iam/roles/${roleId}`, {
      status: 404,
      body: '{"message":"Role not found"}',
    });
    start = requests.length;
    assert.equal(
      (await client.callTool({ name: "create_user", arguments: body })).isError,
      true,
    );
    assert.equal(requests.length, start + 1);
    assert.equal(requests.at(-1).method, "GET");
  } finally {
    overrides.clear();
    await client.close();
  }
});

test("API errors and non-JSON responses become tool errors", async () => {
  const client = await connect("core");
  try {
    for (const [status, type, body, pattern] of [
      [401, "application/json", '{"message":"Unauthorized"}', /401/],
      [429, "application/json", '{"message":"Too many requests"}', /429/],
      [500, "application/json", '{"message":"Internal error"}', /500/],
      [200, "text/html", "<html>Login</html>", /non-JSON/],
    ]) {
      overrides.set("/api/v1/ingestion-sources", { status, type, body });
      const r = await client.callTool({
        name: "list_ingestion_sources",
        arguments: {},
      });
      assert.equal(r.isError, true);
      assert.match(r.content[0].text, pattern);
    }
  } finally {
    overrides.clear();
    await client.close();
  }
});

test("invalid input is rejected before contacting the API", async () => {
  const client = await connect("full");
  try {
    const start = requests.length;
    for (const [name, args] of [
      ["search_emails", { keywords: "invoice", dateFrom: "2026-02-30" }],
      [
        "search_emails",
        { keywords: "invoice", dateFrom: "2026-02-01", dateTo: "2026-01-01" },
      ],
      ["search_emails", { sources: [] }],
      ["search_emails", { keywords: "invoice", limit: 101 }],
      ["get_email", { id: "../users" }],
      ["delete_user", { id: userId, confirm: false }],
      ["reindex_archive", { mode: "invalid" }],
    ])
      assert.equal(
        (await client.callTool({ name, arguments: args })).isError,
        true,
      );
    assert.equal(requests.length, start);
  } finally {
    await client.close();
  }
});
