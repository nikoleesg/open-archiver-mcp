// Compacts OpenArchiver search responses for MCP clients.
//
// Meilisearch returns every hit twice: the document itself and `_formatted`, a full copy
// with <em> highlight tags. `_formatted` is dropped: nothing is lost, the body is still in
// `body` and the match positions are still in `_matchesPosition`.
//
// Long bodies and attachment texts are cut to an excerpt of `maxChars` characters around
// the first match, never just the start, and flagged so the client knows to call
// get_email for the whole message. `maxChars: 0` keeps them whole.

type MatchPosition = { start: number; length: number; indices?: number[] };
type Hit = Record<string, unknown> & {
  body?: unknown;
  attachments?: unknown;
  _formatted?: unknown;
  _matchesPosition?: Record<string, MatchPosition[]>;
};

// Meilisearch reports UTF-8 byte offsets; JavaScript strings index UTF-16 code units.
function byteToCharOffset(text: string, byteOffset: number): number {
  const bytes = Buffer.from(text, "utf8");
  const clamped = Math.max(0, Math.min(byteOffset, bytes.length));
  // A partial character at the cut decodes to one U+FFFD; that is at most one off.
  return Math.min(
    text.length,
    bytes.subarray(0, clamped).toString("utf8").length,
  );
}

export function excerpt(
  text: string,
  maxChars: number,
  matchByteOffset?: number,
): { text: string; truncated: boolean; start: number } {
  if (maxChars <= 0 || text.length <= maxChars)
    return { text, truncated: false, start: 0 };
  const match =
    matchByteOffset === undefined ? 0 : byteToCharOffset(text, matchByteOffset);
  // Some context before the match, most of the window after it.
  let start = Math.max(0, match - Math.floor(maxChars / 4));
  start = Math.min(start, text.length - maxChars);
  // Don't split a surrogate pair.
  if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start])) start -= 1;
  const end = start + maxChars;
  const body =
    (start > 0 ? "…" : "") +
    text.slice(start, end) +
    (end < text.length ? "…" : "");
  return { text: body, truncated: true, start };
}

function firstMatch(
  positions: Record<string, MatchPosition[]> | undefined,
  field: string,
  index?: number,
): number | undefined {
  const list = positions?.[field];
  if (!Array.isArray(list)) return undefined;
  const found = list.find(
    (p) => index === undefined || p.indices?.[0] === index,
  );
  return found?.start;
}

export function compactSearchResults(data: unknown, maxChars: number): unknown {
  if (!data || typeof data !== "object" || !("hits" in data)) return data;
  const response = data as { hits: unknown };
  if (!Array.isArray(response.hits)) return data;

  const hits = response.hits.map((value: unknown) => {
    if (!value || typeof value !== "object") return value;
    const { _formatted, ...hit } = value as Hit;
    void _formatted;
    const positions = hit._matchesPosition;

    if (typeof hit.body === "string") {
      const cut = excerpt(hit.body, maxChars, firstMatch(positions, "body"));
      if (cut.truncated) {
        hit.bodyLength = hit.body.length;
        hit.bodyTruncated = true;
        hit.bodyExcerptStart = cut.start;
        hit.body = cut.text;
      }
    }

    if (Array.isArray(hit.attachments)) {
      hit.attachments = hit.attachments.map((attachment: unknown, index) => {
        if (
          !attachment ||
          typeof attachment !== "object" ||
          typeof (attachment as { content?: unknown }).content !== "string"
        )
          return attachment;
        const a = attachment as Record<string, unknown> & { content: string };
        const cut = excerpt(
          a.content,
          maxChars,
          firstMatch(positions, "attachments.content", index),
        );
        if (!cut.truncated) return a;
        return {
          ...a,
          content: cut.text,
          contentLength: a.content.length,
          contentTruncated: true,
          contentExcerptStart: cut.start,
        };
      });
    }
    return hit;
  });

  return { ...(data as object), hits };
}
