-- Item do iFood ligado a um produto ("📦 Baixa do estoque") não baixava (02/12/2026)
--
-- Em 14/11 a ligação (ifood_produto_vinculo) entrou em mover_estoque_pedido_delivery,
-- mas quem baixa o estoque do pedido desde a 0249 é sincronizar_estoque_pedido_delivery,
-- que lê estoque_exigido_pedido_delivery — e essa só achava o produto pelo id ou pelo
-- nome igual. Resultado na Agv: "Refrigerante Zero Açúcar Coca-Cola Lata 350ml" ligado
-- a "Coca cola zero lata" e nada saía do estoque.
--
-- Ordem agora: id do produto > ligação da loja > nome igual.
--
-- A ligação só vale para pedido criado depois da contagem da Agv (02/12 09:51): ela já acertou o
-- estoque na contagem, e encostar num pedido antigo (mudar status) não pode baixar
-- de novo o que ela já contou.

CREATE OR REPLACE FUNCTION public.estoque_exigido_pedido_delivery(p_pedido pedidos_delivery)
 RETURNS TABLE(produto_id uuid, quantidade numeric)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  WITH linhas AS (
    SELECT it
      FROM jsonb_array_elements(
             CASE
               WHEN jsonb_typeof(p_pedido.itens) = 'array'
                AND COALESCE(p_pedido.status, '') NOT IN ('cancelado', 'aguardando_pagamento')
               THEN p_pedido.itens
               ELSE '[]'::jsonb
             END
           ) AS it
  ),
  resolvido AS (
    SELECT
      COALESCE(
        CASE
          WHEN COALESCE(it->>'produto_id', '') ~
               '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
          THEN (it->>'produto_id')::uuid
        END,
        (SELECT v.produto_id FROM ifood_produto_vinculo v
          WHERE v.empresa_id = p_pedido.empresa_id
            AND p_pedido.created_at >= '2026-12-02 09:52:00-03'::timestamptz
            AND btrim(COALESCE(it->>'nome', '')) <> ''
            AND v.nome_norm = lower(unaccent(btrim(it->>'nome')))
          LIMIT 1),
        (SELECT p.id FROM produtos p
          WHERE p.empresa_id = p_pedido.empresa_id
            AND btrim(COALESCE(it->>'nome', '')) <> ''
            AND lower(unaccent(btrim(p.nome))) = lower(unaccent(btrim(it->>'nome')))
          LIMIT 1)
      ) AS pid,
      COALESCE((it->>'quantidade')::numeric, (it->>'qtd')::numeric, 1) AS qtd
    FROM linhas
  )
  SELECT r.pid, SUM(r.qtd)
    FROM resolvido r
   WHERE r.pid IS NOT NULL
     AND r.qtd > 0
     AND EXISTS (
       SELECT 1 FROM produtos p
        WHERE p.id = r.pid AND p.empresa_id = p_pedido.empresa_id
          AND COALESCE(p.controla_estoque, true) = true
     )
   GROUP BY r.pid;
$function$;
