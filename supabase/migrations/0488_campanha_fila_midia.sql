-- Midia opcional na fila de campanha (arte de data comemorativa vai como imagem, mensagem vira legenda).
alter table public.campanha_fila add column if not exists midia_url text;
