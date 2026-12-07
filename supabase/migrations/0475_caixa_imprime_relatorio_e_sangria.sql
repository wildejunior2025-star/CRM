-- Loja com a chave ligada imprime sozinha o relatorio ao fechar o caixa e o recibo da sangria (Agv Grill).
alter table public.empresas add column if not exists caixa_imprime boolean not null default false;
update public.empresas set caixa_imprime = true where id = 'febc3db3-1b04-4cdc-a22f-119db381fbeb';
