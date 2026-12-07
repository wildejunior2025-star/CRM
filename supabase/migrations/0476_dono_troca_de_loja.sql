-- Dono com varias lojas (Braseiro): um login alterna entre elas.
-- A loja ativa continua sendo profiles.empresa_id (toda a RLS depende dela).
create table if not exists public.dono_lojas (
  user_id uuid not null references auth.users(id) on delete cascade,
  empresa_id uuid not null references public.empresas(id) on delete cascade,
  primary key (user_id, empresa_id)
);
alter table public.dono_lojas enable row level security;  -- sem policy: so pelas funcoes abaixo
revoke all on public.dono_lojas from anon, authenticated;

create or replace function public.minhas_lojas()
returns table(id uuid, nome text, atual boolean)
language sql stable security definer set search_path = public as $$
  select e.id, e.nome::text, e.id = p.empresa_id
  from dono_lojas d
  join empresas e on e.id = d.empresa_id
  join profiles p on p.id = d.user_id
  where d.user_id = auth.uid() and p.perfil = 'admin'
  order by e.nome
$$;

create or replace function public.trocar_loja(p_empresa uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from dono_lojas where user_id = auth.uid() and empresa_id = p_empresa) then
    raise exception 'Voce nao tem acesso a essa loja';
  end if;
  update profiles set empresa_id = p_empresa where id = auth.uid() and perfil = 'admin';
end $$;

revoke all on function public.minhas_lojas() from public, anon;
revoke all on function public.trocar_loja(uuid) from public, anon;
grant execute on function public.minhas_lojas() to authenticated;
grant execute on function public.trocar_loja(uuid) to authenticated;
