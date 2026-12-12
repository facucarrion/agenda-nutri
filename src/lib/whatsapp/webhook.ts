import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";

// Meta signs every webhook with the app secret: X-Hub-Signature-256 is
// "sha256=" + HMAC-SHA256 of the raw body. Anything without a valid
// signature is not from Meta and is dropped.
export function validSignature(rawBody: string, header: string | null) {
  const secret = process.env.WHATSAPP_APP_SECRET;
  if (!secret || !header?.startsWith("sha256=")) return false;

  const expected = createHmac("sha256", secret).update(rawBody).digest();
  const received = Buffer.from(header.slice("sha256=".length), "hex");
  return (
    received.length === expected.length && timingSafeEqual(received, expected)
  );
}

/** What the bot needs from one incoming message. */
export type IncomingMessage = {
  /** Meta's id, used to ignore retries. */
  id: string;
  /** Our number that received it: decides the nutritionist. */
  phoneNumberId: string;
  /** The patient's WhatsApp id (international number, digits only). */
  from: string;
  /** Name on the patient's WhatsApp profile, if any. */
  profileName: string | null;
  /** Typed text, or null for a tap on a list or button. */
  text: string | null;
  /** Id of the list row or button tapped. */
  replyId: string | null;
};

type WebhookBody = {
  object?: string;
  entry?: {
    changes?: {
      field?: string;
      value?: {
        metadata?: { phone_number_id?: string };
        contacts?: { wa_id?: string; profile?: { name?: string } }[];
        messages?: {
          id?: string;
          from?: string;
          type?: string;
          text?: { body?: string };
          interactive?: {
            type?: string;
            list_reply?: { id?: string };
            button_reply?: { id?: string };
          };
          button?: { payload?: string; text?: string };
        }[];
      };
    }[];
  }[];
};

// Flattens a webhook into the messages it carries. Status updates (sent,
// delivered, read) carry no messages and are skipped.
export function parseMessages(body: unknown): IncomingMessage[] {
  const data = body as WebhookBody;
  if (data?.object !== "whatsapp_business_account") return [];

  const out: IncomingMessage[] = [];
  for (const entry of data.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field !== "messages") continue;
      const value = change.value;
      const phoneNumberId = value?.metadata?.phone_number_id;
      if (!phoneNumberId) continue;

      for (const msg of value?.messages ?? []) {
        if (!msg.id || !msg.from) continue;
        const contact = value?.contacts?.find((c) => c.wa_id === msg.from);
        const replyId =
          msg.interactive?.list_reply?.id ??
          msg.interactive?.button_reply?.id ??
          msg.button?.payload ??
          null;
        out.push({
          id: msg.id,
          phoneNumberId,
          from: msg.from,
          profileName: contact?.profile?.name ?? null,
          text: msg.type === "text" ? (msg.text?.body ?? "") : null,
          replyId,
        });
      }
    }
  }
  return out;
}
