import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const API_KEY = process.env.OPENARCHIVER_API_KEY;
const API_URL = (
  process.env.OPENARCHIVER_API_URL || "https://archiver.alghul.com"
).replace(/\/$/, "");
const TOOLSET = process.env.OPENARCHIVER_TOOLSET || "core";
const parsedTimeout = Number.parseInt(
  process.env.OPENARCHIVER_TIMEOUT_MS || "30000",
  10,
);
const REQUEST_TIMEOUT_MS =
  Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 30000;

if (!API_KEY) {
  console.error("OPENARCHIVER_API_KEY environment variable is required");
  process.exit(1);
}
if (!/^https?:\/\//i.test(API_URL)) {
  console.error("OPENARCHIVER_API_URL must be an http:// or https:// URL");
  process.exit(1);
}
if (TOOLSET !== "core" && TOOLSET !== "full") {
  console.error('OPENARCHIVER_TOOLSET must be either "core" or "full"');
  process.exit(1);
}

const server = new McpServer({ name: "OpenArchiver", version: "1.0.0" });

const coreTools = new Set([
  "search_emails",
  "get_email",
  "get_archive_stats",
  "get_archive_health",
  "list_ingestion_sources",
  "list_archived_emails_for_source",
]);

const registerSelectedTool = ((
  name: string,
  config: unknown,
  callback: unknown,
) => {
  if (TOOLSET === "full" || coreTools.has(name)) {
    return Reflect.apply(server.registerTool, server, [name, config, callback]);
  }
  return undefined;
}) as typeof server.registerTool;

async function fetchApi(
  path: string,
  options: RequestInit = {},
): Promise<unknown> {
  const headers = new Headers(options.headers);
  headers.set("X-API-KEY", API_KEY as string);
  headers.set("Accept", "application/json");
  if (options.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const response = await fetch(`${API_URL}${path}`, {
    ...options,
    headers,
    signal: options.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const responseText =
    response.status === 204 || response.status === 205
      ? ""
      : await response.text();

  if (!response.ok) {
    const detail = responseText.slice(0, 4000);
    throw new Error(
      `API Error: ${response.status}${detail ? ` - ${detail}` : ""}`,
    );
  }
  if (!responseText) return null;

  try {
    return JSON.parse(responseText);
  } catch {
    throw new Error(
      `API Error: ${response.status} returned a non-JSON response`,
    );
  }
}

function result(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function failure(operation: string, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [
      { type: "text" as const, text: `Error ${operation}: ${message}` },
    ],
    isError: true,
  };
}

async function validateRole(roleId: string): Promise<void> {
  await fetchApi(`/api/v1/iam/roles/${encodeURIComponent(roleId)}`);
}

const uuid = z.string().uuid().describe("UUID");
const page = z.number().int().min(1).default(1);
const limit = z.number().int().min(1).max(100).default(10);
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const parsed = Date.parse(`${value}T00:00:00.000Z`);
    return (
      !Number.isNaN(parsed) &&
      new Date(parsed).toISOString().slice(0, 10) === value
    );
  }, "Must be a valid UTC date in YYYY-MM-DD format");
const emailList = z.array(z.string().email()).min(1).optional();
const sourceList = z.array(z.string().uuid()).min(1).optional();
const scope = z.enum([
  "subject",
  "body",
  "attachment_name",
  "attachment_content",
  "from",
  "to",
]);

const searchSchema = z
  .object({
    keywords: z.string().trim().min(1).optional(),
    sources: sourceList,
    excludeSources: sourceList,
    from: emailList,
    notFrom: emailList,
    to: emailList,
    notTo: emailList,
    mailboxes: emailList,
    dateFrom: date.optional(),
    dateTo: date.optional(),
    searchIn: z.array(scope).min(1).optional(),
    hasAttachments: z.boolean().optional(),
    sort: z.enum(["relevance", "date_desc", "date_asc"]).default("date_desc"),
    page,
    limit,
    matchingStrategy: z.enum(["last", "all", "frequency"]).default("last"),
  })
  .superRefine((value, context) => {
    const hasFilter = [
      "sources",
      "excludeSources",
      "from",
      "notFrom",
      "to",
      "notTo",
      "mailboxes",
      "dateFrom",
      "dateTo",
      "hasAttachments",
    ].some((key) => value[key as keyof typeof value] !== undefined);
    if (!value.keywords && !hasFilter) {
      context.addIssue({
        code: "custom",
        message: "Provide keywords or at least one search filter",
      });
    }
    if (value.dateFrom && value.dateTo && value.dateFrom > value.dateTo) {
      context.addIssue({
        code: "custom",
        path: ["dateTo"],
        message: "dateTo must not be earlier than dateFrom",
      });
    }
  });

registerSelectedTool(
  "search_emails",
  {
    description:
      "Search archived emails with full-text search and structured filters",
    inputSchema: searchSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
  },
  async (args) => {
    try {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(args)) {
        if (value !== undefined)
          params.set(
            key,
            Array.isArray(value) ? value.join(",") : String(value),
          );
      }
      return result(await fetchApi(`/api/v1/search?${params}`));
    } catch (error) {
      return failure("searching emails", error);
    }
  },
);

registerSelectedTool(
  "get_email",
  {
    description:
      "Get one archived email by ID, including attachments and thread details",
    inputSchema: { id: uuid.describe("Archived email ID") },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
  },
  async ({ id }) => {
    try {
      return result(
        await fetchApi(`/api/v1/archived-emails/${encodeURIComponent(id)}`),
      );
    } catch (error) {
      return failure("fetching email", error);
    }
  },
);

registerSelectedTool(
  "get_archive_stats",
  {
    description:
      "Get overall dashboard statistics and detailed statistics for one ingestion source",
    inputSchema: { sourceId: uuid.describe("Ingestion source ID") },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
  },
  async ({ sourceId }) => {
    try {
      const [dashboard, source] = await Promise.all([
        fetchApi("/api/v1/dashboard/stats"),
        fetchApi(
          `/api/v1/ingestion-sources/${encodeURIComponent(sourceId)}/stats`,
        ),
      ]);
      return result({ dashboard, source });
    } catch (error) {
      return failure("fetching archive statistics", error);
    }
  },
);

registerSelectedTool(
  "list_ingestion_sources",
  {
    description: "List ingestion sources accessible to the current API key",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
  },
  async () => {
    try {
      return result(await fetchApi("/api/v1/ingestion-sources"));
    } catch (error) {
      return failure("listing ingestion sources", error);
    }
  },
);

registerSelectedTool(
  "list_archived_emails_for_source",
  {
    description: "List archived emails for one ingestion source",
    inputSchema: {
      ingestionSourceId: uuid.describe("Ingestion source ID"),
      page,
      limit,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
  },
  async ({ ingestionSourceId, page, limit }) => {
    try {
      const params = new URLSearchParams({
        page: String(page),
        limit: String(limit),
      });
      return result(
        await fetchApi(
          `/api/v1/archived-emails/ingestion-source/${encodeURIComponent(ingestionSourceId)}?${params}`,
        ),
      );
    } catch (error) {
      return failure("listing archived emails", error);
    }
  },
);

registerSelectedTool(
  "get_archive_health",
  {
    description:
      "Get global index health and, optionally, source health; full mode also includes the admin search-engine overview",
    inputSchema: {
      sourceId: uuid.describe("Optional ingestion source ID").optional(),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
  },
  async ({ sourceId }) => {
    const requests: Record<string, Promise<unknown>> = {
      global: fetchApi("/api/v1/dashboard/index-health"),
    };
    if (sourceId)
      requests.source = fetchApi(
        `/api/v1/ingestion-sources/${encodeURIComponent(sourceId)}/index-health`,
      );
    if (TOOLSET === "full")
      requests.searchEngine = fetchApi("/api/v1/index-admin/overview");

    const entries = await Promise.all(
      Object.entries(requests).map(async ([key, request]) => {
        try {
          return [key, { ok: true, data: await request }] as const;
        } catch (error) {
          return [
            key,
            {
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            },
          ] as const;
        }
      }),
    );
    const health = Object.fromEntries(entries);
    const succeeded = entries.some(([, section]) => section.ok);
    return { ...result(health), ...(succeeded ? {} : { isError: true }) };
  },
);

registerSelectedTool(
  "list_users",
  {
    description: "List users in the OpenArchiver instance",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
  },
  async () => {
    try {
      return result(await fetchApi("/api/v1/users"));
    } catch (error) {
      return failure("listing users", error);
    }
  },
);

registerSelectedTool(
  "get_user",
  {
    description: "Get one OpenArchiver user by ID",
    inputSchema: { id: uuid.describe("User ID") },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
  },
  async ({ id }) => {
    try {
      return result(await fetchApi(`/api/v1/users/${encodeURIComponent(id)}`));
    } catch (error) {
      return failure("fetching user", error);
    }
  },
);

registerSelectedTool(
  "list_roles",
  {
    description: "List IAM roles and their IDs for user assignment",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
  },
  async () => {
    try {
      return result(await fetchApi("/api/v1/iam/roles"));
    } catch (error) {
      return failure("listing roles", error);
    }
  },
);

const updateUserSchema = z
  .object({
    id: uuid.describe("User ID"),
    email: z.string().email().optional(),
    first_name: z.string().trim().min(1).optional(),
    last_name: z.string().trim().min(1).optional(),
    roleId: uuid.describe("Role ID").optional(),
  })
  .refine(
    (value) =>
      value.email !== undefined ||
      value.first_name !== undefined ||
      value.last_name !== undefined ||
      value.roleId !== undefined,
    {
      message: "Provide at least one field to update",
    },
  );

registerSelectedTool(
  "update_user",
  {
    description: "Update a user's email, name, or role",
    inputSchema: updateUserSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
  },
  async ({ id, ...body }) => {
    try {
      if (body.roleId) await validateRole(body.roleId);
      return result(
        await fetchApi(`/api/v1/users/${encodeURIComponent(id)}`, {
          method: "PUT",
          body: JSON.stringify(body),
        }),
      );
    } catch (error) {
      return failure("updating user", error);
    }
  },
);

registerSelectedTool(
  "create_user",
  {
    description: "Create a user account and assign an IAM role",
    inputSchema: {
      email: z.string().email(),
      first_name: z.string().trim().min(1),
      last_name: z.string().trim().min(1),
      password: z.string().min(8),
      roleId: uuid.describe("Role ID; use list_roles to discover valid IDs"),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
  },
  async (body) => {
    try {
      await validateRole(body.roleId);
      return result(
        await fetchApi("/api/v1/users", {
          method: "POST",
          body: JSON.stringify(body),
        }),
      );
    } catch (error) {
      return failure("creating user", error);
    }
  },
);

registerSelectedTool(
  "delete_user",
  {
    description: "Permanently delete a user account",
    inputSchema: {
      id: uuid.describe("User ID"),
      confirm: z
        .literal(true)
        .describe("Must be true to confirm permanent deletion"),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
    },
  },
  async ({ id }) => {
    try {
      await fetchApi(`/api/v1/users/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      return result({ deleted: true, id });
    } catch (error) {
      return failure("deleting user", error);
    }
  },
);

registerSelectedTool(
  "reindex_archive",
  {
    description:
      "Queue a missing-only or full reindex for the entire archive or one ingestion source",
    inputSchema: {
      sourceId: uuid
        .describe(
          "Omit for the entire archive; provide for one source and its merge group",
        )
        .optional(),
      mode: z.enum(["missing", "full"]).default("missing"),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
  },
  async ({ sourceId, mode }) => {
    try {
      const path = sourceId
        ? `/api/v1/ingestion-sources/${encodeURIComponent(sourceId)}/reindex`
        : "/api/v1/ingestion-sources/reindex-all";
      return result(
        await fetchApi(path, {
          method: "POST",
          body: JSON.stringify({ mode }),
        }),
      );
    } catch (error) {
      return failure("starting archive reindex", error);
    }
  },
);

registerSelectedTool(
  "get_queues",
  {
    description: "List background job queues and their counts",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
  },
  async () => {
    try {
      return result(await fetchApi("/api/v1/jobs/queues"));
    } catch (error) {
      return failure("fetching queues", error);
    }
  },
);

async function main() {
  await server.connect(new StdioServerTransport());
  console.error(
    `OpenArchiver MCP Server running on stdio (${TOOLSET} toolset)`,
  );
}

main().catch((error) => {
  console.error("Server error:", error);
  process.exit(1);
});
