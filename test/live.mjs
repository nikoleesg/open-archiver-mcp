// Opt-in production integration test. Reports metadata only; never mail or keys.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const base = process.env.OPENARCHIVER_API_URL?.replace(/\/+$/, "");
const key = process.env.OPENARCHIVER_API_KEY;
assert.ok(
  base && key,
  "Set OPENARCHIVER_API_URL and OPENARCHIVER_API_KEY explicitly",
);
const mutate = process.argv.includes("--mutations");

const report = {
  startedAt: new Date().toISOString(),
  target: base,
  checks: [],
  skipped: [],
};
const clients = [];
let temporaryUser;
let full;

async function check(label, action) {
  const start = Date.now();
  try {
    const result = await action();
    report.checks.push({ label, passed: true, durationMs: Date.now() - start });
    console.log(`PASS ${label}`);
    return result;
  } catch (error) {
    // Assertion errors may contain private response data. Persist only the label.
    report.checks.push({
      label,
      passed: false,
      durationMs: Date.now() - start,
    });
    console.error(`FAIL ${label} (${error.name})`);
    process.exitCode = 1;
    throw new Error(`Live check failed: ${label}`);
  }
}
async function connect(toolset) {
  const client = new Client({
    name: "openarchiver-live-test",
    version: "1.0.0",
  });
  clients.push(client);
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
      env: {
        ...process.env,
        OPENARCHIVER_API_URL: base,
        OPENARCHIVER_API_KEY: key,
        OPENARCHIVER_TOOLSET: toolset,
      },
      stderr: "pipe",
    }),
  );
  return client;
}
async function call(client, name, args = {}, expectedError = false) {
  // Keep the suite below the server's 100-request/minute API-key limit.
  await delay(1100);
  const result = await client.callTool({ name, arguments: args });
  assert.equal(Boolean(result.isError), expectedError);
  if (expectedError) return result.content[0].text;
  return JSON.parse(result.content[0].text);
}
async function search(label, args, verify) {
  return check(`search: ${label}`, async () => {
    const data = await call(full, "search_emails", { limit: 2, ...args });
    assert.ok(Array.isArray(data.hits));
    assert.equal(data.page, args.page ?? 1);
    assert.equal(data.limit, args.limit ?? 2);
    assert.ok(data.hits.length <= (args.limit ?? 2));
    assert.equal(typeof data.total, "number");
    if (verify) verify(data);
    return data;
  });
}
try {
  full = await connect("full");
  const core = await connect("core");
  await check("MCP discovery: 8 core tools and 16 full tools", async () => {
    const c = (await core.listTools()).tools;
    const f = (await full.listTools()).tools;
    assert.equal(c.length, 8);
    assert.equal(f.length, 16);
    assert.ok(
      c.every(
        (t) => t.name === "download_attachment" || t.annotations.readOnlyHint,
      ),
    );
    assert.equal(
      f.find((t) => t.name === "delete_user").annotations.destructiveHint,
      true,
    );
  });
  await check("unauthenticated API rejects requests", async () => {
    const r = await fetch(`${base}/api/v1/ingestion-sources`, {
      signal: AbortSignal.timeout(30000),
      redirect: "error",
    });
    assert.ok([401, 403].includes(r.status));
    await r.arrayBuffer();
  });
  const sources = await check("list_ingestion_sources", async () => {
    const d = await call(core, "list_ingestion_sources");
    assert.ok(Array.isArray(d));
    assert.ok(d.length);
    return d;
  });
  const sid = sources[0].id;
  const stats = await check("get_archive_stats: both sections", async () => {
    const d = await call(core, "get_archive_stats", { sourceId: sid });
    assert.equal(typeof d.dashboard.totalEmailsArchived, "number");
    assert.equal(d.source.sourceId, sid);
    return d;
  });
  report.archive = {
    archived: stats.dashboard.totalEmailsArchived,
    sourceCount: sources.length,
  };
  for (const [label, client, args] of [
    ["core/global", core, {}],
    ["core/source", core, { sourceId: sid }],
    ["full/source/overview", full, { sourceId: sid }],
  ]) {
    await check(`get_archive_health: ${label}`, async () => {
      const d = await call(client, "get_archive_health", args);
      for (const section of Object.values(d)) assert.equal(section.ok, true);
      assert.equal(typeof d.global.data.indexedCount, "number");
      if (client === full)
        assert.equal(d.searchEngine.data.health, "available");
    });
  }
  const listing = await check(
    "source listing: pagination and nonoverlapping pages",
    async () => {
      const a = await call(core, "list_archived_emails_for_source", {
        ingestionSourceId: sid,
        limit: 2,
      });
      const b = await call(core, "list_archived_emails_for_source", {
        ingestionSourceId: sid,
        limit: 2,
        page: 2,
      });
      assert.equal(a.page, 1);
      assert.equal(b.page, 2);
      assert.equal(a.limit, 2);
      assert.equal(b.limit, 2);
      assert.ok(a.items.length);
      assert.ok(b.items.every((x) => !a.items.some((y) => y.id === x.id)));
      return a;
    },
  );
  const email = listing.items[0];
  await check(
    "get_email: decoded MIME, no raw byte array by default",
    async () => {
      const d = await call(core, "get_email", { id: email.id });
      assert.equal(d.id, email.id);
      assert.equal(typeof d.parsed.text, "string");
      assert.ok(
        d.parsed.text.length || d.parsed.html || d.parsed.attachments.length,
      );
      assert.equal(d.raw, undefined);
      assert.ok(Array.isArray(d.parsed.attachments));
    },
  );
  await check("get_email: explicit raw payload remains available", async () => {
    const d = await call(core, "get_email", { id: email.id, includeRaw: true });
    assert.ok(d.raw);
    assert.ok(d.parsed);
  });
  await search("keywords", { keywords: "invoice" });
  const filtered = await search("source inclusion", { sources: [sid] }, (d) => {
    assert.ok(d.hits.length);
    assert.ok(d.hits.every((h) => h.ingestionSourceId === sid));
  });
  await search(
    "source exclusion",
    { excludeSources: sources.map((s) => s.id) },
    (d) => assert.equal(d.hits.length, 0),
  );
  for (const value of [true, false]) {
    const d = await search(
      `hasAttachments=${value}`,
      { sources: [sid], hasAttachments: value },
      (d) => assert.ok(d.hits.every((h) => h.hasAttachments === value)),
    );
    if (value && d.hits.length)
      await check("get_email: message with attachments", async () => {
        const message = await call(core, "get_email", { id: d.hits[0].id });
        assert.ok(message.parsed.attachments.length);
        for (const a of message.parsed.attachments) {
          assert.equal(typeof a.size, "number");
          assert.equal(typeof a.contentType, "string");
          assert.equal(a.content, undefined);
        }
      });
  }
  const hit = filtered.hits[0];
  if (hit.from) {
    await search("sender inclusion", { from: [hit.from] }, (d) => {
      assert.ok(d.hits.length);
      assert.ok(
        d.hits.every((h) => h.from.toLowerCase() === hit.from.toLowerCase()),
      );
    });
    await search("sender exclusion", { notFrom: [hit.from] }, (d) =>
      assert.ok(
        d.hits.every((h) => h.from.toLowerCase() !== hit.from.toLowerCase()),
      ),
    );
  }
  const recipient = Array.isArray(hit.to) ? hit.to[0] : hit.to;
  if (typeof recipient === "string" && recipient.includes("@")) {
    await search("recipient inclusion", { to: [recipient] }, (d) =>
      assert.ok(d.hits.length),
    );
    await search("recipient exclusion", { notTo: [recipient] }, (d) =>
      assert.ok(
        d.hits.every(
          (h) => !(Array.isArray(h.to) ? h.to : [h.to]).includes(recipient),
        ),
      ),
    );
  }
  await search("mailbox", { mailboxes: [email.userEmail] }, (d) => {
    assert.ok(d.hits.length);
    assert.ok(d.hits.every((h) => h.userEmail === email.userEmail));
  });
  const day = new Date(email.sentAt).toISOString().slice(0, 10);
  await search("date range", { dateFrom: day, dateTo: day }, (d) => {
    assert.ok(d.hits.length);
    assert.ok(
      d.hits.every((h) => new Date(h.timestamp).toISOString().startsWith(day)),
    );
  });
  for (const sort of ["date_asc", "date_desc", "relevance"])
    await search(`sort ${sort}`, { keywords: "invoice", sort }, (d) => {
      if (sort !== "relevance" && d.hits.length > 1)
        assert.ok(
          sort === "date_asc"
            ? d.hits[0].timestamp <= d.hits[1].timestamp
            : d.hits[0].timestamp >= d.hits[1].timestamp,
        );
    });
  for (const matchingStrategy of ["last", "all", "frequency"])
    await search(`matching strategy ${matchingStrategy}`, {
      keywords: "invoice",
      matchingStrategy,
    });
  for (const scope of [
    "subject",
    "body",
    "attachment_name",
    "attachment_content",
    "from",
    "to",
  ])
    await search(`scope ${scope}`, { keywords: "invoice", searchIn: [scope] });
  await search(
    "page 2 / maximum page size",
    { sources: [sid], page: 2, limit: 100 },
    (d) => assert.ok(d.hits.length),
  );
  await check("attachment search identifies a PDF", async () => {
    const d = await call(full, "search_attachments", {
      keywords: "pdf",
      matchIn: "filename",
      fileExtension: "pdf",
      limit: 10,
    });
    assert.ok(d.matches.length);
    assert.ok(
      d.matches.every((match) => match.filename.toLowerCase().endsWith(".pdf")),
    );
    assert.ok(
      d.matches.every((match) => match.download.emailId === match.emailId),
    );
    return d;
  });
  const users = await check("list_users", async () => {
    const d = await call(full, "list_users");
    assert.ok(Array.isArray(d));
    assert.ok(d.length);
    return d;
  });
  await check("get_user", async () =>
    assert.equal(
      (await call(full, "get_user", { id: users[0].id })).id,
      users[0].id,
    ),
  );
  const roles = await check("list_roles", async () => {
    const d = await call(full, "list_roles");
    assert.ok(Array.isArray(d));
    return d;
  });
  await check("get_queues", async () =>
    assert.ok(Array.isArray((await call(full, "get_queues")).queues)),
  );
  await check("missing email returns MCP tool error", async () =>
    assert.match(
      await call(full, "get_email", { id: randomUUID() }, true),
      /404/,
    ),
  );
  if (mutate) {
    const role = roles.find((r) => r.slug === "end_user");
    assert.ok(
      role,
      "A non-admin end_user role is required for lifecycle testing",
    );
    const address = `codex-api-test-${randomUUID()}@example.invalid`;
    // Remember the unique address before creation so cleanup can recover a partial create.
    temporaryUser = { email: address };
    await check("create_user with valid role", async () => {
      const d = await call(full, "create_user", {
        email: address,
        first_name: "CodexAPI",
        last_name: "TemporaryTest",
        password: randomBytes(32).toString("base64url") + "aA1!",
        roleId: role.id,
      });
      temporaryUser.id = d.id;
      assert.ok(d.id);
      assert.equal(d.email, address);
      assert.equal(d.role.id, role.id);
    });
    await check("update_user and verify persistence", async () => {
      await call(full, "update_user", {
        id: temporaryUser.id,
        first_name: "CodexVerified",
        last_name: "VerifiedTest",
        roleId: role.id,
      });
      const d = await call(full, "get_user", { id: temporaryUser.id });
      assert.equal(d.first_name, "CodexVerified");
      assert.equal(d.last_name, "VerifiedTest");
      assert.equal(d.role.id, role.id);
    });
  } else
    report.skipped.push("User creation, update, deletion: enable --mutations");
  report.skipped.push(
    "Reindexing is deliberately excluded from live tests; routing is covered by mock tests.",
  );
} catch {
  process.exitCode = 1;
} finally {
  if (temporaryUser && full) {
    try {
      await check("delete temporary user and verify absence", async () => {
        const users = await call(full, "list_users");
        const found = users.find((u) => u.email === temporaryUser.email);
        if (found) {
          assert.ok(!temporaryUser.id || found.id === temporaryUser.id);
          await call(full, "delete_user", { id: found.id, confirm: true });
          assert.match(
            await call(full, "get_user", { id: found.id }, true),
            /404/,
          );
        }
        const remaining = await call(full, "list_users");
        assert.ok(!remaining.some((u) => u.email === temporaryUser.email));
      });
    } catch {
      console.error(
        "Temporary user cleanup failed; inspect the unique codex-api-test account before rerunning.",
      );
      process.exitCode = 1;
    }
  }
  await Promise.allSettled(clients.map((c) => c.close()));
  report.finishedAt = new Date().toISOString();
  report.passed = report.checks.filter((c) => c.passed).length;
  report.failed = report.checks.filter((c) => !c.passed).length;
  report.success = process.exitCode !== 1;
  console.log(JSON.stringify(report, null, 2));
  if (process.env.OPENARCHIVER_TEST_REPORT)
    writeFileSync(
      process.env.OPENARCHIVER_TEST_REPORT,
      JSON.stringify(report, null, 2) + "\n",
    );
}
