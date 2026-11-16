-- יומן שליחה למיילי לקוחות אוטומטיים, כדי שכל מקרה יישלח פעם אחת.

create table if not exists public.customer_notice_emails (
  id uuid primary key default gen_random_uuid(),
  kind text not null,
  dedupe_key text not null,
  parent_id uuid not null references public.profiles (id) on delete cascade,
  to_email text not null,
  subject text not null,
  sent_at timestamptz not null default now(),
  constraint customer_notice_emails_kind_check check (kind in ('absence', 'membership_renewal')),
  constraint customer_notice_emails_dedupe_key_key unique (dedupe_key)
);

create index if not exists customer_notice_emails_parent_sent_idx
  on public.customer_notice_emails (parent_id, sent_at desc);

alter table public.customer_notice_emails enable row level security;

revoke all on table public.customer_notice_emails from public, anon, authenticated;
grant select, insert on table public.customer_notice_emails to service_role;
