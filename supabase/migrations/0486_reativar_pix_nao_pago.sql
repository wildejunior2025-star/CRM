-- O cliente não pagou o PIX e o pedido foi cancelado. A loja fala com ele e
-- reativa o mesmo pedido, cobrando na entrega, sem ele pedir de novo.
--
-- A passagem por 'aguardando_pagamento' é de propósito: os gatilhos de crédito
-- (cashback) e de aviso tratam dela como "pedido liberado agora".
create or replace function public.reativar_pix_nao_pago(p_pedido uuid, p_forma text)
returns integer
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  p public.pedidos_delivery;
  v_numero integer;
begin
  select * into p from pedidos_delivery where id = p_pedido for update;
  if not found then raise exception 'Pedido não encontrado.'; end if;

  if not coalesce(current_perfil() = 'super_admin'
       or (current_perfil() in ('admin', 'vendedor') and p.empresa_id = current_empresa_id()), false) then
    raise exception 'Sem permissão para reativar este pedido.';
  end if;
  if p_forma is null or p_forma not in ('dinheiro', 'credito', 'debito', 'pix_entrega') then
    raise exception 'Forma de pagamento inválida.';
  end if;
  if p.status <> 'cancelado' then raise exception 'Este pedido não está cancelado.'; end if;
  if coalesce(p.pix_status, '') in ('pago', 'reembolsado')
     or coalesce(p.mp_payment_status, '') in ('approved', 'refunded')
     or coalesce(p.motivo_cancelamento, '') !~* '^(PIX expirado|Cliente desistiu do PIX)' then
    raise exception 'Só dá para reativar pedido com PIX que não foi pago.';
  end if;
  -- Código ainda vivo no Mercado Pago: o cron cancela em até 1 minuto.
  if p.mp_payment_status = 'pending' and p.created_at > now() - interval '31 minutes' then
    raise exception 'O PIX antigo ainda está sendo cancelado. Tente de novo em 1 minuto.';
  end if;
  if coalesce(p.pontos_usados, 0) > 0 then
    raise exception 'Este pedido usava pontos. Peça para o cliente fazer o pedido de novo.';
  end if;

  update pedidos_delivery
     set status = 'aguardando_pagamento', forma_pagamento = p_forma, pagamentos = null,
         pix_status = 'nao_aplicavel', pix_expira_em = null, motivo_cancelamento = null
   where id = p_pedido;
  update pedidos_delivery set status = 'confirmado' where id = p_pedido
  returning numero_pedido into v_numero;
  return v_numero;
end;
$$;

revoke all on function public.reativar_pix_nao_pago(uuid, text) from public, anon;
grant execute on function public.reativar_pix_nao_pago(uuid, text) to authenticated;
