-- PIX do cardápio vencido: cancela também o código no Mercado Pago.
-- O cron antigo (cancelar-pix-expirados, só no banco) continua de reserva.
select cron.schedule('pix-expirar', '* * * * *', $$
  select net.http_post(
    url     := 'https://ycytrsqdvrviihkqfvno.supabase.co/functions/v1/pix-expirar',
    headers := '{"Content-Type":"application/json"}'::jsonb,
    body    := '{}'::jsonb,
    timeout_milliseconds := 55000
  );
$$);
