-- WhatsApp booking bot (Meta Cloud API).
--
-- Each nutritionist books through her own WhatsApp number. The number that
-- receives a message decides whose agenda the patient books into. All three
-- tables have RLS on with no policies: only the webhook (service_role) reads
-- or writes them, and a nutritionist cannot claim someone else's number.

-- Bookings made through the bot are confirmed directly (the patient writes
-- from her own phone) and marked so the agenda can tell them apart.
alter type public.appointment_source add value if not exists 'whatsapp';

-- Meta's phone_number_id (not the visible number) -> nutritionist.
-- Filled in by hand (or from /admin later) when a number is connected.
create table public.whatsapp_numbers (
  phone_number_id text primary key,
  nutritionist_id uuid not null unique references public.nutritionists (id) on delete cascade,
  display_number text,
  created_at timestamptz not null default now()
);

alter table public.whatsapp_numbers enable row level security;

-- Where each conversation is in the booking flow. Short-lived: a session
-- expires after a while without messages and is overwritten on the next one.
-- No message text is stored (Ley 25.326), only the choices made so far.
create table public.whatsapp_sessions (
  nutritionist_id uuid not null references public.nutritionists (id) on delete cascade,
  wa_id text not null,
  step text not null,
  data jsonb not null default '{}'::jsonb,
  expires_at timestamptz not null,
  updated_at timestamptz not null default now(),
  primary key (nutritionist_id, wa_id)
);

create index whatsapp_sessions_expires_idx on public.whatsapp_sessions (expires_at);

alter table public.whatsapp_sessions enable row level security;

-- Meta retries webhooks: each message id is processed only once.
create table public.whatsapp_processed_messages (
  message_id text primary key,
  processed_at timestamptz not null default now()
);

alter table public.whatsapp_processed_messages enable row level security;
