-- Nota avulsa + Lucro Presumido (03/12/2026, Auto Mec / Yago)
--
-- Primeiro cliente que NAO vende pelo sistema: so emite NFC-e. Ele digita as pecas
-- no celular e manda a nota pro cliente no WhatsApp. E a primeira empresa fora do
-- Simples (Lucro Presumido): ICMS 20% destacado (ou CST 60 na peca com ST) e PIS/
-- COFINS item a item. Tudo desligado por padrao: as outras lojas nao mudam.

-- Liga a tela "Emitir nota" (menu e rota) so pra quem o Super Admin marcar.
alter table public.empresas
  add column if not exists nota_avulsa boolean not null default false;

comment on column public.empresas.nota_avulsa is
  'Mostra a tela Emitir nota (nota avulsa, sem pedido). Ligado so pra quem emite nota sem vender pelo sistema.';

-- Aliquotas do regime normal (Lucro Presumido/Real). So usadas quando
-- empresa_fiscal.regime_tributario = 'normal'.
alter table public.empresa_fiscal
  add column if not exists icms_aliquota numeric(5,2),
  add column if not exists pis_aliquota numeric(5,2),
  add column if not exists cofins_aliquota numeric(5,2);

comment on column public.empresa_fiscal.icms_aliquota is 'Regime normal: aliquota do ICMS destacado (CST 00) na peca sem substituicao tributaria. RN = 20.';
comment on column public.empresa_fiscal.pis_aliquota is 'Regime normal: PIS em % (Lucro Presumido = 0,65).';
comment on column public.empresa_fiscal.cofins_aliquota is 'Regime normal: COFINS em % (Lucro Presumido = 3,00).';

-- A nota avulsa nao tem pedido nem comanda: os itens e a forma de pagamento ficam
-- na propria nota (pra mostrar, reenviar e montar a 2a via).
alter table public.nfce_notas
  add column if not exists itens_avulsos jsonb,
  add column if not exists forma_pagamento text;

comment on column public.nfce_notas.itens_avulsos is 'Nota avulsa: [{descricao, ncm, quantidade, valor_unitario, st}]. Nulo nas notas de pedido/comanda.';
