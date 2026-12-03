-- Torus Cloud 初期スキーマ。書き込みはサーバーのサービスロール（RLS をバイパス）だけ。
-- 利用者（authenticated）は、自分が members にいる組織の行を読めるだけ。

create extension if not exists pgcrypto;

create table organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 200),
  plan text not null default 'oss' check (plan in ('oss', 'team')),
  stripe_customer_id text unique,
  created_at timestamptz not null default now()
);

create table members (
  org_id uuid not null references organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'member' check (role in ('owner', 'member')),
  created_at timestamptz not null default now(),
  primary key (org_id, user_id)
);
create index members_user_idx on members (user_id);

-- 鍵そのものは保存しない。sha256 の hex と、探すための prefix だけ。
create table api_keys (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  prefix text not null unique check (prefix ~ '^[0-9a-f]{8}$'),
  key_hash text not null check (key_hash ~ '^[0-9a-f]{64}$'),
  label text,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);

create table repositories (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  project_id text not null check (project_id ~ '^[0-9a-f]{64}$'), -- イベントの project.id
  name text not null,
  github_repo text,
  created_at timestamptz not null default now(),
  unique (org_id, project_id)
);

create table events (
  event_id uuid not null, -- 冪等キー（組織ごとに一意。他の組織が同じ ID を送っても重複にならない）
  org_id uuid not null references organizations(id) on delete cascade,
  repository_id uuid not null references repositories(id) on delete cascade,
  type text not null check (type in ('audit.completed', 'check.completed')),
  occurred_at timestamptz not null,
  received_at timestamptz not null default now(),
  tool_version text not null,
  branch text,
  commit text,
  total integer not null check (total >= 0),
  blocking integer not null check (blocking >= 0),
  waived integer not null check (waived >= 0),
  invalid_allows integer not null check (invalid_allows >= 0),
  delta_total integer,
  by_principle jsonb not null default '{}'::jsonb,
  primary key (org_id, event_id)
);
create index events_repo_time_idx on events (repository_id, type, occurred_at desc);

create table allows (
  id bigint generated always as identity primary key,
  event_id uuid not null,
  org_id uuid not null references organizations(id) on delete cascade,
  repository_id uuid not null references repositories(id) on delete cascade,
  principle text not null,
  rule_id text not null,
  file text not null,
  line integer not null check (line >= 1),
  reason text, -- null は理由のない torus-allow
  foreign key (org_id, event_id) references events (org_id, event_id) on delete cascade
);
create index allows_repo_idx on allows (repository_id, event_id);

create table subscriptions (
  stripe_subscription_id text primary key,
  org_id uuid not null references organizations(id) on delete cascade,
  status text not null,
  price_id text,
  plan text not null check (plan in ('oss', 'team')),
  current_period_end timestamptz,
  last_event_created bigint not null, -- 最後に反映した Stripe イベントの created（秒）。これより古いイベントでは更新しない
  updated_at timestamptz not null default now()
);
create index subscriptions_org_idx on subscriptions (org_id);

-- Stripe のイベント ID で冪等にする
create table stripe_events (
  stripe_event_id text primary key,
  type text not null,
  processed_at timestamptz not null default now()
);

-- リポジトリの登録・イベント・allows を1つのトランザクションで入れる。重複（同じ組織の同じ event_id）なら false。
create function ingest_event(p_repo jsonb, p_row jsonb, p_allows jsonb)
returns boolean
language plpgsql
security invoker
as $$
declare
  inserted integer;
  v_repo uuid;
begin
  insert into repositories (org_id, project_id, name, github_repo)
  values ((p_repo->>'org_id')::uuid, p_repo->>'project_id', p_repo->>'name', p_repo->>'github_repo')
  on conflict (org_id, project_id) do update set name = excluded.name, github_repo = excluded.github_repo
  returning id into v_repo;

  insert into events (event_id, org_id, repository_id, type, occurred_at, tool_version, branch, commit,
                      total, blocking, waived, invalid_allows, delta_total, by_principle)
  select r.event_id, r.org_id, r.repository_id, r.type, r.occurred_at, r.tool_version, r.branch, r.commit,
         r.total, r.blocking, r.waived, r.invalid_allows, r.delta_total, r.by_principle
  from jsonb_populate_record(null::events, p_row || jsonb_build_object('repository_id', v_repo)) as r
  on conflict (org_id, event_id) do nothing;
  get diagnostics inserted = row_count;
  if inserted = 0 then
    return false;
  end if;
  insert into allows (event_id, org_id, repository_id, principle, rule_id, file, line, reason)
  select (p_row->>'event_id')::uuid, (p_row->>'org_id')::uuid, v_repo, a.principle, a.rule_id, a.file, a.line, a.reason
  from jsonb_to_recordset(p_allows) as a(principle text, rule_id text, file text, line integer, reason text);
  return true;
end;
$$;
revoke all on function ingest_event(jsonb, jsonb, jsonb) from public, anon, authenticated;
grant execute on function ingest_event(jsonb, jsonb, jsonb) to service_role;

-- Stripe のイベントの記録とプランの反映を1つのトランザクションで。処理済みなら false。
-- 購読の更新は、そのイベントの created が最後に反映したものより新しいときだけ。
-- 組織の plan は「team の購読が1つでもあるか」で決める（1つの購読で組織全体を上書きしない）。
create function apply_stripe_event(p_event_id text, p_type text, p_created bigint, p_change jsonb)
returns boolean
language plpgsql
security invoker
as $$
declare
  inserted integer;
  v_org uuid;
begin
  insert into stripe_events (stripe_event_id, type) values (p_event_id, p_type) on conflict do nothing;
  get diagnostics inserted = row_count;
  if inserted = 0 then
    return false;
  end if;
  if p_change is null then
    return true;
  end if;
  select id into v_org from organizations where stripe_customer_id = p_change->>'customerId';
  if v_org is null then
    raise exception 'unknown stripe customer' using errcode = 'P0002';
  end if;
  insert into subscriptions (stripe_subscription_id, org_id, status, price_id, plan, current_period_end, last_event_created, updated_at)
  values (p_change->>'subscriptionId', v_org, p_change->>'status', p_change->>'priceId', p_change->>'plan',
          (p_change->>'currentPeriodEnd')::timestamptz, p_created, now())
  on conflict (stripe_subscription_id) do update
    set status = excluded.status, price_id = excluded.price_id, plan = excluded.plan,
        current_period_end = excluded.current_period_end, last_event_created = excluded.last_event_created,
        updated_at = now()
    where subscriptions.last_event_created < excluded.last_event_created;
  update organizations
    set plan = case when exists (select 1 from subscriptions s where s.org_id = v_org and s.plan = 'team') then 'team' else 'oss' end
    where id = v_org;
  return true;
end;
$$;
revoke all on function apply_stripe_event(text, text, bigint, jsonb) from public, anon, authenticated;
grant execute on function apply_stripe_event(text, text, bigint, jsonb) to service_role;

-- RLS: 全部の表で有効にする。書き込みの policy は作らない（サービスロールだけが書ける）。
alter table organizations enable row level security;
alter table members enable row level security;
alter table api_keys enable row level security;
alter table repositories enable row level security;
alter table events enable row level security;
alter table allows enable row level security;
alter table subscriptions enable row level security;
alter table stripe_events enable row level security;

-- members は自分の行だけ読める。他の表は「自分が members にいる組織」の行だけ。
create policy members_select_own on members for select to authenticated using (user_id = auth.uid());

create policy organizations_select on organizations for select to authenticated
  using (id in (select org_id from members where user_id = auth.uid()));
create policy repositories_select on repositories for select to authenticated
  using (org_id in (select org_id from members where user_id = auth.uid()));
create policy events_select on events for select to authenticated
  using (org_id in (select org_id from members where user_id = auth.uid()));
create policy allows_select on allows for select to authenticated
  using (org_id in (select org_id from members where user_id = auth.uid()));
create policy subscriptions_select on subscriptions for select to authenticated
  using (org_id in (select org_id from members where user_id = auth.uid()));

-- api_keys と stripe_events は、利用者向けの policy を作らない（サービスロールだけ）。

-- 権限: anon と authenticated は全部外してから、必要な select だけを付ける。今後作る表にも既定で付けない。
revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
alter default privileges in schema public revoke all on functions from anon, authenticated;

grant select on members, organizations, repositories, events, allows, subscriptions to authenticated;
-- 注意: authenticated が読めるのは RLS の policy を通った行だけ。subscriptions の price_id なども見える。
