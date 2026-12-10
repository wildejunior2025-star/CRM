-- 0477_maquininha_stone.sql
-- Cobrar a mesa na maquininha STONE (Connect Stone 2.0), no mesmo molde da
-- Point do Mercado Pago (mig 0447).
--
-- Como funciona:
--   1. O garcom aperta "Cobrar na maquininha" e escolhe uma maquininha Stone.
--   2. A edge function comanda-maquininha cria um PEDIDO na API do Pagar.me
--      (closed:false + poi_payment_settings + header ServiceRefererName).
--   3. O pedido aparece na maquininha. O cliente paga.
--   4. O Pagar.me avisa a edge function stone-webhook (charge.paid). Ela
--      confere a cobranca na API (o aviso nao tem assinatura) e da baixa.
--   5. Pago tudo, o sistema FECHA o pedido no Pagar.me (PATCH .../closed),
--      senao a maquininha para de mostrar pedidos novos (limite de 30 abertos).
--
-- Diferencas para o MP que pedem codigo proprio:
--   * No fluxo "Listado" (o que a Stone indica pra mesa) o operador da
--     maquininha pode pagar um valor DIFERENTE e em VARIOS cartoes. Cada cartao
--     chega como uma charge separada. Por isso cada charge vira uma linha de
--     pagamento: a cobranca pendente assume a primeira charge e, se faltou,
--     nasce outra cobranca pendente com o resto, no mesmo pedido da Stone.
--   * Estorno so pela maquininha (ou portal Stone). Chega charge.refunded.
--   * A chave (sk_) e por loja (Account do Pagar.me). Fica em stone_contas,
--     que so a service_role le. A loja da FWC pode apontar pra um secret do
--     Supabase (secret_env) em vez de gravar a chave na tabela.

-- ── Conta Stone da loja ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.stone_contas (
  empresa_id   uuid PRIMARY KEY REFERENCES empresas(id) ON DELETE CASCADE,
  stonecode    text,
  secret_key   text,            -- sk_... da Account da loja (nunca volta pra tela)
  secret_env   text,            -- OU o nome de um secret do Supabase com a sk_
  fluxo        text NOT NULL DEFAULT 'listado' CHECK (fluxo IN ('listado','direto')),
  account_nome text,            -- o nome que o Pagar.me devolveu ao validar a chave
  connected_at timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (secret_key IS NOT NULL OR secret_env IS NOT NULL)
);
-- Chave de dinheiro: RLS ligada e SEM policy. So a service_role le.
ALTER TABLE public.stone_contas ENABLE ROW LEVEL SECURITY;

-- O que a tela pode saber.
ALTER TABLE public.empresas ADD COLUMN IF NOT EXISTS stone_conectado boolean NOT NULL DEFAULT false;

-- ── A cobranca guarda de que banco ela e ──────────────────────────────────
ALTER TABLE public.comanda_pix_cobrancas
  ADD COLUMN IF NOT EXISTS provedor          text,          -- null/mercadopago | stone
  ADD COLUMN IF NOT EXISTS pedido_externo_id text,          -- or_... (pedido no Pagar.me). Nao e unico: o resto de um pagamento parcial fica no mesmo pedido
  ADD COLUMN IF NOT EXISTS conferido_em      timestamptz,   -- ultima vez que perguntei ao banco (a Stone limita consultas)
  ADD COLUMN IF NOT EXISTS estornado_em      timestamptz;   -- estorno feito na maquininha

-- Stone no modo "Listado": a maquininha mostra a LISTA de pedidos abertos, entao
-- varias mesas podem esperar na mesma maquininha. A trava "uma por vez" (mig
-- 0447) continua valendo pro Mercado Pago; pra Stone "Direto" a edge function confere.
DROP INDEX IF EXISTS public.idx_maquininha_uma_por_vez;
CREATE UNIQUE INDEX idx_maquininha_uma_por_vez
  ON public.comanda_pix_cobrancas (maquininha_id)
  WHERE status = 'pendente' AND maquininha_id IS NOT NULL AND provedor IS DISTINCT FROM 'stone';

CREATE INDEX IF NOT EXISTS idx_comanda_cob_pedido_externo
  ON public.comanda_pix_cobrancas (pedido_externo_id) WHERE pedido_externo_id IS NOT NULL;

COMMENT ON COLUMN public.comanda_pix_cobrancas.mp_payment_id IS
  'PIX/Point: id do pagamento no Mercado Pago. Stone: id da charge (ch_...). Unico: o mesmo pagamento nunca entra duas vezes.';

-- ── Caiu um cartao na Stone ───────────────────────────────────────────────
-- Chamada pelo stone-webhook (e pelo "conferir" da tela), SEMPRE depois de a
-- edge function confirmar a charge na API do Pagar.me. Idempotente pela charge.
-- Devolve fechar_pedido = true quando o pedido da Stone ja pode ser fechado.
CREATE OR REPLACE FUNCTION public.stone_charge_paga(p_order_id text, p_charge_id text, p_valor numeric, p_forma text)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $fn$
DECLARE
  v_cob   comanda_pix_cobrancas%ROWTYPE;
  v_base  comanda_pix_cobrancas%ROWTYPE;
  v_forma text;
  v_resto numeric;
  v_novo  uuid;
  v_res   json;
BEGIN
  IF p_valor IS NULL OR p_valor <= 0 THEN
    RETURN json_build_object('ok', false, 'motivo', 'valor_invalido');
  END IF;
  v_forma := CASE WHEN p_forma IN ('pix','debito','credito','cartao') THEN p_forma ELSE 'cartao' END;

  -- Webhook e "conferir" da tela podem trazer a MESMA charge ao mesmo tempo:
  -- um de cada vez por pedido, senao os dois passam pelo teste de repetido.
  PERFORM pg_advisory_xact_lock(hashtext('stone:' || p_order_id));

  -- Aviso repetido (o Pagar.me reenvia; o "conferir" pode chegar junto).
  IF EXISTS (SELECT 1 FROM comanda_pix_cobrancas WHERE mp_payment_id = p_charge_id) THEN
    RETURN json_build_object('ok', true, 'repetido', true,
      'fechar_pedido', NOT EXISTS (SELECT 1 FROM comanda_pix_cobrancas
                                    WHERE pedido_externo_id = p_order_id AND status = 'pendente'));
  END IF;

  SELECT * INTO v_cob FROM comanda_pix_cobrancas
   WHERE pedido_externo_id = p_order_id AND status = 'pendente'
   ORDER BY created_at LIMIT 1 FOR UPDATE;

  IF v_cob.id IS NULL THEN
    -- Pagaram um pedido que o sistema ja tinha cancelado/expirado (corrida), ou
    -- passaram um cartao a mais. O dinheiro existe: registra assim mesmo.
    SELECT * INTO v_base FROM comanda_pix_cobrancas
     WHERE pedido_externo_id = p_order_id ORDER BY created_at LIMIT 1;
    IF v_base.id IS NULL THEN
      RETURN json_build_object('ok', false, 'motivo', 'pedido_desconhecido');
    END IF;
    v_novo := gen_random_uuid();
    INSERT INTO comanda_pix_cobrancas
      (id, empresa_id, comanda_id, valor, aplicar_taxa, cliente_id, canal, provedor,
       pedido_externo_id, mp_payment_id, forma, status, criada_por, parte, status_detalhe)
    VALUES
      (v_novo, v_base.empresa_id, v_base.comanda_id, ROUND(p_valor, 2), v_base.aplicar_taxa, v_base.cliente_id,
       'maquininha', 'stone', p_order_id, p_charge_id, v_forma, 'pendente', v_base.criada_por, v_base.parte,
       'pago_fora_da_cobranca');
    v_res := comanda_cobranca_paga(v_novo);
    RETURN json_build_object('ok', true, 'fora_da_cobranca', true, 'fechar_pedido', true, 'resultado', v_res);
  END IF;

  v_resto := ROUND(v_cob.valor - p_valor, 2);

  UPDATE comanda_pix_cobrancas
     SET valor = ROUND(p_valor, 2), forma = v_forma, mp_payment_id = p_charge_id
   WHERE id = v_cob.id;

  v_res := comanda_cobranca_paga(v_cob.id);

  -- Pagou menos do que foi mandado e a mesa continua aberta esperando o resto:
  -- o pedido segue na maquininha, entao nasce a cobranca do que falta.
  IF v_resto > 0.009 AND COALESCE((v_res->>'parcial')::boolean, false) THEN
    INSERT INTO comanda_pix_cobrancas
      (empresa_id, comanda_id, valor, aplicar_taxa, cliente_id, canal, provedor,
       pedido_externo_id, maquininha_id, status, criada_por, parte, expira_em)
    VALUES
      (v_cob.empresa_id, v_cob.comanda_id, v_resto, v_cob.aplicar_taxa, v_cob.cliente_id, 'maquininha', 'stone',
       p_order_id, v_cob.maquininha_id, 'pendente', v_cob.criada_por, v_cob.parte, v_cob.expira_em);
    RETURN json_build_object('ok', true, 'falta', v_resto, 'fechar_pedido', false, 'resultado', v_res);
  END IF;

  RETURN json_build_object('ok', true, 'fechar_pedido', true, 'resultado', v_res);
END;
$fn$;

REVOKE EXECUTE ON FUNCTION public.stone_charge_paga(text, text, numeric, text) FROM public;
REVOKE EXECUTE ON FUNCTION public.stone_charge_paga(text, text, numeric, text) FROM anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.stone_charge_paga(text, text, numeric, text) TO service_role;

-- ── Estornaram na maquininha ──────────────────────────────────────────────
-- Se a mesa ainda esta aberta, o pagamento deixa de contar (a mesa volta a
-- dever esse valor). Se a mesa ja fechou, a venda fica como esta e o estorno
-- fica marcado na cobranca pra loja ver: desfazer venda fechada e decisao da loja.
CREATE OR REPLACE FUNCTION public.stone_charge_estornada(p_charge_id text)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $fn$
DECLARE
  v_cob comanda_pix_cobrancas%ROWTYPE;
  v_aberta boolean;
BEGIN
  SELECT * INTO v_cob FROM comanda_pix_cobrancas WHERE mp_payment_id = p_charge_id FOR UPDATE;
  IF v_cob.id IS NULL THEN
    RETURN json_build_object('ok', false, 'motivo', 'charge_desconhecida');
  END IF;
  IF v_cob.estornado_em IS NOT NULL THEN
    RETURN json_build_object('ok', true, 'repetido', true);
  END IF;

  SELECT status IN ('aberta','aguardando_conferencia') INTO v_aberta FROM comandas WHERE id = v_cob.comanda_id;

  UPDATE comanda_pix_cobrancas
     SET estornado_em = now(),
         status_detalhe = 'estornado_na_maquininha',
         status = CASE WHEN COALESCE(v_aberta, false) AND venda_id IS NULL THEN 'estornado' ELSE status END
   WHERE id = v_cob.id;

  RETURN json_build_object('ok', true, 'comanda_aberta', COALESCE(v_aberta, false),
                           'venda_id', v_cob.venda_id, 'comanda_id', v_cob.comanda_id, 'valor', v_cob.valor);
END;
$fn$;

REVOKE EXECUTE ON FUNCTION public.stone_charge_estornada(text) FROM public;
REVOKE EXECUTE ON FUNCTION public.stone_charge_estornada(text) FROM anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.stone_charge_estornada(text) TO service_role;

NOTIFY pgrst, 'reload schema';
