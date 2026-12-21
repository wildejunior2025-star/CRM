-- Pedido com PIX só ganha número depois de pago. Antes o número nascia no
-- insert, e quem não pagava gastava um número (a loja via buraco na sequência).
create or replace function public.trg_set_numero_pedido()
returns trigger
language plpgsql
security definer
as $$
begin
  if tg_op = 'INSERT' then
    if new.status = 'aguardando_pagamento' then
      new.numero_pedido := null;
    else
      new.numero_pedido := next_numero_pedido(new.empresa_id);
    end if;
  elsif new.numero_pedido is null
        and new.status not in ('aguardando_pagamento', 'cancelado') then
    new.numero_pedido := next_numero_pedido(new.empresa_id);
  end if;
  return new;
end;
$$;

drop trigger if exists trg_pedidos_delivery_numero_pago on public.pedidos_delivery;
create trigger trg_pedidos_delivery_numero_pago
  before update of status on public.pedidos_delivery
  for each row execute function public.trg_set_numero_pedido();
