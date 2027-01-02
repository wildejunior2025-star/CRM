-- Conexão do Muse do DONO DO SISTEMA (Wilde). Separada das conexões de loja (muse_loja_chaves).
-- Só o hash da chave fica no banco. RLS ligada, sem policy: só a service role alcança.
create table if not exists public.muse_admin_chaves (
  id uuid primary key default gen_random_uuid(),
  chave_hash text not null unique,
  criada_em timestamptz not null default now(),
  usada_em timestamptz,
  revogada_em timestamptz
);
alter table public.muse_admin_chaves enable row level security;
