-- 2a via do cupom de pedido pedida de um aparelho sem termica (iPhone da dona):
-- quem esta com a termica Bluetooth (Painel aberto) tira o papel.
alter table public.pedidos_delivery add column if not exists reimpressao_pedida_em timestamptz;
comment on column public.pedidos_delivery.reimpressao_pedida_em is 'Pedido de 2a via do cupom vindo de um aparelho sem termica; quem esta com a termica (Painel aberto) imprime.';
