-- 0484_rastreio_segundo_plano.sql
-- GPS do motoboy em SEGUNDO PLANO (app FWC Gestor, plugin @capgo/background-geolocation).
--
-- Com a tela apagada a página do app pode morrer, então quem manda a posição é
-- o lado nativo do celular, direto pra Edge Function `posicao-entregador`. Ele
-- não tem a sessão do Supabase (o token dela vence em 1h e só a página renova),
-- então o app pede aqui uma CHAVE DE RASTREIO: vale por um turno, só serve pra
-- gravar a posição DAQUELE motoboy, e morre quando ele sai da entrega/fica
-- offline (rastreio_parar) ou quando pede outra.
--
-- Guardamos só o hash da chave: quem lê a tabela não consegue se passar pelo
-- motoboy. Sem policy nenhuma: só a Edge Function (service role) lê.
--
-- `modo` na posição já prepara o passo 2 (corridas estilo Uber): 'disponivel'
-- = online esperando corrida (posição econômica), 'entrega' = com pedido.
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

ALTER TABLE public.entregador_posicoes
  ADD COLUMN IF NOT EXISTS modo text CHECK (modo IN ('disponivel', 'entrega'));

CREATE TABLE IF NOT EXISTS public.entregador_rastreio (
  token_hash    text PRIMARY KEY,
  entregador_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  empresa_id    uuid NOT NULL REFERENCES public.empresas(id) ON DELETE CASCADE,
  criado_em     timestamptz NOT NULL DEFAULT now(),
  expira_em     timestamptz NOT NULL DEFAULT now() + interval '14 hours'
);
CREATE INDEX IF NOT EXISTS idx_entregador_rastreio_entregador
  ON public.entregador_rastreio (entregador_id);
ALTER TABLE public.entregador_rastreio ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.entregador_rastreio FROM anon, authenticated;

-- Nova chave pro motoboy logado. Apaga as anteriores dele (1 aparelho rastreando
-- por vez) e as vencidas de todo mundo (faxina de graça).
CREATE OR REPLACE FUNCTION public.rastreio_iniciar()
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_emp uuid := current_empresa_id();
  v_token text;
BEGIN
  IF v_uid IS NULL OR v_emp IS NULL THEN
    RAISE EXCEPTION 'sem sessão';
  END IF;
  DELETE FROM entregador_rastreio WHERE entregador_id = v_uid OR expira_em < now();
  v_token := encode(gen_random_bytes(32), 'hex');
  INSERT INTO entregador_rastreio (token_hash, entregador_id, empresa_id)
  VALUES (encode(digest(v_token, 'sha256'), 'hex'), v_uid, v_emp);
  RETURN v_token;
END;
$$;

-- Desliga: a chave do motoboy logado deixa de valer na hora.
CREATE OR REPLACE FUNCTION public.rastreio_parar()
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  DELETE FROM entregador_rastreio WHERE entregador_id = auth.uid();
$$;

REVOKE ALL ON FUNCTION public.rastreio_iniciar() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rastreio_parar()   FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rastreio_iniciar() TO authenticated;
GRANT EXECUTE ON FUNCTION public.rastreio_parar()   TO authenticated;
