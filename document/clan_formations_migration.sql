begin;

alter table public.board_posts
  add column if not exists post_kind text not null default 'timeline',
  alter column battle_time_seconds drop not null,
  alter column battle_date drop not null;

alter table public.board_posts
  drop constraint if exists board_posts_kind_battle_check,
  add constraint board_posts_kind_battle_check check (
    (post_kind = 'timeline' and battle_time_seconds is not null and battle_date is not null)
    or (post_kind = 'party' and battle_time_seconds is null and battle_date is null)
  );

create or replace view public.board_posts_current_month as
select bp.*
from public.board_posts bp
join public.setting_clanbattle sc
  on sc.id = 0
 and bp.yearmonth = sc.yearmonth;

create or replace function public.valid_clan_formation_party(party text[])
returns boolean language sql immutable strict as $$
  select cardinality(party) = 0 or (
    cardinality(party) = 5 and (
      select count(distinct name) from unnest(party) as member(name)
      where name <> '' and name = btrim(name)
    ) = 5
  );
$$;

create table if not exists public.clan_member_formations (
  id uuid primary key default gen_random_uuid(),
  clanid text not null,
  memberid text not null,
  yearmonth text not null check (yearmonth ~ '^[0-9]{6}$'),
  boss_index smallint not null check (boss_index between 1 and 5),
  source_board_id text,
  party text[] not null default '{}',
  damage bigint not null check (damage between 0 and 9007199254740991),
  rental_character text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by text not null,
  foreign key (clanid, memberid) references public.clan_members (clanid, memberid) on delete cascade,
  check (public.valid_clan_formation_party(party)),
  check ((cardinality(party) = 0) = (source_board_id is null)),
  check (rental_character is null or rental_character = any (party))
);

create index if not exists clan_member_formations_scope_idx
  on public.clan_member_formations (clanid, memberid, yearmonth, boss_index, created_at, id);

alter table public.clan_member_formations enable row level security;
revoke all on public.clan_member_formations from anon, authenticated;
grant select, insert, update, delete on public.clan_member_formations to service_role;

commit;
