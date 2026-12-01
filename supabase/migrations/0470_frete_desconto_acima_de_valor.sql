-- Desconto no frete acima de um valor (01/12/2026)
--
-- A loja preenche: pedido a partir de R$ X, desconto (grátis ou R$ Y) e, se
-- quiser, até quantos km. Vazio = desligado (todas as lojas nascem assim).
--
-- Mesma regra do cardápio em src/lib/freteDesconto.js. Mexeu aqui, mexa lá.
--
-- O motoboy NÃO paga a promoção: o pedido guarda quanto a loja abateu
-- (frete_desconto) e a corrida dele sai pela taxa cheia.

alter table public.empresas
  add column if not exists frete_desconto_min   numeric,  -- pedido a partir de (produtos)
  add column if not exists frete_desconto_valor numeric,  -- vazio = frete grátis
  add column if not exists frete_desconto_km    numeric;  -- vazio = qualquer distância

alter table public.pedidos_delivery
  add column if not exists frete_desconto numeric not null default 0;

alter table public.pedidos_delivery drop constraint if exists pedidos_delivery_valor_entregador_origem_check;
alter table public.pedidos_delivery add constraint pedidos_delivery_valor_entregador_origem_check
  check (valor_entregador_origem is null
         or valor_entregador_origem in ('calculado', 'taxa', 'motoboy', 'dono', 'promo'));

-- A promoção vale para este pedido? A distância é em linha reta (nunca maior que
-- a do caminho), então o banco nunca recusa o que a tela aceitou.
create or replace function public.frete_promo_vale(
  p_empresa uuid, p_subtotal numeric, p_lat double precision, p_lng double precision
)
returns boolean
language sql
stable
set search_path = public
as $$
  select coalesce((
    select e.frete_desconto_min > 0
       and coalesce(p_subtotal, 0) >= e.frete_desconto_min - 0.009
       and (
         coalesce(e.frete_desconto_km, 0) <= 0
         or (p_lat is not null and p_lng is not null
             and e.latitude is not null and e.longitude is not null
             and round(2 * 6371 * acos(least(1, greatest(-1,
                   cos(radians(e.latitude::double precision)) * cos(radians(p_lat))
                     * cos(radians(p_lng) - radians(e.longitude::double precision))
                   + sin(radians(e.latitude::double precision)) * sin(radians(p_lat)))))) / 2
                 <= e.frete_desconto_km::double precision)
       )
      from public.empresas e
     where e.id = p_empresa
  ), false);
$$;

-- Menor taxa que o pedido pode trazer, dada a taxa cheia esperada.
create or replace function public.taxa_entrega_com_desconto(
  p_empresa uuid, p_taxa numeric, p_subtotal numeric, p_lat double precision, p_lng double precision
)
returns numeric
language sql
stable
set search_path = public
as $$
  select case
    when p_taxa is null then null
    when not public.frete_promo_vale(p_empresa, p_subtotal, p_lat, p_lng) then p_taxa
    else (select case when coalesce(frete_desconto_valor, 0) <= 0 then 0
                      else greatest(0, p_taxa - frete_desconto_valor) end
            from public.empresas where id = p_empresa)
  end;
$$;

grant execute on function public.frete_promo_vale(uuid, numeric, double precision, double precision) to anon, authenticated, service_role;
grant execute on function public.taxa_entrega_com_desconto(uuid, numeric, numeric, double precision, double precision) to anon, authenticated, service_role;

-- A trava da taxa (mig 0277/0411) passa a conhecer a promoção.
create or replace function public.validar_taxa_entrega_pedido()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_esperada numeric;
  v_minima   numeric;
  v_teto     numeric;
begin
  if NEW.tipo_entrega is distinct from 'entrega' then
    NEW.frete_desconto := 0;
    return NEW;
  end if;
  if coalesce(NEW.origem, 'cardapio') not in ('cardapio', 'app') then
    return NEW;
  end if;

  -- O desconto informado vem do aparelho do cliente e vira dinheiro do motoboy:
  -- só vale com a promoção ligada, e nunca passa do que a loja daria.
  if public.frete_promo_vale(NEW.empresa_id, NEW.subtotal, NEW.endereco_lat, NEW.endereco_lng) then
    select case when coalesce(e.frete_desconto_valor, 0) > 0 then e.frete_desconto_valor
                else greatest(
                  coalesce(e.taxa_entrega, 0),
                  coalesce((select max(nullif(f->>'taxa', '')::numeric)
                              from jsonb_array_elements(coalesce(e.taxas_entrega_km, '[]'::jsonb)) f), 0),
                  coalesce((select max(nullif(b->>'taxa', '')::numeric)
                              from jsonb_array_elements(coalesce(e.taxas_entrega_bairro, '[]'::jsonb)) b), 0))
           end
      into v_teto
      from public.empresas e where e.id = NEW.empresa_id;
    NEW.frete_desconto := least(greatest(coalesce(NEW.frete_desconto, 0), 0), coalesce(v_teto, 0));
  else
    NEW.frete_desconto := 0;
  end if;

  v_esperada := public.taxa_entrega_esperada(
    NEW.empresa_id, NEW.endereco_bairro, NEW.endereco_lat, NEW.endereco_lng, NEW.endereco_cidade);
  v_minima := public.taxa_entrega_com_desconto(
    NEW.empresa_id, v_esperada, NEW.subtotal, NEW.endereco_lat, NEW.endereco_lng);

  if v_minima is null or v_minima <= 0 then
    return NEW;
  end if;

  if coalesce(NEW.taxa_entrega, 0) < v_minima - 0.009 then
    raise exception
      'A taxa de entrega deste pedido não confere (veio R$ %, o certo é R$ %). Atualize a página e faça o pedido de novo.',
      to_char(coalesce(NEW.taxa_entrega, 0), 'FM999990.00'),
      to_char(v_minima, 'FM999990.00');
  end if;

  return NEW;
end;
$$;

-- Corrida de pedido com desconto no frete: o motoboy ganha pela taxa CHEIA
-- (menos o que a loja já fica dele). Roda antes do trg_valor_entregador_auto
-- (ordem alfabética), que só preenche quando o valor está vazio.
create or replace function public.trg_frete_desconto_motoboy()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_perf  record;
  v_cheia numeric;
  v_desc  numeric;
begin
  if coalesce(NEW.frete_desconto, 0) <= 0 or coalesce(NEW.entregador_pago, false) then
    return NEW;
  end if;

  if NEW.entregador_id is null then
    if NEW.valor_entregador_origem = 'promo' then
      NEW.valor_entregador := null;
      NEW.valor_entregador_origem := null;
    end if;
    return NEW;
  end if;

  -- Valor digitado por gente (motoboy/dono) não se mexe.
  if NEW.valor_entregador is not null and coalesce(NEW.valor_entregador_origem, '') <> 'promo' then
    return NEW;
  end if;

  select entregador_desconto_ativo, entregador_desconto_valor, entregador_desconto_tipo,
         entregador_desconto_loja_ativo, entregador_desconto_loja_valor, entregador_desconto_loja_tipo
    into v_perf from public.profiles where id = NEW.entregador_id;

  v_cheia := coalesce(NEW.taxa_entrega, 0) + NEW.frete_desconto;
  v_desc := coalesce(public.desconto_entrega(NEW.origem, v_cheia,
              v_perf.entregador_desconto_ativo, v_perf.entregador_desconto_valor, v_perf.entregador_desconto_tipo,
              v_perf.entregador_desconto_loja_ativo, v_perf.entregador_desconto_loja_valor, v_perf.entregador_desconto_loja_tipo), 0);

  NEW.valor_entregador := greatest(0, round(v_cheia - v_desc, 2));
  NEW.valor_entregador_origem := 'promo';
  return NEW;
end;
$$;

drop trigger if exists trg_frete_desconto_motoboy on public.pedidos_delivery;
create trigger trg_frete_desconto_motoboy
  before insert or update of entregador_id, status on public.pedidos_delivery
  for each row execute function public.trg_frete_desconto_motoboy();
