import { useEffect, useRef, useState } from 'react'
import { supabase, fetchAll } from '../../lib/supabaseClient'
import SenhaCaixa from './SenhaCaixa'
import { caixaLiberado } from '../../lib/caixaAcademia'
import { useAuth } from '../../hooks/useAuth'
import { situacaoAluno, entrarTelaCheia } from '../../lib/reconhecimentoFacial'
import { FORMAS, hojeIso, somarMeses, registrarPagamento, dinheiro, dataBr } from '../../lib/academiaPagamento'
import CapturaRosto from './CapturaRosto'
import AcademiaFicha from './AcademiaFicha'
import { iso } from '../../lib/dataLocal'


function hojeMais(dias) {
  const d = new Date()
  d.setDate(d.getDate() + dias)
  return iso(d)
}

const VAZIO = { nome: '', telefone: '', plano: 'Mensal', valor: '', vencimento: '', ativo: true, cortesia: false }

// Procurar "fabio" tem que achar "Fábio". O banco guarda o nome sem acento
// numa coluna à parte (nome_busca); aqui a gente tira o acento do que foi
// digitado pra os dois ficarem no mesmo pé.
// Os 8 últimos dígitos: é por eles que o login acha o aluno, então é assim
// que o sistema decide se dois telefones são o mesmo. (84) 99999-8888 e
// 999998888 são o mesmo número.
const digitosDoFim = t => String(t || '').replace(/\D/g, '').slice(-8)

const semAcento = t => t.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

export default function AcademiaAlunos() {
  const { empresa, profile } = useAuth()
  // Os numerinhos dos filtros (Todos 503, Em dia 324...) contam o tamanho da
  // academia, e o tamanho da academia conta quanto o dono ganha. Ele pediu em
  // 12/12/2026 pra recepcao nao ver isso. A chave e a mesma do caixa
  // (profiles.ver_financeiro): quem ja nao pode ver dinheiro tambem nao ve as
  // contas de alunos. O filtro continua funcionando igual, so sem o numero.
  const verNumeros = profile?.ver_financeiro !== false
  const [alunos, setAlunos] = useState([])
  const [carregando, setCarregando] = useState(true)
  const [busca, setBusca] = useState('')
  const [editando, setEditando] = useState(null) // null | 'novo' | aluno
  const [recebendo, setRecebendo] = useState(null) // aluno a quem registrar a mensalidade
  const [pedindoSenha, setPedindoSenha] = useState(null) // aluno esperando a senha do caixa
  const [ficha, setFicha] = useState(null) // aluno cuja ficha (saúde + medidas) está aberta
  const [filtro, setFiltro] = useState('todos') // todos | emdia | vencidos | semrosto | inativos
  const [antigos, setAntigos] = useState(null) // ex-alunos, só quando pedidos
  const [achados, setAchados] = useState(null) // resultado da busca no banco
  const [versao, setVersao] = useState(0)      // sobe a cada salvamento

  // A tela carrega SÓ os alunos ativos. O sistema antigo tem milhares de
  // ex-alunos e o Supabase corta qualquer consulta em 1000 linhas — trazendo
  // todo mundo, metade dos alunos de verdade sumiria da lista sem avisar.
  // Os antigos vêm por busca ou pelo filtro "Antigos", que é o que acontece
  // na prática: alguém chega no balcão e a recepção procura pelo nome.
  async function carregar() {
    const { data, error } = await supabase
      .from('academia_alunos')
      .select('*')
      .eq('empresa_id', empresa.id)
      .eq('ativo', true)
      .order('nome')
    if (!error) setAlunos(data || [])
    setCarregando(false)
  }

  useEffect(() => { carregar() }, [empresa.id]) // eslint-disable-line react-hooks/exhaustive-deps

  // Depois de salvar, renovar ou reativar: refaz TUDO que está na tela. A
  // lista de busca e a de antigos vêm de consultas próprias, então atualizar
  // só a dos ativos deixava o resultado velho na frente do usuário até ele
  // apertar F5.
  function recarregarTudo() {
    carregar()
    setAntigos(null)
    setVersao(v => v + 1)
  }

  // Receber mensalidade mexe em dinheiro: pede a senha do caixa antes.
  // Acertou uma vez, fica liberado por alguns minutos — quem recebe de cinco
  // alunos seguidos nao digita cinco vezes.
  function receber(aluno) {
    if (caixaLiberado()) setRecebendo(aluno)
    else setPedindoSenha(aluno)
  }

  // Religa a matrícula de quem voltou, num toque só. É o caminho que faltava:
  // antes era preciso abrir Editar e achar a caixinha "Matrícula ativa", e
  // quem não achava ficava com o aluno travado na catraca sem entender.
  // Não cobra nada nem mexe no vencimento — pra isso existe o Renovar.
  async function reativar(aluno) {
    const { error } = await supabase
      .from('academia_alunos')
      .update({ ativo: true })
      .eq('id', aluno.id)
    if (error) return alert('Não deu pra reativar: ' + error.message)
    setAchados(l => l && l.map(x => (x.id === aluno.id ? { ...x, ativo: true } : x)))
    recarregarTudo()
  }

  // Busca por nome OU matrícula: na recepção eles chamam o aluno pelo número.
  const termo = busca.trim().toLowerCase()

  // Procurar varre o banco inteiro, ativo ou não: a pessoa está na frente da
  // recepção e ninguém sabe de cabeça se ela ainda consta como aluna.
  useEffect(() => {
    const t = busca.trim()
    if (t.length < 2) { setAchados(null); return }
    let valeu = true
    const timer = setTimeout(async () => {
      const { data } = await supabase
        .from('academia_alunos')
        .select('*')
        .eq('empresa_id', empresa.id)
        .or(`nome_busca.ilike.%${semAcento(t)}%,matricula.ilike.%${t}%`)
        .order('ativo', { ascending: false })  // quem é aluno hoje aparece em cima
        .order('nome')
        .limit(60)
      if (valeu) setAchados(data || [])
    }, 300)
    return () => { valeu = false; clearTimeout(timer) }
  }, [busca, empresa.id, versao])

  // Ex-alunos: só carrega quando o filtro é aberto, e os mais recentes
  // primeiro — quem parou mês passado volta; quem parou em 2019, não.
  useEffect(() => {
    if (filtro !== 'inativos' || antigos) return
    supabase
      .from('academia_alunos')
      .select('*')
      .eq('empresa_id', empresa.id)
      .eq('ativo', false)
      .order('vencimento', { ascending: false, nullsFirst: false })
      .limit(300)
      .then(({ data }) => setAntigos(data || []))
  }, [filtro, antigos, empresa.id])
  const hoje = hojeMais(0)
  // Cortesia nunca vence: treina de graca, nao entra na conta de vencidos.
  const emDia = a => a.ativo && (a.cortesia || !a.vencimento || a.vencimento >= hoje)
  // Os ex-alunos nunca entram nas contas do dia a dia: eles são milhares e
  // afogariam "Todos" e "Vencidos", que é o que o dono olha todo dia.
  const daCasa = alunos
  const contas = {
    todos: daCasa.length,
    emdia: daCasa.filter(emDia).length,
    vencidos: daCasa.filter(a => !emDia(a)).length,
    semrosto: daCasa.filter(a => !a.descritores?.length).length,
    cortesia: daCasa.filter(a => a.cortesia).length,
  }
  const procurando = termo.length >= 2
  const filtrados = procurando
    ? (achados || [])
    : filtro === 'inativos'
      ? (antigos || [])
      : daCasa.filter(a => filtro === 'todos'
        || (filtro === 'emdia' && emDia(a))
        || (filtro === 'vencidos' && !emDia(a))
        || (filtro === 'semrosto' && !a.descritores?.length)
      || (filtro === 'cortesia' && a.cortesia))
  const semRosto = contas.semrosto

  if (ficha) {
    return <AcademiaFicha aluno={ficha} onVoltar={() => { setFicha(null); recarregarTudo() }} />
  }

  if (editando) {
    return (
      <FormAluno
        aluno={editando === 'novo' ? null : editando}
        alunos={alunos}
        empresaId={empresa.id}
        onFechar={(salvou, novo) => {
          setEditando(null)
          if (salvou) recarregarTudo()
          // Cadastrou alguém agora: a matrícula dele é dinheiro entrando
          // hoje. Abre o caixa na hora em vez de contar que alguém lembre —
          // é só apertar "Não pagou ainda" se for o caso.
          // Cortesia não: quem treina de graça não tem o que pagar, e pedir
          // valor pra ele ainda fazia a matrícula virar dinheiro no caixa.
          if (novo && !novo.cortesia) receber({ ...novo, primeira: true })
        }}
      />
    )
  }

  return (
    <div>
      {pedindoSenha && (
        <SenhaCaixa
          onCancelar={() => setPedindoSenha(null)}
          onLiberar={() => { setRecebendo(pedindoSenha); setPedindoSenha(null) }}
        />
      )}
      {recebendo && (
        <ReceberMensalidade
          aluno={recebendo}
          empresaId={empresa.id}
          onFechar={pago => { setRecebendo(null); if (pago) recarregarTudo() }}
        />
      )}
      <div className="ac-linha-titulo">
        <h2>Alunos</h2>
        <button className="btn btn-primary" onClick={() => setEditando('novo')}>+ Novo aluno</button>
      </div>

      <div className="ac-barra">
        {/* Clicou no campo, marca o que já está escrito. O trabalho da
            recepção é em série — procura um, renova, procura o próximo — e
            apagar o nome anterior letra por letra custava mais que digitar
            o novo. Agora a primeira tecla já limpa. */}
        <input className="ac-busca" placeholder="Buscar pelo nome ou matrícula"
          value={busca} onChange={e => setBusca(e.target.value)}
          onFocus={e => e.target.select()}
          onClick={e => { if (e.target.selectionStart === e.target.selectionEnd) e.target.select() }} />
        <div className="ac-filtros">
          {[
            { id: 'todos', nome: 'Todos' },
            { id: 'emdia', nome: 'Em dia' },
            { id: 'vencidos', nome: 'Vencidos' },
            { id: 'semrosto', nome: 'Sem rosto' },
            { id: 'cortesia', nome: 'Cortesia' },
            { id: 'inativos', nome: 'Sumidos' },
          ].map(f => (
            <button key={f.id} type="button"
              className={`ac-filtro${filtro === f.id ? ' ativo' : ''}${f.id === 'vencidos' && contas.vencidos ? ' alerta' : ''}`}
              onClick={() => setFiltro(f.id)}>
              {f.nome}{verNumeros && contas[f.id] !== undefined && <b> {contas[f.id]}</b>}
            </button>
          ))}
        </div>
      </div>

      {busca.trim().length === 1 && (
        <p className="ac-muted">Escreva pelo menos duas letras pra procurar.</p>
      )}

      {carregando ? <p className="ac-muted">Carregando...</p>
        : procurando && achados === null ? <p className="ac-muted">Procurando...</p>
        : filtro === 'inativos' && antigos === null ? <p className="ac-muted">Carregando...</p>
        : filtrados.length === 0 ? (
          <p className="ac-muted">
            {procurando ? 'Ninguém com esse nome — nem entre os antigos.'
              : alunos.length ? 'Ninguém nesse filtro.'
                : 'Nenhum aluno ainda. Cadastre o primeiro.'}
          </p>
        ) : (
        <div className="ac-tabela-caixa">
          <table className="ac-tabela">
            <thead>
              <tr>
                <th>Matrícula</th>
                <th>Nome</th>
                <th>Plano</th>
                <th className="ac-num">Valor</th>
                <th>Vence em</th>
                <th>Situação</th>
                <th className="ac-col-acoes"></th>
              </tr>
            </thead>
            <tbody>
              {filtrados.map(a => {
                const s = situacaoAluno(a)
                return (
                  <tr key={a.id}>
                    <td data-rotulo="Matrícula" className="ac-num">{a.matricula || '—'}</td>
                    <td data-rotulo="Nome">
                      <span className="ac-nome-com-foto">
                        {a.foto
                          ? <img src={a.foto} alt="" className="ac-foto" />
                          : <span className="ac-foto ac-foto-vazia" title="Sem rosto cadastrado">?</span>}
                        <strong>{a.nome}</strong>
                      </span>
                    </td>
                    <td data-rotulo="Plano" className="ac-muted">{a.plano || '—'}</td>
                    <td data-rotulo="Valor" className="ac-num">{a.valor ? dinheiro(a.valor) : '—'}</td>
                    <td data-rotulo="Vence em" className="ac-num">{a.vencimento ? dataBr(a.vencimento) : '—'}</td>
                    <td data-rotulo="Situação">
                      <span className={`ac-status ${s.cortesia ? 'ac-cortesia' : `ac-${s.status}`}${s.aviso ? ' ac-quase' : ''}`}>{s.texto}</span>
                      {!a.descritores?.length && <span className="ac-status ac-vencido">Sem rosto</span>}
                    </td>
                    <td className="ac-col-acoes">
                      {!a.ativo && (
                        <button className="btn btn-primary btn-sm" onClick={() => reativar(a)}
                          title="Religar a matrícula sem cobrar nada agora">
                          Reativar
                        </button>
                      )}
                      {!a.cortesia && <button className="btn btn-secondary btn-sm" onClick={() => receber(a)} title="Registrar mensalidade paga">Renovar</button>}
                      <button className="btn btn-secondary btn-sm" onClick={() => setFicha(a)}>Ficha</button>
                      <button className="btn btn-secondary btn-sm" onClick={() => setEditando(a)}>Editar</button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      {semRosto > 0 && filtro !== 'semrosto' && (
        <p className="ac-muted" style={{ marginTop: 10 }}>
          {verNumeros ? `${semRosto} aluno${semRosto > 1 ? 's' : ''}` : 'Tem aluno'} sem rosto cadastrado — a recepção não reconhece esse pessoal ainda.
        </p>
      )}
    </div>
  )
}

function FormAluno({ aluno, alunos, empresaId, onFechar }) {
  const [dados, setDados] = useState(() => aluno ? {
    nome: aluno.nome, telefone: aluno.telefone || '', plano: aluno.plano || '',
    valor: aluno.valor ?? '', vencimento: aluno.vencimento || '', ativo: aluno.ativo,
    cortesia: !!aluno.cortesia,
  } : { ...VAZIO, vencimento: hojeMais(30) })
  const [rosto, setRosto] = useState(null) // { descritores, foto } capturado agora
  const [salvando, setSalvando] = useState(false)
  const [erro, setErro] = useState(null)
  const [cameraAberta, setCameraAberta] = useState(false)
  const [pedindoSenha, setPedindoSenha] = useState(false)

  // Pra saber se o rosto novo já é de alguém, a lista da tela não serve: ela
  // traz só os alunos ativos. A catraca reconhece TODA ficha que tiver rosto,
  // inclusive a de quem está como sumido — então a conferência do cadastro
  // tem que olhar o mesmo bolo que a catraca olha, senão ela deixa passar
  // justo a ficha repetida. Só busca quando a câmera abre, que é pesado.
  const [rostosDaCasa, setRostosDaCasa] = useState(alunos)
  useEffect(() => {
    if (!cameraAberta) return undefined
    let valeu = true
    fetchAll(() => supabase
      .from('academia_alunos')
      .select('id, nome, matricula, descritores')
      .eq('empresa_id', empresaId)
      .not('descritores', 'is', null)
      .order('id'))
      .then(({ data }) => { if (valeu && data?.length) setRostosDaCasa(data) })
    return () => { valeu = false }
  }, [cameraAberta, empresaId])

  const set = (k, v) => setDados(d => ({ ...d, [k]: v }))
  const fotoAtual = rosto?.foto || aluno?.foto

  // Mexer no vencimento, ou marcar alguem como cortesia, e dar tempo de
  // treino de graca — vale tanto quanto receber dinheiro. Entao passa pela
  // mesma senha do caixa. Trocar nome, telefone ou tirar a foto, nao.
  const mexeEmDinheiro = !!aluno && (
    (dados.vencimento || '') !== (aluno.vencimento || '')
    || !!dados.cortesia !== !!aluno.cortesia
  )

  function salvar(e) {
    e.preventDefault()
    setErro(null)
    if (!dados.nome.trim()) return setErro('Coloque o nome.')
    if (mexeEmDinheiro && !caixaLiberado()) { setPedindoSenha(true); return }
    gravar()
  }

  async function gravar() {
    setSalvando(true)
    const linha = {
      empresa_id: empresaId,
      nome: dados.nome.trim(),
      telefone: dados.telefone.trim() || null,
      plano: dados.plano.trim() || null,
      valor: dados.cortesia || dados.valor === '' ? null : Number(String(dados.valor).replace(',', '.')),
      vencimento: dados.cortesia ? null : (dados.vencimento || null),
      ativo: dados.ativo,
      cortesia: dados.cortesia,
    }
    // Empurrou o vencimento pra frente num aluno inativo? Ele voltou. Quem
    // mexe na data de um sumido está reativando, não anotando curiosidade —
    // e ninguém lembra de procurar a caixinha "Matrícula ativa" lá embaixo.
    // Só vale quando a data MUDOU: desmarcar a caixa sem tocar na data
    // continua desativando quem está em dia (aluno suspenso, por exemplo).
    const mudouData = !!dados.vencimento && dados.vencimento !== (aluno?.vencimento || '')
    if (aluno && !dados.ativo && mudouData && dados.vencimento >= hojeIso()) {
      linha.ativo = true
    }
    if (rosto) {
      linha.descritores = rosto.descritores
      linha.foto = rosto.foto
      // O aceite da LGPD é do ALUNO, na primeira vez que ele entra no app
      // (o dono marcando uma caixinha aqui não valia nada).
    }
    // Aluno novo volta com a linha criada: quem cadastrou acabou de receber
    // a primeira mensalidade, e ela precisa cair no caixa do dia.
    const { data: criado, error } = aluno
      ? await supabase.from('academia_alunos').update(linha).eq('id', aluno.id).select().single()
      : await supabase.from('academia_alunos').insert(linha).select().single()
    if (error) {
      setSalvando(false)
      // Telefone repetido: o banco recusa (um telefone, um aluno), porque é
      // por ele que o aluno entra no app. Em vez do erro cru do Postgres,
      // diz de quem é o número — senão quem está no balcão não sabe o que
      // fazer com a mensagem.
      if (error.code === '23505' && /telefone/.test(error.message || '')) {
        const fim = digitosDoFim(dados.telefone)
        const { data: dono } = await supabase
          .from('academia_alunos')
          .select('nome, matricula, ativo')
          .eq('empresa_id', empresaId)
          .like('telefone', `%${fim}`)
          .limit(1)
          .maybeSingle()
        return setErro(dono
          ? `Esse telefone já é de ${dono.nome}${dono.matricula ? ` (matrícula ${dono.matricula})` : ''}`
            + `${dono.ativo ? '' : ', que está como sumido'}.`
            + ' Cada aluno precisa do próprio número, porque é por ele que se entra no app.'
            + ' Se for família dividindo o mesmo celular, deixe o número em um só.'
          : 'Esse telefone já está em outro aluno. Cada aluno precisa do próprio número.')
      }
      return setErro('Não salvou: ' + error.message)
    }

    // Aluno novo nasce com a conta do app. As 309 contas da importação foram
    // feitas uma vez, na mão; quem foi cadastrado no balcão depois ficava sem
    // login — entrava na catraca e não entrava no app, e ninguém percebia
    // porque nada reclama. Se falhar, o cadastro continua salvo: a tela de
    // edição tem o botão pra criar depois.
    if (!aluno && criado?.id) {
      await supabase.rpc('academia_criar_login', { p_aluno: criado.id })
    }
    setSalvando(false)
    onFechar(true, aluno ? null : criado)
  }

  // Aluno esqueceu a senha: volta a ser os 4 últimos dígitos do celular dele.
  async function redefinirSenha() {
    setErro(null)
    const { data, error } = await supabase.rpc('academia_resetar_senha', { p_aluno_id: aluno.id })
    if (error) return setErro(error.message)
    window.alert(`Senha redefinida. A nova senha de ${aluno.nome} é ${data} (os 4 últimos dígitos do celular dele).`)
  }

  // Aluno antigo que ficou sem conta do app (os cadastrados no balcao antes
  // de o sistema passar a criar sozinho).
  async function criarLogin() {
    setErro(null)
    const { data, error } = await supabase.rpc('academia_criar_login', { p_aluno: aluno.id })
    if (error) return setErro(error.message)
    if (!data?.ok) return setErro('Nao deu pra criar o login: ' + (data?.erro || 'erro desconhecido'))
    window.alert(
      `Login criado para ${aluno.nome}.

`
      + `Entra pelo telefone (ou pela matricula ${data.matricula}) e a senha e ${data.senha}.`
    )
    onFechar(true)
  }

  async function apagar() {
    if (!window.confirm(`Apagar ${aluno.nome}? Some o cadastro, o rosto e o histórico de entradas.`)) return
    await supabase.from('academia_alunos').delete().eq('id', aluno.id)
    onFechar(true)
  }

  return (
    <>
      {/* FORA do <form>: a telinha da senha tem formulário próprio, e
          formulário dentro de formulário o navegador descarta — o botão
          "Entrar" virava um segundo "Salvar" e o cadastro nunca gravava. */}
      {pedindoSenha && (
        <SenhaCaixa
          onCancelar={() => setPedindoSenha(false)}
          onLiberar={() => { setPedindoSenha(false); gravar() }}
        />
      )}
      <form className="ac-card ac-form" onSubmit={salvar}>
      <div className="ac-linha-titulo">
        <h2>{aluno ? 'Editar aluno' : 'Novo aluno'}</h2>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => onFechar(false)}>Voltar</button>
      </div>

      <div className="ac-form-grade">
        <div className="ac-form-rosto">
          {cameraAberta && (
            <CapturaRosto
              alunos={rostosDaCasa.filter(a => a.id !== aluno?.id)}
              onPronto={r => { setRosto(r); setCameraAberta(false) }}
              onCancelar={() => setCameraAberta(false)}
            />
          )}
          <div className="ac-rosto-pronto">
            {fotoAtual ? <img src={fotoAtual} alt="" /> : <div className="ac-foto ac-foto-vazia grande">?</div>}
            {rosto && <span className="ac-status ac-liberado">Rosto capturado ✓</span>}
            <button type="button" className={`btn ${fotoAtual ? 'btn-secondary btn-sm' : 'btn-primary'}`} onClick={() => { entrarTelaCheia(); setCameraAberta(true) }}>
              {fotoAtual ? 'Tirar de novo' : '📷 Cadastrar rosto'}
            </button>
          </div>
        </div>

        <div className="ac-form-campos">
          <label>Nome
            <input value={dados.nome} onChange={e => set('nome', e.target.value)} required />
          </label>
          <label>WhatsApp
            <input inputMode="tel" value={dados.telefone} onChange={e => set('telefone', e.target.value)} placeholder="(84) 99999-9999" />
          </label>
          {/* Cortesia não paga: sem valor e sem vencimento. O plano fica,
              porque serve pra saber o que a pessoa usa na academia. */}
          {dados.cortesia ? (
            <label>Plano
              <input value={dados.plano} onChange={e => set('plano', e.target.value)} placeholder="Mensal" />
            </label>
          ) : (
            <div className="ac-dupla">
              <label>Plano
                <input value={dados.plano} onChange={e => set('plano', e.target.value)} placeholder="Mensal" />
              </label>
              <label>Valor (R$)
                <input inputMode="decimal" value={dados.valor} onChange={e => set('valor', e.target.value)} placeholder="89,90" />
              </label>
            </div>
          )}
          {!dados.cortesia && (
            <label>Vence em
              <input type="date" value={dados.vencimento} onChange={e => set('vencimento', e.target.value)} />
            </label>
          )}
          <label className="ac-check">
            <input type="checkbox" checked={dados.cortesia} onChange={e => set('cortesia', e.target.checked)} />
            Cortesia — treina de graça
          </label>
          {dados.cortesia && (
            <p className="ac-aviso">
              Sem mensalidade e sem vencimento: a catraca abre sempre. É pra dono,
              família, funcionário e parceria.
            </p>
          )}
          {aluno && (
            <label className="ac-check">
              <input type="checkbox" checked={dados.ativo} onChange={e => set('ativo', e.target.checked)} />
              Matrícula ativa
            </label>
          )}
          {aluno && !dados.ativo && (
            <p className="ac-aviso">
              Desligada, a catraca não abre pra ela nem com a mensalidade em dia.
              Se ela voltou, marque a caixa acima — ou aperte <b>Renovar</b> na lista,
              que recebe a mensalidade e religa de uma vez.
            </p>
          )}
        </div>
      </div>

      {erro && <div className="ac-erro">{erro}</div>}
      <div className="ac-form-botoes">
        {aluno && <button type="button" className="btn btn-danger" onClick={apagar}>Apagar</button>}
        {aluno && (aluno.profile_id
          ? <button type="button" className="btn btn-secondary" onClick={redefinirSenha}>Redefinir senha do app</button>
          : <button type="button" className="btn btn-secondary" onClick={criarLogin}>Criar login do app</button>
        )}
        <button className="btn btn-primary" disabled={salvando}>{salvando ? 'Salvando...' : 'Salvar'}</button>
      </div>
      </form>
    </>
  )
}


// Telinha do "Renovar": registra a mensalidade paga e empurra o vencimento.
function ReceberMensalidade({ aluno, empresaId, onFechar }) {
  const [valor, setValor] = useState(String(aluno.valor ?? '').replace('.', ','))
  const [forma, setForma] = useState('dinheiro')
  const [meses, setMeses] = useState(1)
  const [data, setData] = useState(hojeIso())
  const [salvando, setSalvando] = useState(false)
  const [erro, setErro] = useState(null)
  // Pagou metade no dinheiro e metade no cartão: duas formas, um pagamento só.
  const [dividido, setDividido] = useState(false)
  const [forma2, setForma2] = useState('cartao')
  const [valor2, setValor2] = useState('')

  // Aluno que AINDA NAO venceu: por padrao o prazo soma em cima do
  // vencimento (pagou adiantado, nao perde dia). Mas quando a data foi
  // empurrada na mao — "prazo novo" pra nao bater de frente — somar outra
  // vez joga o aluno pra dois meses na frente. Foi o que aconteceu em 13/10
  // com 12 alunos. Entao agora a tela AVISA e deixa contar de hoje.
  const [contarDeHoje, setContarDeHoje] = useState(false)
  const [jaPagouHoje, setJaPagouHoje] = useState(null)
  // Destrava a segunda mensalidade do mesmo dia.
  const [outroPagamento, setOutroPagamento] = useState(false)
  // Destrava deixar o aluno com quase dois meses de prazo de uma vez.
  const [doisMesesMesmo, setDoisMesesMesmo] = useState(false)

  const num = t => Number(String(t).replace(',', '.')) || 0
  const totalDividido = num(valor) + num(valor2)

  // Na PRIMEIRA mensalidade o prazo conta de hoje. O cadastro já deixa o
  // "Vence em" lá na frente; contar a partir dele daria o dobro de prazo.
  const primeira = !!aluno.primeira
  const base = primeira || contarDeHoje ? null : aluno.vencimento
  const novoVencimento = somarMeses(base, meses, data)

  // Quantos dias o aluno ainda tem. So avisa quando sobra bastante: 1 ou 2
  // dias e so o arredondamento do mes.
  const diasQueFaltam = aluno.vencimento && !primeira
    ? Math.round((new Date(aluno.vencimento + 'T00:00:00') - new Date(data + 'T00:00:00')) / 86400000)
    : 0
  const aindaTemPrazo = diasQueFaltam > 3

  // Com quanto prazo o aluno FICA depois de gravar. Pagar uma mensalidade e
  // sair com quase dois meses pagos nao acontece na vida real: e sinal de que
  // somaram em cima de um vencimento que ja estava la na frente. Foi o caso da
  // manuela de menezes em 30/11/2026 — estava em dia ate 23/12, recebeu uma
  // mensalidade e saiu vencendo 23/01. A tela ja avisava que ela tinha prazo,
  // mas dava pra confirmar por cima; agora, como no pagamento repetido do
  // mesmo dia, so passa quem marcar que e isso mesmo.
  //
  // So vale quando o balcao escolheu UM mes. Quem escolhe 2, 3 ou 12 meses
  // esta dizendo na cara que o aluno pagou adiantado, e aí nao tem o que
  // perguntar.
  const diasDepois = Math.round(
    (new Date(novoVencimento + 'T00:00:00') - new Date(data + 'T00:00:00')) / 86400000)
  const prazoDemais = !primeira && meses === 1 && diasDepois > 45

  // Ja recebeu dessa pessoa hoje? Dois cliques no Renovar somavam dois meses
  // sem ninguem perceber (foi o caso da Daize Stella em 13/10).
  // Pergunta por funcao, nao pela tabela: o login do balcao nao le mais
  // academia_pagamentos (mig 0454), e esta trava e justamente a dele.
  useEffect(() => {
    if (!aluno?.id || primeira) return
    supabase
      .rpc('academia_ja_recebi_hoje', { p_aluno: aluno.id, p_data: hojeIso() })
      .then(({ data: d }) => setJaPagouHoje(d || null))
  }, [aluno?.id, primeira])

  // Trava de clique duplo. O `disabled={salvando}` nao segura: o React so
  // desabilita o botao no proximo desenho, e dois toques rapidos (ou o Enter
  // junto com o toque) entram aqui duas vezes antes disso. Deu mensalidade
  // repetida no mesmo segundo em 4 alunos — e cada repeticao soma um mes.
  const gravando = useRef(false)

  async function confirmar(e) {
    e.preventDefault()
    if (gravando.current) return
    if (jaPagouHoje && !outroPagamento) {
      return setErro('Esta pessoa já pagou hoje. Se for outro pagamento mesmo, marque a caixinha acima.')
    }
    if (prazoDemais && !doisMesesMesmo) {
      return setErro('Assim o aluno fica com quase dois meses pagos. Escolha "Contar de hoje" ou marque a caixinha.')
    }
    const v1 = num(valor)
    const v2 = num(valor2)
    if (!v1 || v1 <= 0) return setErro('Coloque o valor que o aluno pagou.')
    if (dividido) {
      if (!v2 || v2 <= 0) return setErro('Coloque o valor da segunda forma de pagamento.')
      if (forma === forma2) return setErro('As duas partes estão na mesma forma. Escolha formas diferentes ou tire a divisão.')
    }
    gravando.current = true
    setSalvando(true)
    setErro(null)
    try {
      await registrarPagamento({
        empresaId,
        aluno,
        // A tela mostrava "passa a vencer X" contando de hoje e salvava
        // somando em cima do vencimento velho: a caixinha so mexia no
        // texto da tela. Aqui ela passa a valer de verdade.
        deHoje: primeira || contarDeHoje,
        valor: dividido ? v1 + v2 : v1,
        forma, meses, data,
        partes: dividido ? [{ forma, valor: v1 }, { forma: forma2, valor: v2 }] : null,
        observacao: primeira ? 'Matrícula' : null,
      })
      onFechar(true)
    } catch (err) {
      setErro('Não deu pra registrar: ' + err.message)
      setSalvando(false)
      gravando.current = false
    }
  }

  return (
    <div className="ac-modal" role="dialog" aria-modal="true">
      <form className="ac-card ac-form ac-modal-caixa" onSubmit={confirmar}>
        <h2>{primeira ? 'Primeira mensalidade' : 'Mensalidade'} de {aluno.nome.split(' ')[0]}</h2>
        <p className="ac-muted">
          {primeira
            ? <>Cadastro feito. Recebeu agora? Então <b>vence {dataBr(novoVencimento)}</b> e o valor entra no caixa de hoje.</>
            : <>Vence {aluno.vencimento ? dataBr(aluno.vencimento) : 'sem data'} → passa a vencer <b>{dataBr(novoVencimento)}</b></>}
        </p>

        {/* Ja recebemos dessa pessoa hoje: quase sempre e o segundo clique.
            Era so um aviso e dava pra confirmar por cima — e foi o que
            aconteceu. Agora tranca: so destrava quem marcar que e outro
            pagamento mesmo. */}
        {jaPagouHoje && (
          <div className="ac-erro">
            Já foi recebido {dinheiro(jaPagouHoje.valor)} desta pessoa hoje, às{' '}
            {new Date(jaPagouHoje.criado_em).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}.
            Se for o mesmo pagamento, <b>feche esta tela</b> — confirmar de novo soma mais um mês.
            <label className="ac-check" style={{ marginTop: 8 }}>
              <input type="checkbox" checked={outroPagamento}
                onChange={e => setOutroPagamento(e.target.checked)} />
              É outro pagamento, pode somar mais um mês
            </label>
          </div>
        )}

        {/* Pagou antes de vencer. Era uma caixinha escrita "perde os dias que
            faltam", que ninguem sabia se marcava ou nao. Agora sao as duas
            contas lado a lado, cada uma mostrando em que dia o aluno fica —
            quem recebe escolhe vendo o resultado. */}
        {aindaTemPrazo && (
          <div className="ac-aviso">
            Pagou adiantado: ainda faltam <b>{diasQueFaltam} dias</b> (vence {dataBr(aluno.vencimento)}).
            <div className="ac-escolha">
              <label className={`ac-opcao${contarDeHoje ? '' : ' marcada'}`}>
                <input type="radio" name="contagem" checked={!contarDeHoje}
                  onChange={() => setContarDeHoje(false)} />
                <span>
                  <b>Somar no vencimento</b>
                  <small>Não perde os dias — vence {dataBr(somarMeses(aluno.vencimento, meses, data))}</small>
                </span>
              </label>
              <label className={`ac-opcao${contarDeHoje ? ' marcada' : ''}`}>
                <input type="radio" name="contagem" checked={contarDeHoje}
                  onChange={() => setContarDeHoje(true)} />
                <span>
                  <b>Contar de hoje</b>
                  <small>Perde os {diasQueFaltam} dias — vence {dataBr(somarMeses(null, meses, data))}</small>
                </span>
              </label>
            </div>
          </div>
        )}

        {/* Uma mensalidade que deixa o aluno quase dois meses pago. Quase
            sempre é soma em cima de um vencimento já adiantado. */}
        {prazoDemais && (
          <div className="ac-erro">
            Assim {aluno.nome.split(' ')[0]} fica pago até <b>{dataBr(novoVencimento)}</b> — são{' '}
            <b>{diasDepois} dias</b> de uma mensalidade só.
            {aindaTemPrazo && <> Se ela está pagando só o mês, marque <b>&ldquo;Contar de hoje&rdquo;</b> ali em cima.</>}
            <label className="ac-check" style={{ marginTop: 8 }}>
              <input type="checkbox" checked={doisMesesMesmo}
                onChange={e => setDoisMesesMesmo(e.target.checked)} />
              É isso mesmo, ela está pagando dois meses de uma vez
            </label>
          </div>
        )}

        <div className="ac-dupla">
          <label>{dividido ? 'Valor da 1ª forma' : 'Valor pago'}
            <input inputMode="decimal" value={valor} onChange={e => setValor(e.target.value)} autoFocus />
          </label>
          <label>Meses
            <select value={meses} onChange={e => setMeses(Number(e.target.value))}>
              {[1, 2, 3, 6, 12].map(m => <option key={m} value={m}>{m} {m === 1 ? 'mês' : 'meses'}</option>)}
            </select>
          </label>
        </div>

        <label>{dividido ? 'Forma da 1ª parte' : 'Forma de pagamento'}
          <select value={forma} onChange={e => setForma(e.target.value)}>
            {FORMAS.map(f => <option key={f.id} value={f.id}>{f.nome}</option>)}
          </select>
        </label>

        {/* Metade no dinheiro, metade no cartão. Fica um pagamento só —
            uma mensalidade —, com as duas partes guardadas dentro dele, pra
            o total de cada forma no caixa sair certo. */}
        <label className="ac-check">
          <input type="checkbox" checked={dividido} onChange={e => setDividido(e.target.checked)} />
          Pagou em duas formas
        </label>

        {dividido && (
          <>
            <div className="ac-dupla">
              <label>Valor da 2ª forma
                <input inputMode="decimal" value={valor2} onChange={e => setValor2(e.target.value)} />
              </label>
              <label>Forma da 2ª parte
                <select value={forma2} onChange={e => setForma2(e.target.value)}>
                  {FORMAS.map(f => <option key={f.id} value={f.id}>{f.nome}</option>)}
                </select>
              </label>
            </div>
            <p className="ac-muted">Total recebido: <b>{dinheiro(totalDividido)}</b></p>
          </>
        )}

        <label>Data do pagamento
          <input type="date" value={data} onChange={e => setData(e.target.value)} />
        </label>

        {erro && <div className="ac-erro">{erro}</div>}

        <div className="ac-form-botoes">
          <button type="button" className="btn btn-secondary" onClick={() => onFechar(false)} disabled={salvando}>
            {primeira ? 'Não pagou ainda' : 'Cancelar'}
          </button>
          <button className="btn btn-primary"
            disabled={salvando || (!!jaPagouHoje && !outroPagamento) || (prazoDemais && !doisMesesMesmo)}>
            {salvando ? 'Salvando...' : 'Confirmar pagamento'}
          </button>
        </div>
      </form>
    </div>
  )
}
