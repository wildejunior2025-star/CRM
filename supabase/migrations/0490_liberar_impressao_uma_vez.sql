-- Zebu 27/12/2026: o app Impressora FWC "devolve a vez" quando o Windows recusa o envio e tenta de novo
-- na rodada de 12s; com o iFood mexendo no pedido a cada poucos segundos isso virava papel repetido
-- (a comanda #30 saiu 4 vezes). Agora cada pedido/papel so pode devolver a vez UMA vez: na segunda
-- devolucao a reserva fica, o app recebe "outro aparelho ja imprimiu" e para.
-- Para voltar ao comportamento antigo: recriar liberar_impressao so com o DELETE (ver 0376).
create table if not exists public.impressao_liberacoes (
  pedido_id uuid not null,
  papel text not null default 'tudo',
  n int not null default 0,
  atualizado_em timestamptz not null default now(),
  primary key (pedido_id, papel)
);
alter table public.impressao_liberacoes enable row level security;

create or replace function public.liberar_impressao(p_pedido uuid, p_quem text, p_papel text default 'tudo')
returns boolean
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_apagou int;
  v_antes int;
begin
  insert into impressao_liberacoes (pedido_id, papel, n)
  values (p_pedido, p_papel, 1)
  on conflict (pedido_id, papel) do update
    set n = impressao_liberacoes.n + 1, atualizado_em = now()
  returning n - 1 into v_antes;

  -- Ja devolveu a vez uma vez: nao devolve de novo (evita o papel repetido).
  if v_antes >= 1 then
    return false;
  end if;

  delete from impressao_dono
   where pedido_id = p_pedido
     and papel     = p_papel
     and quem      = p_quem;
  get diagnostics v_apagou = row_count;

  if random() < 0.02 then
    delete from impressao_liberacoes where atualizado_em < now() - interval '2 days';
  end if;
  return v_apagou > 0;
end;
$function$;
