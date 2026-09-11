import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, unlink } from "node:fs/promises";
import path from "node:path";
import { attachmentCatalog, parseEmail } from "./email.js";

export async function attachmentBytes(
  data: unknown,
  selector: { attachmentIndex?: number; filename?: string },
  downloadStored: (storagePath: string) => Promise<Buffer>,
) {
  const { metadata, parsed } = await parseEmail(data);
  const catalog = attachmentCatalog(metadata, parsed);
  const matches = catalog.filter(
    (a) =>
      (selector.attachmentIndex === undefined ||
        a.attachmentIndex === selector.attachmentIndex) &&
      (selector.filename === undefined || a.filename === selector.filename),
  );
  if (selector.attachmentIndex === undefined && selector.filename === undefined)
    throw new Error("Provide filename or attachmentIndex from get_email");
  if (!matches.length)
    throw new Error(
      "Attachment not found; use get_email to list available attachments",
    );
  if (matches.length > 1)
    throw new Error(
      "Multiple attachments have that filename; select attachmentIndex from get_email",
    );
  const selected = matches[0];
  const bytes =
    selected.source === "mime"
      ? parsed!.attachments[selected.attachmentIndex].content
      : await downloadStored(
          (metadata.attachments as { storagePath: string }[])[
            selected.attachmentIndex
          ].storagePath,
        );
  if (typeof selected.size === "number" && bytes.length !== selected.size)
    throw new Error("Attachment download size mismatch");
  return {
    bytes,
    metadata: {
      ...selected,
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
  };
}

export async function saveAttachment(
  directory: string,
  filename: string,
  bytes: Buffer,
) {
  // Prefix also avoids reserved Windows names. Neither email filenames nor tool inputs can escape this directory.
  const safeName =
    Array.from(filename, (c) => (c.charCodeAt(0) < 32 ? "_" : c))
      .join("")
      .replace(/[<>:"/\\|?*]/g, "_")
      .replace(/[. ]+$/, "")
      .slice(-160) || "attachment";
  const root = path.resolve(directory);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const target = path.join(root, `${randomUUID()}-${safeName}`);
  const handle = await open(target, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
  } catch (error) {
    await handle.close();
    await unlink(target);
    throw error;
  }
  await handle.close();
  return target;
}

type IndexedAttachment = { filename?: string; content?: string };
type SearchHit = {
  id: string;
  subject?: string;
  from?: string;
  timestamp?: number;
  attachments?: IndexedAttachment[];
  _matchesPosition?: Record<
    string,
    { start: number; length: number; indices?: number[] }[]
  >;
};

export function attachmentSearchResults(
  data: unknown,
  matchIn: "filename" | "content" | "both",
  fileExtension?: string,
) {
  if (
    !data ||
    typeof data !== "object" ||
    !("hits" in data) ||
    !Array.isArray(data.hits)
  )
    throw new Error("Invalid attachment search response");
  const result = data as {
    hits: SearchHit[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
  const fields =
    matchIn === "filename"
      ? ["attachments.filename"]
      : matchIn === "content"
        ? ["attachments.content"]
        : ["attachments.filename", "attachments.content"];
  const matches = result.hits.flatMap((hit) =>
    (hit.attachments ?? []).flatMap((attachment, index) => {
      const filename = attachment.filename ?? "attachment";
      if (
        fileExtension &&
        !filename.toLowerCase().endsWith(`.${fileExtension.toLowerCase()}`)
      )
        return [];
      const positions = fields.flatMap((field) =>
        (hit._matchesPosition?.[field] ?? [])
          .filter((p) => p.indices?.[0] === index)
          .map((p) => ({ ...p, field })),
      );
      // Current Meilisearch responses identify the matched attachment via indices.
      // Older backends may omit positions; label those results as candidates.
      if (hit._matchesPosition && !positions.length) return [];
      const text = attachment.content ?? "";
      const contentPosition =
        positions.find((p) => p.field === "attachments.content")?.start ?? 0;
      // Meilisearch offsets are UTF-8 bytes, not JS character positions.
      const start = Math.max(0, contentPosition - 160);
      const snippet = Buffer.from(text)
        .subarray(start, start + 1200)
        .toString("utf8");
      return [
        {
          emailId: hit.id,
          emailSubject: hit.subject,
          from: hit.from,
          timestamp: hit.timestamp,
          filename,
          matchConfirmed: positions.length > 0,
          matchedFields: [...new Set(positions.map((p) => p.field))],
          snippet,
          download: { emailId: hit.id, filename },
        },
      ];
    }),
  );
  return {
    matches,
    page: result.page,
    limit: result.limit,
    totalMatchingEmails: result.total,
    totalEmailPages: result.totalPages,
    nextPage: result.page < result.totalPages ? result.page + 1 : null,
    note: "Pagination counts matching emails. File extension filtering is applied within each page. Use download_attachment with emailId and filename; duplicate names require attachmentIndex from get_email. Search covers existing indexed attachment text; unindexed or unextracted content may not be found.",
  };
}
