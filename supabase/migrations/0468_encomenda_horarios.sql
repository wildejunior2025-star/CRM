-- Encomenda com HORARIO (de hora em hora).
-- A dona marca as horas que trabalha (empresas.encomenda_horas) e o cliente
-- escolhe uma. Lista vazia = continua como era, so o dia (agendado_para 08:00).
alter table public.empresas
  add column if not exists encomenda_horas smallint[] not null default '{}';
comment on column public.empresas.encomenda_horas is
  'Horas (0-23) em que a loja entrega/libera encomenda. Vazio = nao pergunta horario.';

alter table public.pedidos_delivery
  add column if not exists encomenda_com_hora boolean not null default false;
comment on column public.pedidos_delivery.encomenda_com_hora is
  'True quando o cliente escolheu o horario; false = agendado_para vale so como DIA.';

-- O horario e marcado no gatilho; encomenda_validar nao muda.
create or replace function public.fn_pedido_encomenda()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_ativa boolean;
  v_horas smallint[];
  v_enc   int;
  v_msg   text;
  v_local timestamp;
begin
  if new.origem is null or new.origem not in ('cardapio', 'app') then return new; end if;

  select encomenda_ativa, encomenda_horas into v_ativa, v_horas
    from empresas where id = new.empresa_id;
  if v_ativa is not true then return new; end if;

  select t.enc into v_enc from encomenda_contar_itens(new.empresa_id, new.itens) t;
  if coalesce(v_enc, 0) = 0 then return new; end if;

  new.encomenda := true;
  v_msg := encomenda_validar(new.empresa_id, new.itens, new.agendado_para,
                             new.total, new.forma_pagamento, new.pagamentos);
  if v_msg is not null then
    raise exception 'ENCOMENDA: %', v_msg using errcode = 'P0001';
  end if;

  new.encomenda_com_hora := false;
  if cardinality(v_horas) > 0 then
    v_local := new.agendado_para at time zone 'America/Fortaleza';
    -- Pagina aberta antes de a loja marcar os horarios manda 08:00: o pedido
    -- entra so com o dia, porque o PIX da entrada pode ja ter sido pago.
    new.encomenda_com_hora :=
      extract(hour from v_local)::smallint = any (v_horas) and extract(minute from v_local) = 0;
  end if;
  return new;
end;
$$;
