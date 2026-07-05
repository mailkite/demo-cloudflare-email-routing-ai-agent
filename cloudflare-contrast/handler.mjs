// CONTRAST (not the MailKite path — a faithful sketch of the Cloudflare one).
// Cloudflare Email Routing fires an Email Worker `email(message, env, ctx)` handler.
// It hands you `message.raw`: a ReadableStream of the raw RFC-822 MIME. There is NO
// parsed body and NO normalized auth verdict. So before an autonomous agent can act
// you (1) run a MIME parser yourself — Cloudflare documents postal-mime — to pull the
// text/html/attachments out of the bytes, (2) reconstruct the SPF/DKIM/DMARC verdict
// by string-matching Authentication-Results, and (3) reply under constraints:
// message.reply() only answers the ORIGINAL sender, only if DMARC passed, only once.
// Emailing anyone else means the separate Email Sending product (beta).
//
// This file sketches all three — dependency-free (a tiny illustrative MIME split
// stands in for postal-mime; don't ship this parser, use a real one). See
// ../server.mjs for the one field (event.auth) and the one call (mk.send) that
// replace all of it, and ../server.test.mjs for the two tests that make the cost real.

// (1) Parse the raw MIME yourself. Cloudflare gives you bytes, not fields. This is a
// deliberately minimal split (headers ↔ body) standing in for postal-mime — enough to
// show that `text` and the headers only exist AFTER you parse; nothing is handed to you.
export function parseRawMime(raw) {
  const str = typeof raw === "string" ? raw : Buffer.from(raw ?? "").toString("utf8");
  const sep = str.indexOf("\r\n\r\n") >= 0 ? "\r\n\r\n" : "\n\n";
  const idx = str.indexOf(sep);
  const rawHeaders = idx >= 0 ? str.slice(0, idx) : str;
  const text = idx >= 0 ? str.slice(idx + sep.length) : "";
  const headers = {};
  for (const line of rawHeaders.split(/\r?\n/)) {
    const c = line.indexOf(":");
    if (c > 0) headers[line.slice(0, c).trim().toLowerCase()] = line.slice(c + 1).trim();
  }
  // Note what's absent: no `auth`, no decoded attachments, no threadId — all yours.
  return { headers, text };
}

// (2) Derive the trust verdict from the raw Authentication-Results header. Cloudflare
// hands no auth object, so this grep is the only way — and it rots for the same reason
// the post warns about: the header format varies by upstream relay, so a legitimately
// authenticated sender can score untrusted.
export function deriveVerdict(headers) {
  const ar = (headers?.["authentication-results"] ?? "") + " " +
             (headers?.["received-spf"] ?? "");
  return {
    spf: /spf=pass/i.test(ar),
    dkim: /dkim=pass/i.test(ar),
    dmarc: /dmarc=pass/i.test(ar),
  };
}

// (3) The reply is constrained. message.reply() can answer ONLY the original sender,
// ONLY when the inbound message passed DMARC, ONLY once. It cannot send a fresh email
// to a third party — that's the separate Email Sending product (beta), and even the
// send_email binding only reaches pre-verified destination addresses. This returns
// whether Email Routing alone can deliver your intended reply.
export function canReplyFreely({ dmarcPassed, to, originalSender }) {
  if (!dmarcPassed) return false;             // reply() is DMARC-gated
  if (to !== originalSender) return false;    // can't send fresh mail to anyone else
  return true;
}

// A Cloudflare Email Worker handler: raw MIME in, you parse it, you rebuild the verdict,
// you run the agent, then you construct the reply by hand under the reply() constraints.
export async function handleCloudflareEmail(message, { runAgent, reply }) {
  // message.raw is a ReadableStream of MIME; here it's already a string/buffer for the demo.
  const email = parseRawMime(message.raw);
  const verdict = deriveVerdict(email.headers); // <-- the work event.auth removes
  const from = message.from;                     // envelope sender, trivially spoofable

  const answer = await runAgent({
    task: email.text,
    from,
    trusted: verdict.spf && verdict.dmarc,
  });

  // You can only reply() to the original sender, and only if DMARC passed. Anyone else
  // is the separate Email Sending product — so guard it, don't assume you can send.
  if (canReplyFreely({ dmarcPassed: verdict.dmarc, to: from, originalSender: from })) {
    await reply({ to: from, ...answer }); // set In-Reply-To / MIME headers by hand
  }
}
