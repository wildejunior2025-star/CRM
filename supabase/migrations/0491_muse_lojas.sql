-- Conector do Muse (IA da Meta) para lojas da FWC. Uma chave por loja (só o dono) + uma de super admin pra teste.
-- O banco guarda só o HASH da chave. Só a service role alcança (RLS ligada, sem policy).
create table if not exists public.muse_loja_chaves (
  id uuid primary key default gen_random_uuid(),
  escopo text not null check (escopo in ('loja','super')),
  empresa_id uuid references public.empresas(id) on delete cascade,
  empresas_permitidas uuid[],
  nome text not null default '',
  chave_hash text not null unique,
  criada_em timestamptz not null default now(),
  usada_em timestamptz,
  revogada_em timestamptz
);
create unique index if not exists muse_loja_chaves_uma_por_loja
  on public.muse_loja_chaves(empresa_id) where escopo = 'loja' and revogada_em is null;
alter table public.muse_loja_chaves enable row level security;

create table if not exists public.muse_loja_log (
  id bigserial primary key,
  chave_id uuid,
  empresa_id uuid,
  acao text not null,
  antes jsonb,
  depois jsonb,
  criado_em timestamptz not null default now()
);
alter table public.muse_loja_log enable row level security;
create index if not exists muse_loja_log_empresa on public.muse_loja_log(empresa_id, criado_em desc);
