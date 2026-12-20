-- "Quem é você hoje?" no app do motoboy (Potiguar, 20/12/2026).
-- Loja com cooperativa usa poucos logins e muda de motoboy todo dia. O pedido
-- sabe só o LOGIN (entregador_id); aqui ele passa a saber também a PESSOA.
--
-- 1) empresas.motoboy_pergunta_nome: liga a pergunta por loja (desligada por padrão).
-- 2) pedidos_delivery.entregador_pessoa: nome de quem fez a entrega naquele dia.
-- 3) entregadores_pessoas: lista de nomes já usados na loja (aparece pra escolher).
ALTER TABLE public.empresas
  ADD COLUMN IF NOT EXISTS motoboy_pergunta_nome boolean NOT NULL DEFAULT false;

ALTER TABLE public.pedidos_delivery
  ADD COLUMN IF NOT EXISTS entregador_pessoa text;

CREATE TABLE IF NOT EXISTS public.entregadores_pessoas (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  empresa_id uuid NOT NULL REFERENCES public.empresas(id) ON DELETE CASCADE,
  nome       text NOT NULL,
  ativo      boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS entregadores_pessoas_nome_unico
  ON public.entregadores_pessoas (empresa_id, lower(btrim(nome)));

ALTER TABLE public.entregadores_pessoas ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS loja_le_pessoas ON public.entregadores_pessoas;
CREATE POLICY loja_le_pessoas ON public.entregadores_pessoas
  FOR SELECT TO authenticated
  USING (empresa_id = (SELECT current_empresa_id()));

DROP POLICY IF EXISTS loja_cadastra_pessoa ON public.entregadores_pessoas;
CREATE POLICY loja_cadastra_pessoa ON public.entregadores_pessoas
  FOR INSERT TO authenticated
  WITH CHECK (empresa_id = (SELECT current_empresa_id()));

DROP POLICY IF EXISTS loja_ajusta_pessoa ON public.entregadores_pessoas;
CREATE POLICY loja_ajusta_pessoa ON public.entregadores_pessoas
  FOR UPDATE TO authenticated
  USING (empresa_id = (SELECT current_empresa_id()))
  WITH CHECK (empresa_id = (SELECT current_empresa_id()));
