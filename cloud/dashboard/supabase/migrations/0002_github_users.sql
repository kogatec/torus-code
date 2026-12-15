-- GitHub のアカウントでのユーザー登録（0001 の上に足す）。
-- profiles は「Torus のアカウント」。Supabase Auth の利用者（auth.users）1人につき1行で、GitHub の identity から作る。
-- 書き込みはサーバーのサービスロールだけ（ログインのコールバックが upsert_profile を呼ぶ）。利用者は自分の行を読めるだけ。
--
-- つなぎ方：profiles → members（組織ごとの役割）→ organizations → repositories・api_keys・subscriptions・stripe_customer_id。
-- あとで足すもの：
--   チーム … teams(org_id)・team_members(team_id, user_id → profiles)・team_repositories(team_id, repository_id) を足し、
--            repository_role() でチームの所属も見るようにする（リポジトリを読めるかの判断は、この関数の1か所に置く）。
--   役割   … members.role の check と、アプリの読める役割（lib/repo-api.ts の READ_ROLES）を一緒に変える。
--   招待   … まだ登録していない人は profiles がないので、GitHub の数値の ID（github_id）で招待を持ち、登録のときに結ぶ。

create table profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  -- GitHub の数値の ID。ログイン名と違って変わらないので、人を結ぶときはこちらを使う
  github_id bigint not null unique check (github_id > 0),
  -- ログイン名は変えられ、空いた名前は他人が取れるので、一意にしない（登録のたびに新しい値で上書きする）
  github_login text not null check (github_login ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$'),
  display_name text check (char_length(display_name) between 1 and 255),
  -- 画面に出すので、GitHub のアイコンの置き場だけを許す（ほかの URL は null で入れる）
  avatar_url text check (avatar_url ~ '^https://avatars\.githubusercontent\.com/'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_sign_in_at timestamptz not null default now()
);
create index profiles_github_login_idx on profiles (lower(github_login));

-- members の利用者は profiles を参照する（GitHub で登録した人だけが組織に入れる。PostgREST で members から profiles を埋め込める）。
-- profiles のない members の行が既にあると、この変更は失敗する（0001 はまだどの環境にも流していない）。
alter table members drop constraint members_user_id_fkey;
alter table members add constraint members_user_id_fkey foreign key (user_id) references profiles(id) on delete cascade;

-- GitHub の identity から profiles を作るか更新する。新しく作ったら true（サインアップ）、更新なら false（ログイン）。
-- 値はサーバーが Supabase Auth の応答（利用者が書き換えられない identity_data）から取り出して渡す。
-- 同じ github_id の別の行があれば一意制約で失敗する（その場合はログインを止め、人が調べる）。
create function upsert_profile(p_profile jsonb)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
declare
  inserted integer;
begin
  insert into public.profiles (id, github_id, github_login, display_name, avatar_url)
  values ((p_profile->>'id')::uuid, (p_profile->>'github_id')::bigint, p_profile->>'github_login',
          p_profile->>'display_name', p_profile->>'avatar_url')
  on conflict (id) do nothing;
  get diagnostics inserted = row_count;
  if inserted > 0 then
    return true;
  end if;
  update public.profiles
    set github_id = (p_profile->>'github_id')::bigint, github_login = p_profile->>'github_login',
        display_name = p_profile->>'display_name', avatar_url = p_profile->>'avatar_url',
        last_sign_in_at = now(), updated_at = now()
    where id = (p_profile->>'id')::uuid;
  return false;
end;
$$;
revoke all on function upsert_profile(jsonb) from public, anon, authenticated;
grant execute on function upsert_profile(jsonb) to service_role;

-- 利用者（authenticated）が自分の JWT で呼ぶ。そのリポジトリの組織での自分の役割。メンバーでなければ（リポジトリがなくても）null。
-- RLS に頼るだけでなく、ここでも auth.uid() で絞る（RLS の設定を誤っても、他人の組織の役割は返らない）。
create function repository_role(p_repo uuid)
returns text
language sql
stable
security invoker
set search_path = ''
as $$
  select m.role
  from public.repositories r
  join public.members m on m.org_id = r.org_id
  where r.id = p_repo and m.user_id = (select auth.uid())
$$;
revoke all on function repository_role(uuid) from public, anon, authenticated;
grant execute on function repository_role(uuid) to authenticated;

-- RLS: 自分の行だけ読める。書き込みの policy は作らない（サービスロールの upsert_profile だけが書く）。
-- 同じ組織の人の profiles を見せるのは、チームの画面を作るときに決める（今は見せない）。
alter table profiles enable row level security;
create policy profiles_select_own on profiles for select to authenticated using (id = (select auth.uid()));
grant select on profiles to authenticated;
