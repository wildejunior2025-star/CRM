-- Encomenda sumia do gestor 6 horas depois de feita (03/12/2026)
--
-- O cron auto-concluir-pedidos-6h marca 'entregue' todo pedido aberto há mais de
-- 6 horas, contando da criação. Encomenda (e pedido agendado) é feita dias antes:
-- o bolo da DayCakes #1065, para 04/12, virou 'entregue' na madrugada de 01/12 e
-- saiu da tela antes de ser feito.
--
-- Agora as 6 horas contam do dia/hora marcado quando o pedido tem agendado_para.

select cron.unschedule('auto-concluir-pedidos-6h');

select cron.schedule('auto-concluir-pedidos-6h', '*/15 * * * *', $cron$
    DO $inner$
    DECLARE
      r record;
    BEGIN
      SET LOCAL session_replication_role = replica;
      FOR r IN
        UPDATE pedidos_delivery
        SET status = 'entregue', updated_at = NOW()
        WHERE status IN ('confirmado','em_preparo','pronto','saiu_entrega')
          AND origem <> 'ifood'
          AND created_at < NOW() - INTERVAL '6 hours'
          AND (agendado_para IS NULL OR agendado_para < NOW() - INTERVAL '6 hours')
        RETURNING empresa_id, cliente_id, total
      LOOP
        PERFORM indicacao_quitar(r.empresa_id, r.cliente_id, r.total);
      END LOOP;
    END
    $inner$;
$cron$);

-- Devolve a encomenda que sumiu (sem disparar gatilhos: nada de WhatsApp pra cliente).
DO $$
BEGIN
  SET LOCAL session_replication_role = replica;
  UPDATE pedidos_delivery SET status = 'confirmado', updated_at = NOW()
   WHERE id = '71ca7759-1cee-4355-971f-a06b0282493c' AND status = 'entregue';
END $$;
