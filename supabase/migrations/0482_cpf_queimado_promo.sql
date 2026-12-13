alter table cpf_lista add column if not exists queimado_em timestamptz, add column if not exists queimado_motivo text;

-- Wilde, 13/12: Amazon cancelou por "nao atende as condicoes de elegibilidade para as promocoes"
-- (promo so pra cliente novo) = o NOME/CPF ja e conhecido. O CPF queima junto com o e-mail:
-- fica usado e nunca mais volta (nem reciclagem, nem colar em lote).
create or replace function public.marcar_cpf_queimado_promo(p_segredo text, p_email text, p_pedido text default null)
returns json language plpgsql security definer set search_path to 'public' as $$
declare c contas_amazon%rowtype; v_cpf uuid;
begin
  if p_segredo is distinct from (select s.valor from privado.segredos s where s.nome='painel_pedido') then raise exception 'negado'; end if;
  select * into c from contas_amazon where lower(email)=lower(trim(p_email)) limit 1;
  if not found then return json_build_object('status','sem conta'); end if;
  v_cpf := coalesce(c.cpf_fixo, c.cpf_id);
  if v_cpf is null then return json_build_object('status','sem cpf'); end if;
  update cpf_lista set usado=true, reservado_por=null, data_uso=coalesce(data_uso, now()),
    queimado_em=coalesce(queimado_em, now()), queimado_motivo=coalesce(queimado_motivo, 'promo ' || coalesce(p_pedido,''))
  where id=v_cpf;
  insert into contas_amazon_log (email, acao, feito_por) values (c.email, 'cpf_queimado_promo', c.usado_por);
  return json_build_object('status','cpf queimado');
end $$;
revoke all on function public.marcar_cpf_queimado_promo(text,text,text) from public;
grant execute on function public.marcar_cpf_queimado_promo(text,text,text) to anon, authenticated;
