-- Pré-conta pedida pelo celular sem a taxa de serviço (Saidera, 11/12/2026).
-- O garçom/ADM desmarca a taxa no fechamento e toca em "Conta": o pedido vai pra
-- estação da loja, que tirava o papel sempre COM a taxa. Esta marca diz à
-- estação pra imprimir sem ela.
ALTER TABLE public.comandas
  ADD COLUMN IF NOT EXISTS preconta_sem_taxa boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.comandas.preconta_sem_taxa IS
  'A pré-conta pedida em preconta_pedida_em deve sair SEM a taxa de serviço.';
