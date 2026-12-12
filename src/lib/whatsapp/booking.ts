import "server-only";

import { POLICY_VERSION } from "@/lib/legal";
import { whatsappNumber } from "@/lib/phone";
import { getPublicSlots } from "@/lib/public-booking";
import { modalityAllowed, type Modality } from "@/lib/slots";
import { createAdminClient } from "@/lib/supabase/admin";

// Booking through WhatsApp. Same checks as the public link (the slot must be
// one the server offers), but the turno is confirmed right away: the patient
// wrote from her own phone, so there is no email to confirm.

/** An existing patient of this nutritionist with this WhatsApp number. */
export async function findPatientByWhatsapp(nutritionistId: string, waId: string) {
  const admin = createAdminClient();
  // Phones are stored as typed ("351 555-0101", "+54 9 ..."), so compare the
  // normalized form. Narrow first by the last digits to keep the query small.
  const tail = waId.slice(-6);
  const { data } = await admin
    .from("patients")
    .select("id, first_name, last_name, phone")
    .eq("nutritionist_id", nutritionistId)
    .not("phone", "is", null)
    .ilike("phone", `%${tail.slice(0, 2)}%${tail.slice(2)}%`)
    .limit(50);

  return (
    (data ?? []).find((p) => p.phone && whatsappNumber(p.phone) === waId) ??
    null
  );
}

export type WhatsappBookingInput = {
  nutritionistId: string;
  slug: string;
  typeId: string;
  startsAt: string;
  modality: Modality;
  waId: string;
  /** Set when the number already belongs to a patient. */
  patientId: string | null;
  firstName: string;
  lastName: string;
};

export type WhatsappBookingResult =
  | { ok: true; appointmentId: string }
  | { ok: false; error: string };

export async function createWhatsappBooking(
  input: WhatsappBookingInput,
): Promise<WhatsappBookingResult> {
  const startsAt = new Date(input.startsAt);
  if (Number.isNaN(startsAt.getTime())) {
    return { ok: false, error: "Horario inválido." };
  }

  const admin = createAdminClient();
  const { data: profile } = await admin
    .from("nutritionists")
    .select("timezone")
    .eq("id", input.nutritionistId)
    .single();
  const { data: type } = await admin
    .from("appointment_types")
    .select("id, duration_minutes")
    .eq("id", input.typeId)
    .eq("nutritionist_id", input.nutritionistId)
    .eq("is_active", true)
    .maybeSingle();
  if (!profile || !type) {
    return { ok: false, error: "Ese tipo de consulta ya no está disponible." };
  }

  // Check again right before booking: the list the patient saw may be old.
  const localDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: profile.timezone,
  }).format(startsAt);
  const offered = await getPublicSlots(input.slug, type.id, localDate, localDate);
  if (!offered.ok) return { ok: false, error: offered.error };
  const slot = offered.slots.find((s) => s.starts_at === startsAt.toISOString());
  if (!slot) return { ok: false, error: "Ese horario ya no está disponible." };
  if (!modalityAllowed(slot.modality, input.modality)) {
    return { ok: false, error: "Ese horario no se atiende de esa forma." };
  }

  const consent = {
    consent_at: new Date().toISOString(),
    consent_version: POLICY_VERSION,
  };

  let patientId = input.patientId;
  if (patientId) {
    // Never overwrite an existing ficha; only record consent if missing.
    await admin
      .from("patients")
      .update(consent)
      .eq("id", patientId)
      .eq("nutritionist_id", input.nutritionistId)
      .is("consent_at", null);
  } else {
    const created = await admin
      .from("patients")
      .insert({
        nutritionist_id: input.nutritionistId,
        first_name: input.firstName.slice(0, 80),
        last_name: input.lastName.slice(0, 80),
        phone: `+${input.waId}`,
        ...consent,
      })
      .select("id")
      .single();
    if (created.error) {
      return { ok: false, error: "No pudimos registrar tus datos." };
    }
    patientId = created.data.id;
  }

  const endsAt = new Date(startsAt.getTime() + type.duration_minutes * 60_000);
  const { data, error } = await admin
    .from("appointments")
    .insert({
      nutritionist_id: input.nutritionistId,
      patient_id: patientId,
      appointment_type_id: type.id,
      modality: input.modality,
      starts_at: startsAt.toISOString(),
      ends_at: endsAt.toISOString(),
      status: "confirmed",
      source: "whatsapp",
    })
    .select("id")
    .single();

  if (error) {
    // 23P01: someone took the slot between the check and the insert.
    return { ok: false, error: "Ese horario ya no está disponible." };
  }
  return { ok: true, appointmentId: data.id };
}
