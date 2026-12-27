// Recebe a posição do motoboy mandada pelo LADO NATIVO do app FWC Gestor
// (plugin @capgo/background-geolocation, opção `url` do start()).
//
// POR QUE EXISTE
// Com a tela apagada a página do app (WebView) pode parar, e com ela o
// watchPosition. O plugin continua lendo o GPS no nativo e faz um POST pra cá a
// cada ponto — no Android até com o app fechado (serviço com notificação fixa).
//
// QUEM PODE
// Não tem sessão do Supabase (vence em 1h e só a página renova). Vem com a
// CHAVE DE RASTREIO do cabeçalho `x-rastreio-token`, criada pela RPC
// rastreio_iniciar() (mig 0484): vale por um turno, só pro motoboy dela.
// Por isso a função é publicada com --no-verify-jwt.
//
// O QUE GRAVA
// A mesma linha de sempre em entregador_posicoes (1 por motoboy, sem
// histórico), com o mesmo freio de 20 s do app. O modo (entrega/disponivel) sai
// do banco; o `?modo=` da URL é só informativo.
// Posição de GPS falso (simulated) é jogada fora: no passo 2 (corridas) quem
// estiver mais perto ganha a corrida, e GPS falso viraria trapaça.
//
// Body = objeto Location do plugin:
// { latitude, longitude, accuracy, speed (m/s), bearing (graus), time (ms), simulated, source }

import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"

const FREIO_MS = 20_000

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null)

async function sha256(txt: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(txt))
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("")
}

serve(async (req) => {
  if (req.method !== "POST") return json(405, { erro: "use POST" })

  const token = req.headers.get("x-rastreio-token") ?? ""
  if (!/^[0-9a-f]{64}$/.test(token)) return json(401, { erro: "sem chave" })

  let p: Record<string, unknown>
  try { p = await req.json() } catch { return json(400, { erro: "json" }) }

  const lat = num(p.latitude), lng = num(p.longitude)
  if (lat == null || lng == null || Math.abs(lat) > 90 || Math.abs(lng) > 180) return json(400, { erro: "posição" })
  // 200 = "recebi, não reenvie": GPS falso não vira erro pro aparelho ficar repetindo.
  if (p.simulated === true) return json(200, { ok: false, motivo: "simulado" })

  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  })

  const { data: chave } = await sb
    .from("entregador_rastreio")
    .select("entregador_id, empresa_id, expira_em")
    .eq("token_hash", await sha256(token))
    .maybeSingle()
  if (!chave || new Date(chave.expira_em).getTime() < Date.now()) return json(401, { erro: "chave vencida" })

  // Freio de 20 s, igual ao app: o GPS manda bem mais que isso.
  const { data: ult } = await sb
    .from("entregador_posicoes")
    .select("atualizado_em")
    .eq("entregador_id", chave.entregador_id)
    .maybeSingle()
  if (ult && Date.now() - new Date(ult.atualizado_em).getTime() < FREIO_MS) return json(200, { ok: true, freio: true })

  // AINDA TEM MOTIVO PRA RASTREAR? (teste de 23/12/2026: o pedido virou
  // 'entregue' pelo auto-concluir de 6 h com o app FECHADO — ninguém abriu a
  // página pra desligar, e o celular seguiu mandando por mais 3 h.)
  // Só grava com entrega ativa ou online na fila; senão mata a chave e devolve
  // 401: a posição para de aparecer pra loja na hora, e o celular desliga de vez
  // quando o app for aberto de novo.
  const { count: ativas } = await sb
    .from("pedidos_delivery")
    .select("id", { count: "exact", head: true })
    .eq("entregador_id", chave.entregador_id)
    .in("status", ["confirmado", "em_preparo", "pronto", "saiu_entrega"])
  let temMotivo = (ativas ?? 0) > 0
  if (!temMotivo) {
    const { data: perfil } = await sb
      .from("profiles")
      .select("entregador_online, entregador_pausado")
      .eq("id", chave.entregador_id)
      .maybeSingle()
    temMotivo = !!perfil?.entregador_online && !perfil?.entregador_pausado
  }
  if (!temMotivo) {
    await sb.from("entregador_rastreio").delete().eq("entregador_id", chave.entregador_id)
    return json(401, { erro: "sem entrega ativa" })
  }

  const vel = num(p.speed), dir = num(p.bearing), prec = num(p.accuracy)
  const { error } = await sb.from("entregador_posicoes").upsert({
    entregador_id:  chave.entregador_id,
    empresa_id:     chave.empresa_id,
    lat:            Number(lat.toFixed(6)),
    lng:            Number(lng.toFixed(6)),
    precisao_m:     prec != null ? Math.round(prec) : null,
    velocidade_kmh: vel != null && vel >= 0 ? Math.min(999, Math.round(vel * 36) / 10) : null,
    direcao_graus:  dir != null && dir >= 0 ? Math.round(dir * 10) / 10 : null,
    // O modo vem do banco, não do celular: o ?modo= da URL pode estar velho.
    modo:           (ativas ?? 0) > 0 ? "entrega" : "disponivel",
    atualizado_em:  new Date().toISOString(),
  }, { onConflict: "entregador_id" })
  if (error) return json(500, { erro: "gravar" })

  return json(200, { ok: true })
})
