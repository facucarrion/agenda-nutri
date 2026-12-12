import "server-only";

// Thin client for the WhatsApp Cloud API (Meta Graph API).
// Free-form messages (text, lists, buttons) are allowed within 24 hours of
// the patient's last message, which is always the case for the bot: it only
// answers. Messages the business starts (reminders) need approved templates.

const GRAPH_VERSION = process.env.WHATSAPP_GRAPH_VERSION || "v27.0";

export type ListRow = { id: string; title: string; description?: string };
export type Button = { id: string; title: string };

// Meta rejects the whole message when a field is too long, so cut first.
const cut = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

// Argentine mobiles arrive as 549 + area + number, but Meta expects them
// without the 9 when sending (otherwise: error 131030, not in allowed list).
export function recipientId(waId: string) {
  return /^549\d{10}$/.test(waId) ? `54${waId.slice(3)}` : waId;
}

async function send(
  phoneNumberId: string,
  to: string,
  payload: Record<string, unknown>,
) {
  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  if (!token) throw new Error("Missing WHATSAPP_ACCESS_TOKEN");

  const res = await fetch(
    `https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: recipientId(to),
        ...payload,
      }),
    },
  );

  if (!res.ok) {
    // Only Meta's error code and message: never the patient's number or text.
    const body = (await res.json().catch(() => null)) as {
      error?: { code?: number; message?: string };
    } | null;
    console.error(
      "[whatsapp] send failed",
      res.status,
      body?.error?.code,
      body?.error?.message,
    );
    return false;
  }
  return true;
}

export function sendText(phoneNumberId: string, to: string, text: string) {
  return send(phoneNumberId, to, {
    type: "text",
    text: { body: cut(text, 4096), preview_url: false },
  });
}

/** Up to 10 rows. Titles 24 chars, descriptions 72, button 20. */
export function sendList(
  phoneNumberId: string,
  to: string,
  body: string,
  button: string,
  rows: ListRow[],
) {
  return send(phoneNumberId, to, {
    type: "interactive",
    interactive: {
      type: "list",
      body: { text: cut(body, 4096) },
      action: {
        button: cut(button, 20),
        sections: [
          {
            title: cut("Opciones", 24),
            rows: rows.slice(0, 10).map((r) => ({
              id: r.id,
              title: cut(r.title, 24),
              ...(r.description ? { description: cut(r.description, 72) } : {}),
            })),
          },
        ],
      },
    },
  });
}

/** Up to 3 buttons. Titles 20 chars. */
export function sendButtons(
  phoneNumberId: string,
  to: string,
  body: string,
  buttons: Button[],
) {
  return send(phoneNumberId, to, {
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: cut(body, 1024) },
      action: {
        buttons: buttons.slice(0, 3).map((b) => ({
          type: "reply",
          reply: { id: b.id, title: cut(b.title, 20) },
        })),
      },
    },
  });
}
