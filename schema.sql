-- Encontro: esquema inicial para Supabase.
-- Execute este arquivo inteiro no SQL Editor do seu projeto Supabase.
-- O frontend usa somente a chave publicável/anon; nunca exponha service_role.

create extension if not exists pgcrypto;

create table if not exists public.servers (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 2 and 40),
  owner_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists public.server_members (
  server_id uuid not null references public.servers(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  joined_at timestamptz not null default now(),
  primary key (server_id, user_id)
);

create table if not exists public.channels (
  id uuid primary key default gen_random_uuid(),
  server_id uuid not null references public.servers(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 32),
  created_at timestamptz not null default now(),
  unique (server_id, name)
);

create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  server_id uuid not null references public.servers(id) on delete cascade,
  channel_id uuid not null references public.channels(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  author_name text not null check (char_length(btrim(author_name)) between 1 and 24),
  content text check (content is null or char_length(content) <= 2000),
  image_path text,
  created_at timestamptz not null default now(),
  constraint message_has_content check (
    (content is not null and char_length(btrim(content)) > 0) or image_path is not null
  )
);

create index if not exists server_members_user_id_idx on public.server_members(user_id);
create index if not exists channels_server_id_idx on public.channels(server_id);
create index if not exists messages_channel_created_idx on public.messages(channel_id, created_at desc);

alter table public.servers enable row level security;
alter table public.server_members enable row level security;
alter table public.channels enable row level security;
alter table public.messages enable row level security;

-- Função usada pelas políticas para conferir associação sem expor a lista de IDs dos membros.
create or replace function public.is_server_member(p_server_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.server_members sm
    where sm.server_id = p_server_id and sm.user_id = auth.uid()
  );
$$;

revoke all on function public.is_server_member(uuid) from public;
grant execute on function public.is_server_member(uuid) to authenticated;

-- Diretório público para usuários autenticados; detalhes e mensagens exigem participação.
drop policy if exists "Authenticated users can view servers" on public.servers;
create policy "Authenticated users can view servers"
  on public.servers for select to authenticated using (true);

-- Cada convidado pode consultar apenas suas próprias associações.
drop policy if exists "Users can view their memberships" on public.server_members;
create policy "Users can view their memberships"
  on public.server_members for select to authenticated using (user_id = auth.uid());

drop policy if exists "Users can leave their memberships" on public.server_members;
create policy "Users can leave their memberships"
  on public.server_members for delete to authenticated using (user_id = auth.uid());

-- Canais e mensagens só ficam visíveis para membros do servidor.
drop policy if exists "Members can view channels" on public.channels;
create policy "Members can view channels"
  on public.channels for select to authenticated using (public.is_server_member(server_id));

drop policy if exists "Members can create channels" on public.channels;
create policy "Members can create channels"
  on public.channels for insert to authenticated
  with check (public.is_server_member(server_id));

drop policy if exists "Members can read messages" on public.messages;
create policy "Members can read messages"
  on public.messages for select to authenticated using (public.is_server_member(server_id));

drop policy if exists "Members can send their own messages" on public.messages;
create policy "Members can send their own messages"
  on public.messages for insert to authenticated
  with check (
    user_id = auth.uid()
    and public.is_server_member(server_id)
    and exists (
      select 1 from public.channels c
      where c.id = public.messages.channel_id and c.server_id = public.messages.server_id
    )
  );

-- Cria servidor + associação do criador + canal inicial em uma única transação.
create or replace function public.create_server(p_name text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_server_id uuid;
  v_name text := btrim(p_name);
begin
  if v_user_id is null then
    raise exception 'É necessário entrar para criar um servidor.';
  end if;
  if v_name is null or char_length(v_name) < 2 or char_length(v_name) > 40 then
    raise exception 'O nome do servidor deve ter entre 2 e 40 caracteres.';
  end if;

  insert into public.servers (name, owner_id)
  values (v_name, v_user_id)
  returning id into v_server_id;

  insert into public.server_members (server_id, user_id)
  values (v_server_id, v_user_id);

  insert into public.channels (server_id, name)
  values (v_server_id, 'geral');

  return v_server_id;
end;
$$;

-- A listagem de servidores é pública para usuários autenticados; entrar é explícito.
create or replace function public.join_server(p_server_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
begin
  if v_user_id is null then
    raise exception 'É necessário entrar antes de participar de um servidor.';
  end if;
  if not exists (select 1 from public.servers s where s.id = p_server_id) then
    raise exception 'Servidor não encontrado.';
  end if;
  insert into public.server_members (server_id, user_id)
  values (p_server_id, v_user_id)
  on conflict (server_id, user_id) do nothing;
end;
$$;

create or replace function public.get_server_member_count(p_server_id uuid)
returns bigint
language sql
stable
security definer
set search_path = public
as $$
  select count(*) from public.server_members sm where sm.server_id = p_server_id;
$$;

revoke all on function public.create_server(text) from public;
revoke all on function public.join_server(uuid) from public;
revoke all on function public.get_server_member_count(uuid) from public;
grant execute on function public.create_server(text) to authenticated;
grant execute on function public.join_server(uuid) to authenticated;
grant execute on function public.get_server_member_count(uuid) to authenticated;

grant select on public.servers, public.server_members, public.channels, public.messages to authenticated;
grant insert on public.channels, public.messages to authenticated;
grant delete on public.server_members to authenticated;

-- Bucket privado. Os links mostrados no chat são URLs assinadas e expiram em 1 hora.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'chat-images',
  'chat-images',
  false,
  8388608,
  array['image/png', 'image/jpeg', 'image/webp']
)
on conflict (id) do update set
  public = false,
  file_size_limit = 8388608,
  allowed_mime_types = array['image/png', 'image/jpeg', 'image/webp'];

-- Caminho dos objetos: server_id/channel_id/user_id/arquivo
-- O acesso depende de o usuário estar associado ao servidor.
drop policy if exists "Members can view chat images" on storage.objects;
create policy "Members can view chat images"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'chat-images'
    and public.is_server_member(((storage.foldername(name))[1])::uuid)
  );

drop policy if exists "Users can upload their own chat images" on storage.objects;
create policy "Users can upload their own chat images"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'chat-images'
    and (storage.foldername(name))[3] = auth.uid()::text
    and public.is_server_member(((storage.foldername(name))[1])::uuid)
  );

drop policy if exists "Users can delete their own chat images" on storage.objects;
create policy "Users can delete their own chat images"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'chat-images'
    and (storage.foldername(name))[3] = auth.uid()::text
    and public.is_server_member(((storage.foldername(name))[1])::uuid)
  );
