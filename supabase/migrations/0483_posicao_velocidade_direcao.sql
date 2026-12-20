-- 0483_posicao_velocidade_direcao.sql
-- Velocidade e direção do motoboy junto com a posição (passo 1 do app com GPS
-- em segundo plano). Servem pra loja/cliente ver a setinha de pra onde ele vai
-- e se está andando ou parado. Continua 1 linha por motoboy, sem histórico.
-- Vazio quando o GPS não informa (parado, navegador sem o dado).
ALTER TABLE public.entregador_posicoes
  ADD COLUMN IF NOT EXISTS velocidade_kmh numeric(5,1),
  ADD COLUMN IF NOT EXISTS direcao_graus  numeric(5,1);
