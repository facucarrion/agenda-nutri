import { after, NextResponse, type NextRequest } from "next/server";
import { siteUrl } from "@/lib/email";
import { handleIncomingMessage } from "@/lib/whatsapp/bot";
import { parseMessages, validSignature } from "@/lib/whatsapp/webhook";

// Webhook of the WhatsApp Cloud API (Meta). Configure it in the Meta app:
// WhatsApp > Configuration > Webhook, with this URL and WHATSAPP_VERIFY_TOKEN,
// and subscribe to the "messages" field.

// GET: Meta checks that the URL is ours before saving it.
export function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const expected = process.env.WHATSAPP_VERIFY_TOKEN;

  if (
    expected &&
    params.get("hub.mode") === "subscribe" &&
    params.get("hub.verify_token") === expected
  ) {
    return new Response(params.get("hub.challenge") ?? "", { status: 200 });
  }
  return new Response("Forbidden", { status: 403 });
}

// POST: incoming messages and status updates.
export async function POST(request: NextRequest) {
  const raw = await request.text();
  if (!validSignature(raw, request.headers.get("x-hub-signature-256"))) {
    return new Response("Invalid signature", { status: 401 });
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return new Response("Bad request", { status: 400 });
  }

  // Answer Meta right away (it retries slow webhooks) and reply to the
  // patient after the response is sent.
  const messages = parseMessages(body);
  const origin = siteUrl(request.nextUrl.origin);
  after(async () => {
    for (const msg of messages) {
      try {
        await handleIncomingMessage(msg, origin);
      } catch (error) {
        console.error("[whatsapp] failed to handle message", error instanceof Error ? error.message : error);
      }
    }
  });

  return NextResponse.json({ ok: true });
}
