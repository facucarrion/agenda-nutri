import "server-only";

import { accessState } from "@/lib/access";
import { getPublicProfile, getPublicSlots } from "@/lib/public-booking";
import { rateLimit } from "@/lib/rate-limit";
import type { Modality, RuleModality } from "@/lib/slots";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Json } from "@/types/database";
import { sendButtons, sendList, sendText, type ListRow } from "./api";
import { createWhatsappBooking, findPatientByWhatsapp } from "./booking";
import type { IncomingMessage } from "./webhook";

// Booking conversation, one step at a time:
//   type -> day -> time -> (modality) -> (name) -> confirm
// Lists and buttons carry ids like "day:2026-12-15" so the bot never has to
// guess from free text. Typing "cancelar" leaves; "hola" starts over.

const SESSION_MINUTES = 30;
const DAYS_AHEAD = 21;
const MAX_ROWS = 10;

type Step = "type" | "day" | "time" | "modality" | "name" | "confirm";

type SessionData = {
  typeId?: string;
  typeName?: string;
  date?: string; // local YYYY-MM-DD
  startsAt?: string; // UTC ISO
  slotModality?: RuleModality;
  modality?: Modality;
  patientId?: string | null;
  firstName?: string;
  lastName?: string;
};

type Ctx = {
  msg: IncomingMessage;
  siteUrl: string;
  nutritionist: {
    id: string;
    slug: string;
    name: string;
    timezone: string;
  };
};

const CANCEL_WORDS = ["cancelar", "salir", "chau", "basta"];
const RESTART_WORDS = ["hola", "menu", "inicio", "empezar", "reservar", "turno"];

const normalize = (text: string) =>
  text
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");

// ---------------------------------------------------------------- entry point

export async function handleIncomingMessage(
  msg: IncomingMessage,
  siteUrl: string,
) {
  const admin = createAdminClient();

  // Meta retries until it gets a 200: process each message once.
  const seen = await admin
    .from("whatsapp_processed_messages")
    .insert({ message_id: msg.id });
  if (seen.error) return;

  // Ignore floods from one number without answering them.
  const allowed = await rateLimit({
    name: "wa:from",
    id: `${msg.phoneNumberId}:${msg.from}`,
    max: 40,
    windowSeconds: 600,
    failOpen: true,
  });
  if (!allowed) return;

  const { data: number } = await admin
    .from("whatsapp_numbers")
    .select(
      "nutritionists(id, slug, full_name, business_name, timezone, plan, trial_ends_at, active_until)",
    )
    .eq("phone_number_id", msg.phoneNumberId)
    .maybeSingle();
  const n = number?.nutritionists;
  if (!n) {
    console.error("[whatsapp] no nutritionist for this phone_number_id");
    return;
  }

  const ctx: Ctx = {
    msg,
    siteUrl,
    nutritionist: {
      id: n.id,
      slug: n.slug,
      name: n.business_name || n.full_name || "tu nutricionista",
      timezone: n.timezone,
    },
  };

  if (accessState(n).status === "expired") {
    await reply(ctx, "Por ahora no estamos tomando turnos por este medio. Disculpá las molestias.");
    return;
  }

  const session = await loadSession(ctx);
  const text = msg.text !== null ? normalize(msg.text) : null;

  if (text !== null && CANCEL_WORDS.includes(text)) {
    await clearSession(ctx);
    await reply(ctx, "Listo, no reservé nada. Cuando quieras sacar un turno, escribime *hola*.");
    return;
  }

  if (!session || (text !== null && RESTART_WORDS.includes(text))) {
    await start(ctx);
    return;
  }

  await continueFlow(ctx, session.step as Step, session.data as SessionData);
}

// ---------------------------------------------------------------- sessions

async function loadSession(ctx: Ctx) {
  const admin = createAdminClient();
  const { data } = await admin
    .from("whatsapp_sessions")
    .select("step, data, expires_at")
    .eq("nutritionist_id", ctx.nutritionist.id)
    .eq("wa_id", ctx.msg.from)
    .maybeSingle();
  if (!data || new Date(data.expires_at) < new Date()) return null;
  return data;
}

async function saveSession(ctx: Ctx, step: Step, data: SessionData) {
  const admin = createAdminClient();
  await admin.from("whatsapp_sessions").upsert({
    nutritionist_id: ctx.nutritionist.id,
    wa_id: ctx.msg.from,
    step,
    data: data as Json,
    expires_at: new Date(Date.now() + SESSION_MINUTES * 60_000).toISOString(),
    updated_at: new Date().toISOString(),
  });
}

async function clearSession(ctx: Ctx) {
  const admin = createAdminClient();
  await admin
    .from("whatsapp_sessions")
    .delete()
    .eq("nutritionist_id", ctx.nutritionist.id)
    .eq("wa_id", ctx.msg.from);
  // Opportunistic cleanup of abandoned conversations.
  await admin
    .from("whatsapp_sessions")
    .delete()
    .lt("expires_at", new Date().toISOString());
}

// ---------------------------------------------------------------- helpers

const reply = (ctx: Ctx, text: string) =>
  sendText(ctx.msg.phoneNumberId, ctx.msg.from, text);

function localDate(date: Date, timezone: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(date);
}

function addDays(ymd: string, days: number) {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// "Martes 15/12" for a local YYYY-MM-DD (noon UTC avoids day shifts).
function dayLabel(ymd: string) {
  const date = new Date(`${ymd}T12:00:00Z`);
  const weekday = new Intl.DateTimeFormat("es-AR", {
    weekday: "long",
    timeZone: "UTC",
  }).format(date);
  const [, m, d] = ymd.split("-");
  return `${capitalize(weekday)} ${d}/${m}`;
}

function timeLabel(iso: string, timezone: string) {
  return new Intl.DateTimeFormat("es-AR", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: timezone,
  }).format(new Date(iso));
}

const MODALITY_LABEL: Record<Modality, string> = {
  in_person: "Presencial",
  virtual: "Virtual",
};

// ---------------------------------------------------------------- steps

async function start(ctx: Ctx) {
  const profile = await getPublicProfile(ctx.nutritionist.slug);
  const types = profile?.types ?? [];
  const firstName = ctx.msg.profileName?.split(" ")[0];
  const hello = `¡Hola${firstName ? ` ${firstName}` : ""}! Soy el asistente de turnos de ${ctx.nutritionist.name}.`;

  if (types.length === 0) {
    await clearSession(ctx);
    await reply(ctx, `${hello} Por ahora no hay turnos disponibles para reservar por acá.`);
    return;
  }

  if (types.length === 1) {
    const [type] = types;
    await reply(ctx, `${hello} Te ayudo a reservar un turno de *${type.name}*. Escribí *cancelar* en cualquier momento para salir.`);
    await showDays(ctx, { typeId: type.id, typeName: type.name });
    return;
  }

  await saveSession(ctx, "type", {});
  await sendList(
    ctx.msg.phoneNumberId,
    ctx.msg.from,
    `${hello}\n\n¿Qué tipo de consulta querés reservar?\n\n_Escribí *cancelar* en cualquier momento para salir._`,
    "Ver consultas",
    types.slice(0, MAX_ROWS).map((t) => ({
      id: `type:${t.id}`,
      title: t.name,
      description: `${t.duration_minutes} min`,
    })),
  );
}

async function showDays(ctx: Ctx, data: SessionData) {
  const today = localDate(new Date(), ctx.nutritionist.timezone);
  const slots = await getPublicSlots(
    ctx.nutritionist.slug,
    data.typeId!,
    today,
    addDays(today, DAYS_AHEAD),
  );
  if (!slots.ok) {
    await clearSession(ctx);
    await reply(ctx, slots.error);
    return;
  }

  const perDay = new Map<string, number>();
  for (const s of slots.slots) {
    const day = localDate(new Date(s.starts_at), ctx.nutritionist.timezone);
    perDay.set(day, (perDay.get(day) ?? 0) + 1);
  }
  if (perDay.size === 0) {
    await clearSession(ctx);
    await reply(ctx, `No hay horarios libres en las próximas ${DAYS_AHEAD / 7} semanas. Probá de nuevo más adelante.`);
    return;
  }

  const rows: ListRow[] = [...perDay.entries()]
    .slice(0, MAX_ROWS)
    .map(([day, count]) => ({
      id: `day:${day}`,
      title: dayLabel(day),
      description: count === 1 ? "1 horario libre" : `${count} horarios libres`,
    }));

  await saveSession(ctx, "day", { ...data, date: undefined, startsAt: undefined });
  await sendList(ctx.msg.phoneNumberId, ctx.msg.from, "¿Qué día te queda bien?", "Ver días", rows);
}

async function showTimes(ctx: Ctx, data: SessionData, offset = 0) {
  const slots = await getPublicSlots(ctx.nutritionist.slug, data.typeId!, data.date!, data.date!);
  const list = slots.ok ? slots.slots : [];
  if (list.length === 0) {
    await reply(ctx, "Ese día ya no tiene horarios libres. Elegí otro.");
    await showDays(ctx, data);
    return;
  }

  const page = list.slice(offset);
  const more = page.length > MAX_ROWS;
  const shown = more ? page.slice(0, MAX_ROWS - 1) : page;
  const rows: ListRow[] = shown.map((s) => ({
    id: `time:${s.starts_at}`,
    title: `${timeLabel(s.starts_at, ctx.nutritionist.timezone)} hs`,
    description:
      s.modality === "both"
        ? "Presencial o virtual"
        : `Solo ${MODALITY_LABEL[s.modality].toLowerCase()}`,
  }));
  if (more) {
    rows.push({ id: `more:${offset + shown.length}`, title: "Más horarios", description: "Ver los siguientes" });
  }

  await saveSession(ctx, "time", data);
  await sendList(
    ctx.msg.phoneNumberId,
    ctx.msg.from,
    `Horarios del ${dayLabel(data.date!).toLowerCase()}:`,
    "Ver horarios",
    rows,
  );
}

async function askModality(ctx: Ctx, data: SessionData) {
  await saveSession(ctx, "modality", data);
  await sendButtons(ctx.msg.phoneNumberId, ctx.msg.from, "¿Cómo preferís el turno?", [
    { id: "mod:in_person", title: "Presencial" },
    { id: "mod:virtual", title: "Virtual" },
  ]);
}

async function askNameOrConfirm(ctx: Ctx, data: SessionData) {
  const patient = await findPatientByWhatsapp(ctx.nutritionist.id, ctx.msg.from);
  if (patient) {
    await askConfirm(ctx, {
      ...data,
      patientId: patient.id,
      firstName: patient.first_name,
      lastName: patient.last_name,
    });
    return;
  }
  await saveSession(ctx, "name", { ...data, patientId: null });
  await reply(ctx, "¿A nombre de quién es el turno? Escribime *nombre y apellido*.");
}

async function askConfirm(ctx: Ctx, data: SessionData) {
  await saveSession(ctx, "confirm", data);
  const tz = ctx.nutritionist.timezone;
  const summary = [
    "Revisá tu turno:",
    "",
    `*${data.typeName}* con ${ctx.nutritionist.name}`,
    `📅 ${dayLabel(localDate(new Date(data.startsAt!), tz))}`,
    `🕐 ${timeLabel(data.startsAt!, tz)} hs`,
    `📍 ${MODALITY_LABEL[data.modality!]}`,
    `👤 ${data.firstName} ${data.lastName}`,
    "",
    `Al confirmar aceptás la política de privacidad: ${ctx.siteUrl}/privacidad`,
  ].join("\n");
  await sendButtons(ctx.msg.phoneNumberId, ctx.msg.from, summary, [
    { id: "confirm:yes", title: "Confirmar" },
    { id: "confirm:no", title: "Cancelar" },
  ]);
}

async function book(ctx: Ctx, data: SessionData) {
  const result = await createWhatsappBooking({
    nutritionistId: ctx.nutritionist.id,
    slug: ctx.nutritionist.slug,
    typeId: data.typeId!,
    startsAt: data.startsAt!,
    modality: data.modality!,
    waId: ctx.msg.from,
    patientId: data.patientId ?? null,
    firstName: data.firstName!,
    lastName: data.lastName!,
  });

  if (!result.ok) {
    await reply(ctx, `${result.error} Elegí otro horario.`);
    await showTimes(ctx, data);
    return;
  }

  await clearSession(ctx);
  const tz = ctx.nutritionist.timezone;
  await reply(
    ctx,
    `✅ ¡Listo, ${data.firstName}! Tu turno quedó reservado para el *${dayLabel(localDate(new Date(data.startsAt!), tz)).toLowerCase()} a las ${timeLabel(data.startsAt!, tz)} hs*.\n\nSi necesitás cambiarlo o cancelarlo, avisale a ${ctx.nutritionist.name}.`,
  );
}

// ---------------------------------------------------------------- dispatcher

async function continueFlow(ctx: Ctx, step: Step, data: SessionData) {
  const id = ctx.msg.replyId ?? "";
  const [kind, ...rest] = id.split(":");
  const value = rest.join(":"); // ISO times contain ":"

  switch (step) {
    case "type": {
      if (kind !== "type") break;
      const profile = await getPublicProfile(ctx.nutritionist.slug);
      const type = profile?.types.find((t) => t.id === value);
      if (!type) return start(ctx);
      return showDays(ctx, { typeId: type.id, typeName: type.name });
    }

    case "day":
      if (kind !== "day" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) break;
      return showTimes(ctx, { ...data, date: value });

    case "time": {
      if (kind === "more") return showTimes(ctx, data, Number(value) || 0);
      if (kind !== "time") break;
      const slots = await getPublicSlots(ctx.nutritionist.slug, data.typeId!, data.date!, data.date!);
      const slot = slots.ok ? slots.slots.find((s) => s.starts_at === value) : undefined;
      if (!slot) {
        await reply(ctx, "Ese horario ya no está disponible.");
        return showTimes(ctx, data);
      }
      const next = { ...data, startsAt: slot.starts_at, slotModality: slot.modality };
      if (slot.modality === "both") return askModality(ctx, next);
      return askNameOrConfirm(ctx, { ...next, modality: slot.modality });
    }

    case "modality":
      if (kind !== "mod" || (value !== "in_person" && value !== "virtual")) break;
      return askNameOrConfirm(ctx, { ...data, modality: value });

    case "name": {
      const raw = (ctx.msg.text ?? "").trim().replace(/\s+/g, " ");
      const words = raw.split(" ").filter(Boolean);
      if (words.length < 2 || raw.length > 120 || /[\d@]/.test(raw)) {
        await reply(ctx, "Necesito tu *nombre y apellido*, por ejemplo: _Ana Pérez_.");
        return;
      }
      return askConfirm(ctx, {
        ...data,
        firstName: words[0],
        lastName: words.slice(1).join(" "),
      });
    }

    case "confirm":
      if (id === "confirm:yes") return book(ctx, data);
      if (id === "confirm:no") {
        await clearSession(ctx);
        await reply(ctx, "Listo, no reservé nada. Cuando quieras sacar un turno, escribime *hola*.");
        return;
      }
      break;
  }

  // Anything else (free text where a choice was expected): ask again.
  await reply(ctx, "No te entendí 🙈 Elegí una de las opciones, o escribí *hola* para empezar de nuevo o *cancelar* para salir.");
}
