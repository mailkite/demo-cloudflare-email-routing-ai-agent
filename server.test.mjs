import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { MailKite } from "mailkite";
import { verifySignature } from "./raw-server.mjs";
import { parseRawMime, deriveVerdict, canReplyFreely } from "./cloudflare-contrast/handler.mjs";

const SECRET = "whsec_test";
const body = JSON.stringify({ type: "email.received" });
const t = 1_750_000_000_000; // ms since epoch — the unit MailKite signs with
const sign = (secret, ts, raw) =>
  `t=${ts},v1=${createHmac("sha256", secret).update(`${ts}.${raw}`).digest("hex")}`;

test("accepts a valid signature within tolerance", () => {
  assert.equal(verifySignature(sign(SECRET, t, body), body, SECRET, t + 10_000), true);
});

test("rejects a wrong secret", () => {
  assert.equal(verifySignature(sign("whsec_other", t, body), body, SECRET, t + 10_000), false);
});

test("rejects a tampered body", () => {
  assert.equal(verifySignature(sign(SECRET, t, body), body + " ", SECRET, t + 10_000), false);
});

test("rejects a stale timestamp (replay)", () => {
  assert.equal(verifySignature(sign(SECRET, t, body), body, SECRET, t + 3_600_000), false);
});

test("rejects malformed headers", () => {
  assert.equal(verifySignature("v1=deadbeef", body, SECRET, t), false);
  assert.equal(verifySignature(undefined, body, SECRET, t), false);
});

test("SDK and raw implementations agree on a fresh valid signature", () => {
  const nowMs = Date.now();
  const header = sign(SECRET, nowMs, body);
  assert.equal(MailKite.verifyWebhook(header, body, SECRET), true);
  assert.equal(verifySignature(header, body, SECRET, nowMs), true);
  assert.equal(MailKite.verifyWebhook(header, body + "x", SECRET), false);
});

// ── The Cloudflare contrast, made concrete ───────────────────────────────────
// MailKite hands the agent parsed JSON with event.auth and a mk.send() that replies
// to anyone. Cloudflare's Email Worker hands you message.raw (a MIME stream you parse
// yourself, with no auth verdict in it) and a reply() scoped to the original sender.
// These two tests make both costs concrete (cloudflare-contrast/handler.mjs).

test("Cloudflare: you parse raw MIME yourself, and it has no auth verdict", () => {
  // What the email() handler actually hands you: raw RFC-822 bytes. `text` and headers
  // only exist AFTER you run a parser — and even then there's no normalized auth field.
  const raw =
    "From: ada@example.com\r\n" +
    "Subject: Re: invoice #1042\r\n" +
    "Authentication-Results: mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass\r\n" +
    "\r\n" +
    "Looks good — approved!\r\n";
  const email = parseRawMime(raw);
  assert.equal(email.text.trim(), "Looks good — approved!"); // you decoded this yourself
  assert.equal(email.auth, undefined);                       // no auth block is handed to you
  // The verdict only exists once you grep the header — which rots by relay, like Brevo:
  assert.deepEqual(deriveVerdict(email.headers), { spf: true, dkim: true, dmarc: true });
  const outlook = parseRawMime(
    "Received-SPF: Pass (protection.outlook.com designates 1.2.3.4 as permitted sender)\r\n\r\nhi",
  );
  assert.equal(deriveVerdict(outlook.headers).spf, false);   // a real pass, scored untrusted
});

test("Cloudflare: reply() can't send a fresh email to a third party", () => {
  // message.reply() only answers the ORIGINAL sender, and only if DMARC passed. There's
  // no "send to anyone" here — that's the separate Email Sending product (beta).
  assert.equal(
    canReplyFreely({ dmarcPassed: true, to: "ada@example.com", originalSender: "ada@example.com" }),
    true, // replying to the sender who passed DMARC is allowed
  );
  assert.equal(
    canReplyFreely({ dmarcPassed: true, to: "someone-else@elsewhere.com", originalSender: "ada@example.com" }),
    false, // a fresh recipient is blocked — Email Routing can't do it
  );
  assert.equal(
    canReplyFreely({ dmarcPassed: false, to: "ada@example.com", originalSender: "ada@example.com" }),
    false, // DMARC didn't pass, so even the sender-only reply is refused
  );
});
