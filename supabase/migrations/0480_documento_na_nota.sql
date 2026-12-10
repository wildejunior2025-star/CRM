-- "Quer CPF/CNPJ na nota?" no fim do pedido da loja online (CDBom, 10/12/2026:
-- o cliente escreveu o CNPJ na observação e a nota automática saiu sem).
alter table public.pedidos_delivery add column if not exists documento_nota text;

alter table public.pedidos_delivery drop constraint if exists pedidos_delivery_documento_nota_chk;
alter table public.pedidos_delivery add constraint pedidos_delivery_documento_nota_chk
  check (documento_nota is null or documento_nota ~ '^([0-9]{11}|[0-9]{14})$');

comment on column public.pedidos_delivery.documento_nota is
  'CPF (11) ou CNPJ (14), só números, que o cliente pediu na nota ao fechar o pedido.';

-- O cliente (sem login) não lê empresa_fiscal; só precisa saber se a loja emite.
create or replace function public.loja_emite_nota(p_empresa uuid)
returns boolean
language sql stable security definer set search_path to 'public'
as $$
  select exists (
    select 1 from public.empresa_fiscal
     where empresa_id = p_empresa and ativo and focus_registrada
  )
$$;
grant execute on function public.loja_emite_nota(uuid) to anon, authenticated;
