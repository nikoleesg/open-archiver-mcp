# Changelog

All notable changes to this project are documented here.

## [1.0.2-http.4] - 2026-11-30

### Fixed

- README: the build-from-source example cloned the outdated `v1.0.2-http.1` tag; it now names `<TAG>` and points at the tag list, so it no longer goes stale with each release.

## [1.0.2-http.3] - 2026-11-28

### Added

- `OPENARCHIVER_KEY_SOURCE=header` (HTTP only): each request carries its own OpenArchiver API key in `X-OpenArchiver-Key` (`OPENARCHIVER_KEY_HEADER` to rename), held per request with `AsyncLocalStorage`. The server then holds no key; `OPENARCHIVER_API_KEY` must be unset. Missing key: `401`. Counts as authentication on its own; bearer and Access checks can be layered on top.

## [1.0.2-http.2] - 2026-11-28

### Changed

- `search_emails` drops Meilisearch's `_formatted` duplicate of every hit.
- `search_emails` cuts bodies and attachment texts longer than the new `bodyChars` parameter (default 2000, `0` = whole) to an excerpt around the first match, flagged with `bodyTruncated`/`bodyLength`/`bodyExcerptStart` (`contentTruncated`/`contentLength`/`contentExcerptStart` for attachments).
- `get_email` leaves the HTML body out unless the new `includeHtml: true` is passed, and reports `htmlAvailable`/`htmlLength` instead. Upstream always includes it.
- Tool descriptions tell the model when to call `get_email` and when to ask for HTML.

## [1.0.2-http.1] - 2026-11-28

Fork of upstream 1.0.2 (commit `9056f98`). Tools are unchanged.

### Added

- `TRANSPORT=http`: stateless Streamable HTTP at `POST /mcp`, JSON responses, `GET /health`.
- Required HTTP authentication: Cloudflare Access JWT (`CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD`) and/or `MCP_BEARER_TOKEN`; `MCP_AUTH=none` must be explicit.
- `MCP_ALLOWED_HOSTS` Host allowlist, `MCP_MAX_BODY_BYTES` request cap, no CORS headers.
- `OPENARCHIVER_EXCLUDE_TOOLS` to hide tools from the selected toolset.
- HTTP test suite (`test/http.test.mjs`).

### Changed

- `serverInfo.name` is `open-archiver-mcp`.
- Package renamed `open-archiver-mcp`, not published; GitHub Packages config removed.
- Node.js 20 or newer (18 is end-of-life); CI runs 20, 22 and 24.
- `jose` is a direct dependency.

## [1.0.2] - 2026-09-11

Compared with [1.0.1](https://github.com/imrasalghul/OpenArchiverMCP/releases/tag/v1.0.1).

### Added

- Added `search_attachments` for finding attachments by filename or indexed attachment text, including extension filtering such as `pdf`.
- Added `download_attachment` for retrieving attachment bytes inline through MCP or saving them to a local file.
- Added attachment metadata, match snippets, MIME types, sizes, and SHA-256 checksums to the attachment workflow.
- Added opt-in live API integration tests covering search filters, attachment discovery, API errors, user lifecycle operations, and read-only archive workflows.

### Changed

- `get_email` now decodes raw MIME into readable text and HTML instead of exposing a large serialized byte array by default.
- `get_email` now reports attachment indexes and metadata while retaining the original raw payload only when `includeRaw: true` is requested.
- `OPENARCHIVER_API_URL` is now required; the package no longer assumes or embeds a deployment-specific OpenArchiver host.
- Added a Unix Node interpreter line to the CLI entrypoint.
- Package contents are limited to the compiled distribution and documentation, and the package build runs automatically before packing.

### Fixed

- Attachment downloads validate the selected attachment, prevent ambiguous filename matches, verify the expected byte count, and return a SHA-256 checksum.
- Attachment filenames are sanitized before local file creation and files are created exclusively with restricted permissions.
- MIME parsing handles serialized Node `Buffer` responses, character-set decoding, transfer encodings, HTML-only messages, and malformed payload validation.
- Live integration tests no longer trigger reindex operations; reindex routing remains covered by non-mutating mock tests.

### Validation

- 14 local integration and unit tests pass.
- TypeScript build, ESLint, and Prettier checks pass.
- Live validation against an OpenArchiver deployment confirmed PDF filename search and a 250,383-byte PDF download with checksum verification.

## [1.0.1] - 2026-08-30

- Added GitHub Packages publication configuration and the scoped package name `@imrasalghul/openarchiver-mcp`.
- Added core and full MCP toolsets, archive statistics and health tools, user administration, queues, and reindex routing.
- Added API timeout handling, HTTP error handling, input validation, tool annotations, and protocol integration tests.

## [1.0.0]

- Initial OpenArchiver MCP server release.
