-- 0479_pix_itau_tela.sql
-- Pix Itaú — o que a tela Loja → Pagamento precisa (cartão "Pix Itaú").
--   itau_status(empresa)               → situação da conexão, sem segredo nenhum
--   itau_escolher_provedor(empresa, x) → a loja escolhe cobrar o Pix pelo MP ou pelo Itaú
-- itau_contas não tem policy (só service_role), então a tela lê por aqui.
-- Quem pode: o super admin (qualquer loja) ou alguém DA loja; escolher, só o dono (admin).

CREATE OR REPLACE FUNCTION public.itau_status(p_empresa_id uuid)
RETURNS json
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $fn$
DECLARE v_perfil text := current_perfil();
BEGIN
  IF auth.uid() IS NULL OR (v_perfil IS DISTINCT FROM 'super_admin' AND current_empresa_id() IS DISTINCT FROM p_empresa_id) THEN
    RAISE EXCEPTION 'sem permissão' USING ERRCODE = '42501';
  END IF;
  RETURN json_build_object(
    'conectado',    (SELECT itau_conectado FROM empresas WHERE id = p_empresa_id),
    'pix_provedor', (SELECT pix_provedor   FROM empresas WHERE id = p_empresa_id),
    'pode_escolher', v_perfil IN ('admin','super_admin'),
    'contas', COALESCE((
      SELECT json_agg(json_build_object(
               'ambiente',     c.ambiente,
               'razao_social', c.razao_social,
               'chave',        CASE WHEN length(c.chave_pix) <= 8 THEN '•••'
                                    ELSE left(c.chave_pix, 3) || '•••' || right(c.chave_pix, 3) END,
               'situacao',     c.situacao,
               'desde',        c.created_at,
               'aviso_pix_ok', c.webhook_pix_em IS NOT NULL
             ) ORDER BY (c.situacao = 'ativo') DESC, c.updated_at DESC)
        FROM itau_contas c WHERE c.empresa_id = p_empresa_id), '[]'::json)
  );
END $fn$;

CREATE OR REPLACE FUNCTION public.itau_escolher_provedor(p_empresa_id uuid, p_provedor text)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $fn$
DECLARE v_perfil text := current_perfil();
BEGIN
  IF auth.uid() IS NULL OR NOT (v_perfil = 'super_admin'
       OR (v_perfil = 'admin' AND current_empresa_id() = p_empresa_id)) THEN
    RETURN json_build_object('ok', false, 'motivo', 'Só o dono da loja pode trocar.');
  END IF;
  IF p_provedor NOT IN ('mercadopago','itau') THEN
    RETURN json_build_object('ok', false, 'motivo', 'Opção inválida.');
  END IF;
  IF p_provedor = 'itau' AND NOT COALESCE((SELECT itau_conectado FROM empresas WHERE id = p_empresa_id), false) THEN
    RETURN json_build_object('ok', false, 'motivo', 'A loja ainda não está conectada ao Itaú.');
  END IF;
  UPDATE empresas SET pix_provedor = p_provedor WHERE id = p_empresa_id;
  RETURN json_build_object('ok', true, 'pix_provedor', p_provedor);
END $fn$;

REVOKE ALL ON FUNCTION public.itau_status(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.itau_escolher_provedor(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.itau_status(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.itau_escolher_provedor(uuid, text) TO authenticated, service_role;
