-- חבילות מפגשים על חוג אחד: כמות ומחיר כולל שהעסק קובע.
-- included_sessions על ההרשמה: כמה מפגשים ראשונים של הסדרה כלולים. NULL = כל המפגשים.

alter table public.classes
  add column if not exists session_packages jsonb not null default '[]'::jsonb;

alter table public.enrollments
  add column if not exists included_sessions integer;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'classes_session_packages_array'
      and conrelid = 'public.classes'::regclass
  ) then
    alter table public.classes
      add constraint classes_session_packages_array
      check (jsonb_typeof(session_packages) = 'array');
  end if;
end $$;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'enrollments_included_sessions_check'
      and conrelid = 'public.enrollments'::regclass
  ) then
    alter table public.enrollments
      add constraint enrollments_included_sessions_check
      check (
        included_sessions is null
        or (included_sessions >= 1 and included_sessions <= 500)
      );
  end if;
end $$;

comment on column public.classes.session_packages is
  'חבילות מפגשים ומחיר כולל. ריק = מחיר אחד לכל התקופה.';

comment on column public.enrollments.included_sessions is
  'כמה מפגשים ראשונים של הסדרה כלולים בהרשמה. NULL = כל המפגשים.';
