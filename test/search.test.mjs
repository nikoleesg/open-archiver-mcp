import assert from "node:assert/strict";
import { test } from "node:test";
import { compactSearchResults, excerpt } from "../dist/search.js";
import { readableEmail } from "../dist/email.js";

const bytes = (text, upTo) => Buffer.byteLength(text.slice(0, upTo), "utf8");

test("excerpt keeps short text whole and centres long text on the match", () => {
  assert.deepEqual(excerpt("short", 100, 0), {
    text: "short",
    truncated: false,
    start: 0,
  });
  assert.equal(excerpt("x".repeat(5000), 0).truncated, false, "0 means whole");

  const text = "a".repeat(3000) + "NEEDLE" + "b".repeat(3000);
  const cut = excerpt(text, 1000, bytes(text, 3000));
  assert.equal(cut.truncated, true);
  assert.ok(cut.text.includes("NEEDLE"));
  assert.ok(cut.text.startsWith("…") && cut.text.endsWith("…"));
  assert.equal(
    cut.start,
    3000 - 250,
    "a quarter of the window before the match",
  );

  const head = excerpt(text, 1000);
  assert.equal(head.start, 0, "no match position: start of the text");
  assert.ok(!head.text.startsWith("…"));

  const tail = excerpt(text, 1000, bytes(text, 5990));
  assert.equal(
    tail.start,
    text.length - 1000,
    "window never runs past the end",
  );
  assert.ok(!tail.text.endsWith("…"));
});

test("excerpt converts Meilisearch byte offsets for multi-byte text", () => {
  const text = "é".repeat(3000) + "NEEDLE" + "😀".repeat(2000);
  const cut = excerpt(text, 500, bytes(text, 3000));
  assert.ok(cut.text.includes("NEEDLE"), "match is inside the excerpt");
  assert.ok(!cut.text.includes("�"));
});

test("compactSearchResults drops _formatted and cuts long bodies and attachment text", () => {
  const body = "x".repeat(4000) + "invoice" + "y".repeat(4000);
  const pdf = "p".repeat(6000) + "invoice" + "q".repeat(100);
  const response = {
    total: 2,
    page: 1,
    hits: [
      {
        id: "long",
        subject: "Invoice",
        body,
        attachments: [
          { filename: "small.txt", content: "tiny" },
          { filename: "big.pdf", content: pdf },
        ],
        _formatted: { body: body.replace("invoice", "<em>invoice</em>") },
        _matchesPosition: {
          body: [{ start: 4000, length: 7 }],
          "attachments.content": [{ start: 6000, length: 7, indices: [1] }],
        },
      },
      { id: "short", body: "brief", _formatted: { body: "brief" } },
    ],
  };
  const out = compactSearchResults(response, 2000);
  assert.equal(out.total, 2);
  const [long, short] = out.hits;
  assert.equal(long._formatted, undefined);
  assert.equal(short._formatted, undefined);
  assert.ok(long.body.includes("invoice"));
  assert.equal(long.bodyTruncated, true);
  assert.equal(long.bodyLength, body.length);
  assert.equal(long.bodyExcerptStart, 3500);
  assert.ok(long.body.length <= 2002);
  assert.deepEqual(long.attachments[0], {
    filename: "small.txt",
    content: "tiny",
  });
  assert.ok(long.attachments[1].content.includes("invoice"));
  assert.equal(long.attachments[1].contentTruncated, true);
  assert.equal(long.attachments[1].contentLength, pdf.length);
  assert.deepEqual(
    short,
    { id: "short", body: "brief" },
    "short hits are untouched apart from _formatted",
  );

  const whole = compactSearchResults(response, 0).hits[0];
  assert.equal(whole.body, body, "bodyChars 0 keeps the whole body");
  assert.equal(whole.bodyTruncated, undefined);
  assert.equal(whole._formatted, undefined, "_formatted is always dropped");

  assert.equal(compactSearchResults(null, 2000), null);
  assert.deepEqual(compactSearchResults({ ok: true }, 2000), { ok: true });
});

test("get_email HTML is opt-in at the tool, text is always present", async () => {
  const raw =
    "Content-Type: text/html; charset=utf-8\r\n\r\n<table><tr><td>Total</td><td>$10</td></tr></table>";
  const plain = await readableEmail({ id: "e", raw }, false, false);
  assert.equal(plain.parsed.html, undefined);
  assert.equal(plain.parsed.htmlAvailable, true);
  assert.ok(plain.parsed.htmlLength > 0);
  assert.match(plain.parsed.text, /Total/);
  const withHtml = await readableEmail({ id: "e", raw }, false, true);
  assert.match(withHtml.parsed.html, /<table>/);
  assert.equal(withHtml.parsed.htmlAvailable, undefined);

  const textOnly = await readableEmail(
    { id: "e", raw: "Content-Type: text/plain\r\n\r\nhi" },
    false,
    false,
  );
  assert.equal(textOnly.parsed.htmlAvailable, false);
  assert.equal(textOnly.parsed.htmlLength, undefined);
});
