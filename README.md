# OpenArchiver MCP Server

An MCP (Model Context Protocol) server for searching and administering an OpenArchiver instance.

> **This is a fork** of [imrasalghul/OpenArchiverMCP](https://github.com/imrasalghul/OpenArchiverMCP)
> that adds a stateless **Streamable HTTP** transport with required authentication
> (Cloudflare Access JWT and/or a bearer token), an optional per-request OpenArchiver key
> read from a header instead of the environment, a Host allowlist and a tool exclusion list,
> and keeps responses small enough for an agent's context: search hits drop Meilisearch's
> duplicate `_formatted` copy and cut long bodies to an excerpt around the match
> (`bodyChars`), and `get_email` leaves HTML out unless `includeHtml: true`.
> Tool names and every other tool are upstream's. stdio works as upstream.
> `upstream` is kept as a second git remote; merge from it rather than re-implementing.

## Toolsets

Set `OPENARCHIVER_TOOLSET` to choose which tools MCP clients can discover. The default is `core`.

### Core

Core is read-only and intended for everyday archive access:

- `search_emails` — search email text and structured fields. Long bodies come back as excerpts around the match; see [Search response format](#search-response-format).
- `get_email` — retrieve one archived email with its full decoded text, attachment metadata, and thread details. Set `includeHtml: true` for the HTML body, `includeRaw: true` to also return the original API raw payload.
- `get_archive_stats` — return dashboard and per-source statistics together.
- `get_archive_health` — return global index health and optional per-source health.
- `list_ingestion_sources` — list accessible sources.
- `list_archived_emails_for_source` — browse a source with pagination.
- `search_attachments` — find a specific attachment by filename or indexed attachment text, with optional extension filtering.
- `download_attachment` — retrieve attachment bytes inline or save them to a local file, using the email and filename returned by `search_attachments`.

### Full

Full includes every core tool plus administrative tools:

- `list_users`, `get_user`, `create_user`, `update_user`, `delete_user` — user management.
- `list_roles` — discover IAM role IDs for user assignment.
- `reindex_archive` — reindex the entire archive or one source in `missing` or `full` mode.
- `get_queues` — inspect background queue counts.

In full mode, `get_archive_health` also requests the Super-Admin search-engine overview. Health sections are returned independently, so a permission failure in one section does not discard the others.

The API does not currently expose audit-log, retention-policy, retention-label, or legal-hold routes, so this MCP does not advertise nonfunctional tools for those features.

## Requirements

- Node.js 20 or newer
- A reachable OpenArchiver instance
- An OpenArchiver API key with permissions appropriate for the selected tools

Typical permissions include `search:archive` and `read:archive` for core access, `read:dashboard` and `read:ingestion` for statistics and health, `manage:all` for users, roles, queues, and index overview, `manage:ingestion` for a global reindex, and `sync:ingestion` for a source reindex.

## Installation

```bash
npm install
npm run build
npm test
```

This fork is not published to a package registry. Build it from a release tag, where `<TAG>` is the
newest `v*-http.*` tag listed under [Tags](https://github.com/nikoleesg/open-archiver-mcp/tags):

```bash
git clone --branch <TAG> https://github.com/nikoleesg/open-archiver-mcp.git
cd open-archiver-mcp && npm ci && npm run build
```

## Configuration

- `OPENARCHIVER_API_KEY` — required API key, unless `OPENARCHIVER_KEY_SOURCE=header`.
- `OPENARCHIVER_KEY_SOURCE` — `env` (default: the key above, for every call) or `header` (HTTP only: each request brings its own key; see below).
- `OPENARCHIVER_KEY_HEADER` — the header carrying the key in `header` mode; defaults to `X-OpenArchiver-Key`.
- `OPENARCHIVER_API_URL` — required instance base URL, e.g. `https://archiver.example.com`; no default host.
- `OPENARCHIVER_TOOLSET` — `core` or `full`; defaults to `core`. Invalid values stop startup with an error.
- `OPENARCHIVER_TIMEOUT_MS` — positive request timeout in milliseconds; defaults to `30000`.
- `OPENARCHIVER_EXCLUDE_TOOLS` — comma-separated tool names to hide, e.g. `download_attachment`. A name not in the selected toolset stops startup with an error.
- `OPENARCHIVER_DOWNLOAD_DIR` — where `download_attachment` saves files with `delivery: "file"`; defaults to `./downloads`. In HTTP mode the file lands on the server, not the client, so point it at a tmpfs or exclude the tool.
- `TRANSPORT` — `stdio` (default) or `http`.

Use `"OPENARCHIVER_TOOLSET": "full"` only for API keys intended to perform administrative operations.

An OpenArchiver API key carries the permissions of the user who created it. For agent access, create a dedicated user whose role has only `search:archive`, `read:archive`, `read:dashboard` and `read:ingestion`.

## Streamable HTTP mode

`TRANSPORT=http` serves MCP at `POST /mcp` and a liveness probe at `GET /health`.

- **Stateless.** Each POST gets a fresh server and transport; no `Mcp-Session-Id` is issued and nothing is kept between requests. Responses are plain JSON (no SSE). `GET` and `DELETE` on `/mcp` return `405`.
- **Per-request key (`OPENARCHIVER_KEY_SOURCE=header`).** The server holds no OpenArchiver key. Each request must carry one in `X-OpenArchiver-Key` (or `OPENARCHIVER_KEY_HEADER`); without it the request gets `401` before any tool runs. Every API call made while handling that request uses that key, so concurrent callers with different keys get exactly their own key's permissions, and OpenArchiver rejects a wrong key itself. `OPENARCHIVER_API_KEY` must be unset in this mode, so a request can never fall back to a server-held key. The key is never logged or echoed. This suits a gateway that injects a per-server header, such as a Cloudflare MCP server portal entry with `auth_type: bearer` and `{"headers":{"X-OpenArchiver-Key":"<key>"}}`: one entry per key, all pointing at the same server.
- **Authentication is required.** Startup fails unless one of these is configured:
  - `CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD` — accept requests whose `Cf-Access-Jwt-Assertion` header is a valid Cloudflare Access token: RS256, signed by the team's keys (`https://<team>/cdn-cgi/access/certs`, fetched and cached), issuer `https://<team>`, audience = the Access application's AUD tag, not expired. The server needs outbound HTTPS to the team domain.
  - `MCP_BEARER_TOKEN` — accept `Authorization: Bearer <token>`; at least 32 characters, compared in constant time.
  - Both may be set; either one passing is enough.
  - `OPENARCHIVER_KEY_SOURCE=header` — the OpenArchiver key is the credential. The two methods above can still be added as an extra layer; then a request needs both.
  - `MCP_AUTH=none` — explicitly no authentication, for local testing only. It cannot be combined with the bearer or Access settings.
- **Host allowlist.** `MCP_ALLOWED_HOSTS` (comma-separated host names, port ignored) rejects any other `Host` header with `403`. Recommended whenever the server is behind a reverse proxy. `/health` is exempt so a container healthcheck on `127.0.0.1` works.
- **No CORS headers** are sent, so a browser page on another origin cannot read responses.
- `MCP_HTTP_HOST` (default `127.0.0.1`; use `0.0.0.0` in a container), `MCP_HTTP_PORT` (default `9000`), `MCP_MAX_BODY_BYTES` (default `1048576`, `413` above it).

`/health` is unauthenticated and returns only `{"status":"ok"}`.

```bash
TRANSPORT=http MCP_HTTP_HOST=0.0.0.0 \
OPENARCHIVER_API_URL=http://open-archiver:3000 OPENARCHIVER_API_KEY=<OPENARCHIVER_API_KEY> \
CF_ACCESS_TEAM_DOMAIN=<TEAM>.cloudflareaccess.com CF_ACCESS_AUD=<ACCESS_APP_AUD_TAG> \
MCP_ALLOWED_HOSTS=<PUBLIC_HOSTNAME> \
node dist/index.js
```

## Client config

Remote, over Streamable HTTP (for example through a Cloudflare MCP server portal, which handles sign-in, or directly with a bearer token):

```json
{
  "mcpServers": {
    "open-archiver": {
      "type": "http",
      "url": "https://<PUBLIC_HOSTNAME>/mcp",
      "headers": {
        "Authorization": "Bearer <MCP_BEARER_TOKEN>"
      }
    }
  }
}
```

With `OPENARCHIVER_KEY_SOURCE=header`, send the OpenArchiver key instead of (or as well as) the bearer token:

```json
{
  "mcpServers": {
    "open-archiver": {
      "type": "http",
      "url": "https://<PUBLIC_HOSTNAME>/mcp",
      "headers": {
        "X-OpenArchiver-Key": "<OPENARCHIVER_API_KEY>"
      }
    }
  }
}
```

Omit `headers` when the client reaches the server through a Cloudflare MCP server portal URL instead; the portal's server entry adds them.

Local, over stdio, from a built checkout of this repo:

```json
{
  "mcpServers": {
    "open-archiver": {
      "command": "node",
      "args": ["dist/index.js"],
      "env": {
        "OPENARCHIVER_API_KEY": "<OPENARCHIVER_API_KEY>",
        "OPENARCHIVER_API_URL": "https://<OPENARCHIVER_HOST>",
        "OPENARCHIVER_TOOLSET": "core"
      }
    }
  }
}
```

`<OPENARCHIVER_API_KEY>` comes from OpenArchiver's **Settings > API Keys**, created while signed in as the dedicated read-only user. `<MCP_BEARER_TOKEN>` is any random string of 32+ characters (`openssl rand -hex 32`) set on both sides.

## Development

```bash
npm run build
npm test
npm run check
```

The tests start a local mock API and verify MCP discovery, HTTP authentication (bearer and Cloudflare Access tokens signed by a local test key), Host and method checks, body limits, tool exclusion, tool annotations, input validation, reindex routing, partial health responses, and successful handling of `204 No Content` deletions. They do not modify a live OpenArchiver instance.

## Search response format

OpenArchiver's search returns each hit twice: the document, and `_formatted`, a full second copy with `<em>` highlight tags. `search_emails` drops `_formatted`; the body stays in `body` and the match offsets in `_matchesPosition`.

A `body` (or an attachment's indexed `content`) longer than `bodyChars` (default `2000`, maximum `200000`) is cut to an excerpt of that length around its first match: a quarter of the window before the match, the rest after, with `…` at each cut. Such a hit gains `bodyTruncated: true`, `bodyLength` (full length) and `bodyExcerptStart`; attachments gain `contentTruncated`, `contentLength` and `contentExcerptStart`. `_matchesPosition` keeps Meilisearch's offsets into the full text. Call `get_email` for the whole message, or pass `bodyChars: 0` for whole bodies.

Measured on a real archive, 10 hits: about 333k characters upstream, about 37k with the default, about 166k with `bodyChars: 0`.

## Email response format

OpenArchiver returns raw MIME as a serialized Node Buffer. `get_email` decodes it locally and returns a `parsed` object containing `text`, addresses, message headers, and attachment metadata (`filename`, MIME type, size, and SHA-256). Existing archive metadata and thread details are retained. Attachment bytes and the large raw byte array are omitted by default. `includeRaw: true` retains the original API payload alongside the decoded result.

`parsed.text` is always present: the message's own plain-text part, or text generated from the HTML when the message has none. The HTML body is left out by default (it was about 79% of a typical response) and replaced by `htmlAvailable` and `htmlLength`; `includeHtml: true` returns it as `parsed.html`. Ask for it when layout matters: invoices, statements, receipts, anything in tables. This differs from upstream, which always includes HTML; calling `readableEmail` directly still defaults to including it.

HTML is returned as data and is not sanitized for browser rendering. MIME parsing uses [MailParser](https://nodemailer.com/extras/mailparser), including charset and transfer-encoding decoding. Parsing buffers the message and attachments in memory; very large messages require corresponding available memory.

## Live API validation

The live suite is separate from the mock tests and requires both an explicit target and API key. It prints check names and timings, without email contents, account details, passwords, or credentials. Use an environment variable or your secret manager for the API key.

```bash
export OPENARCHIVER_API_URL=https://archiver.example.com
read -rsp 'OpenArchiver API key: ' OPENARCHIVER_API_KEY
export OPENARCHIVER_API_KEY
npm run test:live
```

The read-only suite checks core/full discovery, authentication, every read tool, MIME decoding, attachment metadata, search filters/scopes/strategies/sorting, pagination, and missing-resource errors. It needs a populated archive and an administrative API key for full coverage.

Explicitly enable live writes when testing administrative operations:

```bash
npm run test:live -- --mutations --reindex-missing
```

`--mutations` creates one uniquely named temporary user with the `end_user` role, verifies changes, then deletes it and verifies absence in a `finally` block. It never changes existing users. `--reindex-missing` exercises both source and global missing-only reindex requests. `--reindex-full` additionally rebuilds both scopes and waits for indexing completion between requests. These operations create audit records and queue history. `OPENARCHIVER_TEST_REPORT` optionally names a JSON report file; it contains only test metadata.

Package creation runs the TypeScript build automatically (`npm pack`). The package includes the compiled modules and README, and the CLI has a Node interpreter line for Unix systems.
