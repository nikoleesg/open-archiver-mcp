import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { readableEmail } from "../dist/email.js";

const mime = Buffer.from(
  [
    "From: =?UTF-8?Q?Jos=C3=A9?= <sender@example.com>",
    "To: Reader <reader@example.com>",
    "Subject: =?UTF-8?Q?Receipt_=E2=9C=93?=",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="test-boundary"',
    "",
    "--test-boundary",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: quoted-printable",
    "",
    "Paid =E2=82=AC10.00",
    "--test-boundary",
    "Content-Type: application/octet-stream",
    'Content-Disposition: attachment; filename="receipt.bin"',
    "Content-Transfer-Encoding: base64",
    "",
    "AAECAw==",
    "--test-boundary--",
    "",
  ].join("\r\n"),
);

test("get_email decodes serialized Buffer MIME and attachment metadata", async () => {
  const data = { id: "email", raw: mime.toJSON(), thread: [{ id: "related" }] };
  const output = await readableEmail(data);
  assert.equal(output.id, "email");
  assert.deepEqual(output.thread, data.thread);
  assert.equal(output.raw, undefined);
  assert.equal(output.parsed.subject, "Receipt ✓");
  assert.match(output.parsed.from, /José/);
  assert.match(output.parsed.text, /Paid €10.00/);
  const attachment = output.parsed.attachments[0];
  assert.equal(attachment.filename, "receipt.bin");
  assert.equal(attachment.size, 4);
  assert.equal(
    attachment.sha256,
    createHash("sha256")
      .update(Buffer.from([0, 1, 2, 3]))
      .digest("hex"),
  );
  assert.equal(attachment.content, undefined);
  assert.deepEqual((await readableEmail(data, true)).raw, data.raw);
});

test("string MIME, HTML-only content, and existing metadata-only responses", async () => {
  const data = await readableEmail({
    id: "email",
    raw: "Content-Type: text/html; charset=utf-8\r\n\r\n<p>Hello <b>reader</b></p>",
  });
  assert.match(data.parsed.text, /Hello reader/);
  assert.match(data.parsed.html, /<b>reader<\/b>/);
  assert.deepEqual(await readableEmail({ id: "email", raw: null }), {
    id: "email",
    raw: null,
  });
});

test("malformed MIME byte arrays are not silently corrupted", async () => {
  for (const raw of [
    { type: "Buffer", data: [256] },
    { type: "Buffer", data: [-1] },
    { type: "Buffer", data: [1.1] },
    { type: "Buffer", data: ["1"] },
    { type: "unknown", data: [] },
  ])
    await assert.rejects(readableEmail({ raw }), /unsupported raw MIME format/);
  await assert.rejects(readableEmail(null), /expected an object/);
});

test("built command has a Unix interpreter line", () => {
  assert.ok(
    readFileSync(
      new URL("../dist/index.js", import.meta.url),
      "utf8",
    ).startsWith("#!/usr/bin/env node\n"),
  );
});
