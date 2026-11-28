import { simpleParser } from "mailparser";

// Express serializes a Node Buffer as { type: "Buffer", data: number[] }.
// Passing that directly to MCP obscures the message and greatly inflates output.
export async function parseEmail(data: unknown) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Invalid archived email response: expected an object");
  }
  const { raw, ...metadata } = data as Record<string, unknown>;
  let mime: string | Buffer;
  if (typeof raw === "string") {
    mime = raw;
  } else if (
    raw &&
    typeof raw === "object" &&
    "type" in raw &&
    raw.type === "Buffer" &&
    "data" in raw &&
    Array.isArray(raw.data) &&
    raw.data.every(
      (byte: unknown) =>
        typeof byte === "number" &&
        Number.isInteger(byte) &&
        byte >= 0 &&
        byte <= 255,
    )
  ) {
    mime = Buffer.from(raw.data);
  } else if (raw === null || raw === undefined) {
    return { metadata, raw, parsed: null };
  } else {
    throw new Error(
      "Invalid archived email response: unsupported raw MIME format",
    );
  }
  const parsed = await simpleParser(mime, {
    skipImageLinks: true,
    skipTextToHtml: true,
    checksumAlgo: "sha256",
  });
  return { metadata, raw, parsed };
}

export async function readableEmail(
  data: unknown,
  includeRaw = false,
  includeHtml = true,
) {
  const { metadata, raw, parsed } = await parseEmail(data);
  if (!parsed) return data;
  return {
    ...metadata,
    attachments: attachmentCatalog(metadata, parsed),
    parsed: {
      subject: parsed.subject,
      from: parsed.from?.text,
      to: parsed.to,
      cc: parsed.cc,
      bcc: parsed.bcc,
      date: parsed.date,
      messageId: parsed.messageId,
      text: parsed.text ?? "",
      ...(includeHtml
        ? { html: parsed.html || null }
        : {
            htmlAvailable: Boolean(parsed.html),
            ...(parsed.html ? { htmlLength: parsed.html.length } : {}),
          }),
      attachments: parsed.attachments.map((attachment, attachmentIndex) => ({
        attachmentIndex,
        filename: attachment.filename,
        contentType: attachment.contentType,
        contentDisposition: attachment.contentDisposition,
        contentId: attachment.contentId,
        size: attachment.size,
        sha256: attachment.checksum,
      })),
    },
    ...(includeRaw ? { raw } : {}),
  };
}

export function attachmentCatalog(
  metadata: Record<string, unknown>,
  parsed: Awaited<ReturnType<typeof simpleParser>> | null,
) {
  const stored = metadata.attachments;
  if (Array.isArray(stored) && stored.length) {
    return stored.map((value: unknown, attachmentIndex: number) => {
      if (
        !value ||
        typeof value !== "object" ||
        !("storagePath" in value) ||
        typeof value.storagePath !== "string"
      ) {
        throw new Error("Invalid stored attachment metadata");
      }
      const attachment = value as Record<string, unknown>;
      return {
        attachmentIndex,
        id: attachment.id,
        filename: String(attachment.filename ?? "attachment"),
        contentType: String(attachment.mimeType ?? "application/octet-stream"),
        size: attachment.sizeBytes as number,
        source: "storage" as const,
      };
    });
  }
  return (parsed?.attachments ?? []).map((attachment, attachmentIndex) => ({
    attachmentIndex,
    filename: attachment.filename ?? "attachment",
    contentType: attachment.contentType,
    size: attachment.size,
    sha256: attachment.checksum,
    source: "mime" as const,
  }));
}
