-- 0478_pix_itau_contas.sql
-- Pix pelo ITAÚ (programa Conectados, API Pix padrão Banco Central) — passo 1: o banco.
--
-- Como a loja entra:
--   1. O dono autoriza a FWC no app Itaú Empresas, escolhendo uma chave Pix.
--   2. O Itaú chama o nosso "webhook de consentimento" (pela ponte Itaú no Fly.io,
--      que confere o certificado do Itaú) com: razão social, CNPJ, chave,
--      client_id, client_secret, acao (EMITIDO | ALTERADO | REVOGADO) e mensagem.
--   3. A edge function chama itau_registrar_consentimento(): o client_secret vai
--      direto pro COFRE (Vault); a tabela guarda só a etiqueta do cofre.
--   4. A loja é achada pelo CNPJ (só números). Sem loja com esse CNPJ, a conta
--      fica guardada sem loja; dá pra ligar depois com itau_vincular_loja().
--
-- Os segredos no cofre ficam SEM nome (nome no Vault é único e daria choque).
-- Segurança: itau_contas e o log têm RLS ligada e SEM policy (só a service_role).
-- As funções são SECURITY DEFINER e só a service_role executa. O segredo nunca
-- vai pro log nem pra tela.

-- ── Conta Itaú da loja (uma por chave Pix autorizada) ──────────────────────
CREATE TABLE IF NOT EXISTS public.itau_contas (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ambiente       text NOT NULL CHECK (ambiente IN ('homologacao','producao')),
  empresa_id     uuid REFERENCES empresas(id) ON DELETE SET NULL,
  cnpj           text NOT NULL,                 -- só números
  razao_social   text,
  chave_pix      text NOT NULL,
  client_id      text NOT NULL,
  secret_id      uuid,                          -- id em vault.secrets (o client_secret)
  situacao       text NOT NULL DEFAULT 'ativo' CHECK (situacao IN ('ativo','revogado')),
  ultima_acao    text,
  ultima_mensagem text,
  webhook_pix_em timestamptz,                   -- quando cadastramos o aviso de Pix pago (PUT /webhook/{chave})
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (ambiente, cnpj, chave_pix)
);
ALTER TABLE public.itau_contas ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS idx_itau_contas_empresa ON public.itau_contas (empresa_id) WHERE empresa_id IS NOT NULL;

-- ── Diário dos avisos de consentimento (sem segredo nenhum) ────────────────
CREATE TABLE IF NOT EXISTS public.itau_consentimentos_log (
  id           bigserial PRIMARY KEY,
  recebido_em  timestamptz NOT NULL DEFAULT now(),
  ambiente     text,
  acao         text,
  cnpj         text,
  razao_social text,
  chave_pix    text,
  mensagem     text,
  conta_id     uuid,
  empresa_id   uuid,
  resultado    text
);
ALTER TABLE public.itau_consentimentos_log ENABLE ROW LEVEL SECURITY;

-- ── O que a tela pode saber / escolher ─────────────────────────────────────
ALTER TABLE public.empresas
  ADD COLUMN IF NOT EXISTS itau_conectado boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS pix_provedor  text    NOT NULL DEFAULT 'mercadopago';

DO $$ BEGIN
  ALTER TABLE public.empresas ADD CONSTRAINT empresas_pix_provedor_chk
    CHECK (pix_provedor IN ('mercadopago','itau'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Só cobra pelo Itaú quem está conectado ao Itaú.
DO $$ BEGIN
  ALTER TABLE public.empresas ADD CONSTRAINT empresas_pix_itau_conectado_chk
    CHECK (pix_provedor <> 'itau' OR itau_conectado);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

COMMENT ON COLUMN public.empresas.pix_provedor IS
  'Por onde a loja cobra o Pix online: mercadopago (padrão) ou itau (exige itau_conectado).';
COMMENT ON COLUMN public.comanda_pix_cobrancas.provedor IS
  'null/mercadopago | stone | itau. No Itaú, pedido_externo_id guarda o txid da cobrança.';

-- ── Recalcula o "conectado" da loja ────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.itau_atualizar_loja(p_empresa_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $fn$
DECLARE v_tem boolean;
BEGIN
  IF p_empresa_id IS NULL THEN RETURN; END IF;
  SELECT EXISTS (SELECT 1 FROM itau_contas
                  WHERE empresa_id = p_empresa_id AND situacao = 'ativo')
    INTO v_tem;
  UPDATE empresas
     SET itau_conectado = v_tem,
         pix_provedor   = CASE WHEN v_tem THEN pix_provedor ELSE 'mercadopago' END
   WHERE id = p_empresa_id
     AND (itau_conectado IS DISTINCT FROM v_tem OR (NOT v_tem AND pix_provedor = 'itau'));
END $fn$;

-- ── Aviso de consentimento chegou ──────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.itau_registrar_consentimento(
  p_ambiente text, p_cnpj text, p_razao_social text, p_chave text,
  p_client_id text, p_client_secret text, p_acao text, p_mensagem text)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $fn$
DECLARE
  v_cnpj    text := regexp_replace(coalesce(p_cnpj,''), '\D', '', 'g');
  v_acao    text := upper(trim(coalesce(p_acao,'')));
  v_conta   itau_contas%ROWTYPE;
  v_empresa uuid;
  v_qtd     int;
  v_secret  uuid;
  v_res     text;
BEGIN
  IF p_ambiente NOT IN ('homologacao','producao') THEN
    RETURN json_build_object('ok', false, 'motivo', 'ambiente_invalido');
  END IF;
  IF length(v_cnpj) <> 14 OR coalesce(trim(p_chave),'') = '' OR coalesce(trim(p_client_id),'') = ''
     OR v_acao NOT IN ('EMITIDO','ALTERADO','REVOGADO') THEN
    INSERT INTO itau_consentimentos_log (ambiente, acao, cnpj, razao_social, chave_pix, mensagem, resultado)
    VALUES (p_ambiente, v_acao, v_cnpj, p_razao_social, p_chave, left(p_mensagem, 255), 'recusado_campos');
    RETURN json_build_object('ok', false, 'motivo', 'campos_invalidos');
  END IF;
  IF v_acao <> 'REVOGADO' AND coalesce(p_client_secret,'') = '' THEN
    INSERT INTO itau_consentimentos_log (ambiente, acao, cnpj, razao_social, chave_pix, mensagem, resultado)
    VALUES (p_ambiente, v_acao, v_cnpj, p_razao_social, p_chave, left(p_mensagem, 255), 'recusado_sem_secret');
    RETURN json_build_object('ok', false, 'motivo', 'sem_client_secret');
  END IF;

  -- Dois avisos da mesma chave ao mesmo tempo: um de cada vez.
  PERFORM pg_advisory_xact_lock(hashtext('itau:' || p_ambiente || ':' || v_cnpj || ':' || p_chave));

  SELECT * INTO v_conta FROM itau_contas
   WHERE ambiente = p_ambiente AND cnpj = v_cnpj AND chave_pix = p_chave FOR UPDATE;

  -- Loja pelo CNPJ: só liga se houver exatamente UMA loja com ele.
  SELECT count(*), min(id::text)::uuid INTO v_qtd, v_empresa
    FROM empresas WHERE regexp_replace(coalesce(cnpj,''), '\D', '', 'g') = v_cnpj;
  IF v_qtd <> 1 THEN v_empresa := NULL; END IF;

  IF v_acao = 'REVOGADO' THEN
    IF v_conta.id IS NULL THEN
      v_res := 'revogado_sem_conta';
    ELSE
      IF v_conta.secret_id IS NOT NULL THEN
        DELETE FROM vault.secrets WHERE id = v_conta.secret_id;
      END IF;
      UPDATE itau_contas SET situacao = 'revogado', secret_id = NULL, ultima_acao = v_acao,
             ultima_mensagem = left(p_mensagem, 255), updated_at = now()
       WHERE id = v_conta.id;
      PERFORM itau_atualizar_loja(v_conta.empresa_id);
      v_res := 'revogado';
    END IF;
  ELSE
    IF v_conta.id IS NULL THEN
      v_secret := vault.create_secret(p_client_secret, NULL,
                                      'client_secret Itaú Pix da loja ' || v_cnpj);
      INSERT INTO itau_contas (ambiente, empresa_id, cnpj, razao_social, chave_pix, client_id, secret_id,
                               situacao, ultima_acao, ultima_mensagem)
      VALUES (p_ambiente, v_empresa, v_cnpj, p_razao_social, p_chave, p_client_id, v_secret,
              'ativo', v_acao, left(p_mensagem, 255))
      RETURNING * INTO v_conta;
      v_res := 'conta_nova';
    ELSE
      IF v_conta.secret_id IS NOT NULL THEN
        PERFORM vault.update_secret(v_conta.secret_id, p_client_secret);
        v_secret := v_conta.secret_id;
      ELSE
        v_secret := vault.create_secret(p_client_secret, NULL,
                                        'client_secret Itaú Pix da loja ' || v_cnpj);
      END IF;
      UPDATE itau_contas
         SET client_id = p_client_id, secret_id = v_secret, razao_social = coalesce(p_razao_social, razao_social),
             empresa_id = coalesce(empresa_id, v_empresa), situacao = 'ativo', ultima_acao = v_acao,
             ultima_mensagem = left(p_mensagem, 255), updated_at = now(),
             webhook_pix_em = CASE WHEN client_id = p_client_id THEN webhook_pix_em END
       WHERE id = v_conta.id
      RETURNING * INTO v_conta;
      v_res := 'conta_atualizada';
    END IF;
    PERFORM itau_atualizar_loja(v_conta.empresa_id);
  END IF;

  INSERT INTO itau_consentimentos_log (ambiente, acao, cnpj, razao_social, chave_pix, mensagem, conta_id, empresa_id, resultado)
  VALUES (p_ambiente, v_acao, v_cnpj, p_razao_social, p_chave, left(p_mensagem, 255), v_conta.id, v_conta.empresa_id,
          v_res || CASE WHEN v_conta.id IS NOT NULL AND v_conta.empresa_id IS NULL THEN '_sem_loja' ELSE '' END);

  RETURN json_build_object('ok', true, 'resultado', v_res, 'conta_id', v_conta.id, 'empresa_id', v_conta.empresa_id);
END $fn$;

-- ── Ligar à mão uma conta a uma loja (ex.: cliente fictício da homologação → loja de teste)
CREATE OR REPLACE FUNCTION public.itau_vincular_loja(p_conta_id uuid, p_empresa_id uuid)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $fn$
DECLARE v_antes uuid;
BEGIN
  SELECT empresa_id INTO v_antes FROM itau_contas WHERE id = p_conta_id FOR UPDATE;
  IF NOT FOUND THEN RETURN json_build_object('ok', false, 'motivo', 'conta_nao_existe'); END IF;
  UPDATE itau_contas SET empresa_id = p_empresa_id, updated_at = now() WHERE id = p_conta_id;
  PERFORM itau_atualizar_loja(v_antes);
  PERFORM itau_atualizar_loja(p_empresa_id);
  RETURN json_build_object('ok', true);
END $fn$;

-- ── Credencial pra chamar o Itaú (só as edge functions, pela service_role) ─
-- Devolve também o ambiente: a loja de teste ligada ao cliente fictício da
-- homologação cobra no endereço de testes; loja real, no de produção.
CREATE OR REPLACE FUNCTION public.itau_credencial(p_empresa_id uuid)
RETURNS TABLE (conta_id uuid, ambiente text, client_id text, client_secret text, chave_pix text)
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public'
AS $fn$
  SELECT c.id, c.ambiente, c.client_id, s.decrypted_secret, c.chave_pix
    FROM itau_contas c
    JOIN vault.decrypted_secrets s ON s.id = c.secret_id
   WHERE c.empresa_id = p_empresa_id AND c.situacao = 'ativo'
   ORDER BY (c.ambiente = 'producao') DESC, c.updated_at DESC
   LIMIT 1
$fn$;

-- Só a service_role mexe nessas funções.
REVOKE ALL ON FUNCTION public.itau_atualizar_loja(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.itau_registrar_consentimento(text,text,text,text,text,text,text,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.itau_vincular_loja(uuid,uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.itau_credencial(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.itau_atualizar_loja(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.itau_registrar_consentimento(text,text,text,text,text,text,text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.itau_vincular_loja(uuid,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.itau_credencial(uuid) TO service_role;
