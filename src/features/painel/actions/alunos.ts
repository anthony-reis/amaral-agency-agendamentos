'use server'

import { parseCambio } from '@/lib/cambio'
import { bloqueioFeature } from '@/lib/features.server'
import { revalidatePath } from 'next/cache'
import { createServiceClient } from '@/lib/supabase/server'
import { getCurrentUsername, getCurrentUserId, assertPodeEditar } from './authPainel'
import { creditarPedido } from '@/lib/creditos'
import { enviarArquivoAnexo, removerArquivoAnexo } from '@/lib/anexosAluno.server'
import type { Produto, PedidoLoja, ProdutoSnapshot } from '@/lib/loja-types'
import { aulasFuturasDoAluno } from '@/lib/aulasFuturas.server'
import {
  agruparPorInstrutor, aulasDaModalidade, instrutorServe, mensagemVinculoImpossivel, normalizarModalidade, rotuloModalidade, vinculoImpossivel,
  type AulaFutura, type Modalidade,
} from '@/lib/vinculoInstrutor'
import type { AlunoComCreditos, AlunoCreditos, NovoAlunoInput, ActionResult } from '../types'

export interface VendaNoCadastroInput {
  produto_id: string
  quantidade: number
  payment_method: string
}

export async function listarAlunos(
  autoescola_id: string,
  search?: string
): Promise<AlunoComCreditos[]> {
  const supabase = createServiceClient()

  // O PostgREST devolve no máximo 1000 linhas por consulta: pagina até acabar,
  // senão alunos no fim do alfabeto somem da lista em escolas grandes.
  const PAGINA = 1000
  const termo = search?.trim().replace(/[,()*%\\]/g, ' ').trim()
  const data: Record<string, any>[] = []
  for (let from = 0; ; from += PAGINA) {
    let query = supabase
      .from('students')
      .select('*, creditos:student_credits(*), vinculos:aluno_instrutores(categoria, instrutor_id)')
      .eq('autoescola_id', autoescola_id)
      .order('name', { ascending: true })
      .order('id', { ascending: true })
      .range(from, from + PAGINA - 1)

    if (termo) {
      const digitos = termo.replace(/\D/g, '')
      const conds = [`name.ilike.%${termo}%`, `phone.ilike.%${termo}%`]
      if (digitos) conds.push(`document_id.ilike.%${digitos}%`)
      query = query.or(conds.join(','))
    }

    const { data: pagina, error } = await query
    if (error) throw new Error(error.message)
    data.push(...(pagina ?? []))
    if (!pagina || pagina.length < PAGINA) break
  }

  // A senha do aluno nunca vai para o navegador — só se ele já tem uma.
  return data.map(({ password, vinculos, ...row }) => ({
    ...row,
    vinculos: Object.fromEntries(
      ((vinculos ?? []) as { categoria: string; instrutor_id: string }[])
        .filter((v) => normalizarModalidade(v.categoria))
        .map((v) => [v.categoria, v.instrutor_id])
    ),
    tem_senha: Boolean(password),
    creditos: Array.isArray(row.creditos) ? row.creditos[0] ?? null : row.creditos ?? null,
  })) as AlunoComCreditos[]
}

export async function criarAluno(
  input: NovoAlunoInput,
  venda?: VendaNoCadastroInput
): Promise<ActionResult<AlunoComCreditos>> {
  const guard = await assertPodeEditar('cadastros')
  if (!guard.ok) return { success: false, error: guard.error }

  const supabase = createServiceClient()

  const docLimpo = input.document_id.replace(/\D/g, '')
  if (!docLimpo) return { success: false, error: 'CPF/CNH inválido.' }
  if (!input.name.trim()) return { success: false, error: 'Nome é obrigatório.' }

  // Verificar duplicidade
  const { data: existe } = await supabase
    .from('students')
    .select('id')
    .eq('document_id', docLimpo)
    .eq('autoescola_id', input.autoescola_id)
    .maybeSingle()

  if (existe) return { success: false, error: 'Já existe um aluno com este CPF/CNH.' }

  // Se houver venda, valida o produto ANTES de criar o aluno (evita cadastro parcial).
  let produto: Produto | null = null
  const quantidade = Math.max(1, Math.floor(venda?.quantidade ?? 1))
  if (venda) {
    const bloqueio = await bloqueioFeature(input.autoescola_id, 'vendas')
    if (bloqueio) return { success: false, error: bloqueio }
    const { data: produtoRow } = await supabase
      .from('produtos')
      .select('*')
      .eq('id', venda.produto_id)
      .eq('autoescola_id', input.autoescola_id)
      .eq('ativo', true)
      .maybeSingle()
    if (!produtoRow) return { success: false, error: 'Plano/produto selecionado não encontrado ou inativo.' }
    produto = produtoRow as Produto
    if (produto.tipo === 'pacote' && quantidade !== 1) {
      return { success: false, error: 'Plano (pacote) só pode ser vendido com quantidade 1.' }
    }
    if (produto.tipo === 'servico') {
      return { success: false, error: 'Serviços não concedem aulas e não podem ser vendidos no cadastro.' }
    }
  }

  const { data: aluno, error } = await supabase
    .from('students')
    .insert({
      name: input.name.trim(),
      document_id: docLimpo,
      phone: input.phone?.trim() || null,
      email: input.email?.trim() || null,
      cambio: parseCambio(input.cambio),
      autoescola_id: input.autoescola_id,
    })
    .select()
    .single()

  if (error || !aluno) {
    if (error?.code === '23505') {
      // students_email_unique é global (todas as autoescolas); document_id é por autoescola.
      if (error.message.includes('students_email_unique')) {
        return { success: false, error: 'Este e-mail já está em uso por outro aluno.' }
      }
      return { success: false, error: 'Já existe um aluno com este CPF/CNH.' }
    }
    return { success: false, error: error?.message ?? 'Erro ao criar aluno.' }
  }

  // Criar créditos zerados
  const { data: creditosCriados } = await supabase
    .from('student_credits')
    .insert({
      student_id: aluno.id,
      autoescola_id: input.autoescola_id,
      aulas_cat_a: 0,
      aulas_cat_b: 0,
      aulas_cat_c: 0,
      aulas_cat_d: 0,
      aulas_cat_e: 0,
      aulas_disponiveis: 0,
    })
    .select()
    .single()

  const userAct = await getCurrentUsername()
  await supabase.from('activity_logs_painel').insert({
    username: userAct,
    action_type: 'aluno',
    description: `Aluno criado: ${aluno.name} (Doc: ${aluno.document_id})`,
    autoescola_id: input.autoescola_id,
  })

  // O insert acima pode não devolver a linha (ex.: ela já foi criada por outro
  // caminho); sem isto o aluno recém-criado chega à tela sem créditos.
  let creditosFinal = creditosCriados ?? null
  if (!creditosFinal) {
    const { data: existentes } = await supabase
      .from('student_credits')
      .select('*')
      .eq('student_id', aluno.id)
      .eq('autoescola_id', input.autoescola_id)
      .maybeSingle()
    creditosFinal = existentes ?? null
  }
  if (produto) {
    const snapshot: ProdutoSnapshot = {
      nome: quantidade > 1 ? `${produto.nome} x${quantidade}` : produto.nome,
      tipo: produto.tipo,
      automatico: produto.automatico,
      preco_centavos: produto.preco_centavos * quantidade,
      qtd_cat_a: produto.qtd_cat_a * quantidade,
      qtd_cat_b: produto.qtd_cat_b * quantidade,
      qtd_cat_c: produto.qtd_cat_c * quantidade,
      qtd_cat_d: produto.qtd_cat_d * quantidade,
      qtd_cat_e: produto.qtd_cat_e * quantidade,
    }

    const agora = new Date().toISOString()
    const vendedorId = await getCurrentUserId()
    const { data: pedido } = await supabase
      .from('pedidos_loja')
      .insert({
        autoescola_id: input.autoescola_id,
        student_id: aluno.id,
        produto_id: produto.id,
        produto_snapshot: snapshot,
        valor_centavos: snapshot.preco_centavos,
        status: 'aprovado',
        payment_method: venda!.payment_method,
        creditos_liberados: true,
        paid_at: agora,
        origem: 'manual',
        vendedor_user_id: vendedorId,
      })
      .select()
      .single()

    if (pedido) {
      await creditarPedido(supabase, pedido as PedidoLoja, {
        username: userAct,
        label: `Venda manual (${userAct})`,
      })

      const { data: creditosAtualizados } = await supabase
        .from('student_credits')
        .select('*')
        .eq('student_id', aluno.id)
        .eq('autoescola_id', input.autoescola_id)
        .single()
      if (creditosAtualizados) creditosFinal = creditosAtualizados
    }
  }

  return { success: true, data: { ...aluno, creditos: creditosFinal } as AlunoComCreditos }
}

export async function editarAluno(
  id: string,
  /** `vinculos`: instrutor responsável por modalidade; '' remove o vínculo daquela modalidade. */
  input: Partial<{ name: string; phone: string; email: string; cambio: string; vinculos: Partial<Record<Modalidade, string>> }>,
  autoescola_id: string
): Promise<ActionResult<void>> {
  const guard = await assertPodeEditar('cadastros')
  if (!guard.ok) return { success: false, error: guard.error }

  const supabase = createServiceClient()

  // Vínculos por modalidade: valida tudo antes de gravar qualquer coisa.
  const mudancas = (Object.entries(input.vinculos ?? {}) as [Modalidade, string][]).filter(([m]) => normalizarModalidade(m))
  const nomesVinculo: string[] = []
  if (mudancas.length > 0) {
    const { data: atual } = await supabase
      .from('students')
      .select('document_id')
      .eq('id', id)
      .eq('autoescola_id', autoescola_id)
      .maybeSingle()
    if (!atual) return { success: false, error: 'Aluno não encontrado.' }

    const { data: atuais } = await supabase.from('aluno_instrutores').select('categoria, instrutor_id').eq('student_id', id)
    const idAtual = new Map((atuais ?? []).map((v) => [v.categoria as string, v.instrutor_id as string]))
    let aulas: AulaFutura[] | null = null

    for (const [m, instrutorId] of mudancas) {
      if (!instrutorId) { nomesVinculo.push(`${rotuloModalidade(m)}: nenhum`); continue }
      const { data: instrutor } = await supabase
        .from('instructors')
        .select('name, category')
        .eq('id', instrutorId)
        .eq('autoescola_id', autoescola_id)
        .maybeSingle()
      if (!instrutor) return { success: false, error: 'Instrutor não encontrado.' }
      if (!instrutorServe(instrutor.category, m)) {
        return { success: false, error: `${instrutor.name} não atende ${rotuloModalidade(m)}.` }
      }
      // Dentro da modalidade, aulas agendadas com mais de um instrutor impedem o vínculo.
      if (idAtual.get(m) !== instrutorId) {
        aulas ??= await aulasFuturasDoAluno(supabase, autoescola_id, atual.document_id)
        const grupos = agruparPorInstrutor(aulasDaModalidade(aulas, m))
        if (vinculoImpossivel(grupos)) return { success: false, error: mensagemVinculoImpossivel(grupos, m) }
      }
      nomesVinculo.push(`${rotuloModalidade(m)}: ${instrutor.name}`)
    }
  }

  const campos = {
    ...(input.name && { name: input.name.trim() }),
    ...(input.phone !== undefined && { phone: input.phone.trim() || null }),
    ...(input.email !== undefined && { email: input.email.trim() || null }),
    ...(input.cambio !== undefined && { cambio: parseCambio(input.cambio) }),
  }
  if (Object.keys(campos).length > 0) {
    const { error } = await supabase.from('students').update(campos).eq('id', id).eq('autoescola_id', autoescola_id)
    if (error) return { success: false, error: 'Erro ao editar aluno.' }
  }

  for (const [m, instrutorId] of mudancas) {
    const { error } = instrutorId
      ? await supabase.from('aluno_instrutores').upsert({ student_id: id, categoria: m, instrutor_id: instrutorId, autoescola_id }, { onConflict: 'student_id,categoria' })
      : await supabase.from('aluno_instrutores').delete().eq('student_id', id).eq('categoria', m).eq('autoescola_id', autoescola_id)
    if (error) return { success: false, error: 'Erro ao salvar o instrutor responsável.' }
  }

  const userAct = await getCurrentUsername()
  await supabase.from('activity_logs_painel').insert({
    username: userAct,
    action_type: 'aluno',
    metadata: { student_id: id },
    description: `Aluno editado (ID: ${id})${input.cambio !== undefined ? ` — câmbio: ${parseCambio(input.cambio) ?? 'livre'}` : ''}${nomesVinculo.length ? ` — instrutor responsável (${nomesVinculo.join(' · ')})` : ''}`,
    autoescola_id,
  })

  return { success: true, data: undefined }
}

/**
 * Apaga a senha do aluno (módulo login_senha_aluno): no próximo acesso ele
 * cria uma nova após o CPF. Caminho para quem esqueceu e não tem e-mail.
 */
export async function resetarSenhaAluno(
  id: string,
  autoescola_id: string
): Promise<ActionResult<void>> {
  const guard = await assertPodeEditar('cadastros')
  if (!guard.ok) return { success: false, error: guard.error }

  const supabase = createServiceClient()
  const { data: aluno, error } = await supabase
    .from('students')
    .update({ password: null })
    .eq('id', id)
    .eq('autoescola_id', autoescola_id)
    .select('name, document_id')
    .single()

  if (error || !aluno) return { success: false, error: 'Erro ao resetar a senha.' }

  // Códigos de recuperação pendentes deixam de valer.
  await supabase
    .from('student_password_resets')
    .update({ used_at: new Date().toISOString() })
    .eq('student_id', id)
    .is('used_at', null)

  const userAct = await getCurrentUsername()
  await supabase.from('activity_logs_painel').insert({
    username: userAct,
    action_type: 'aluno',
    description: `Senha do aluno resetada: ${aluno.name} (Doc: ${aluno.document_id})`,
    autoescola_id,
  })

  return { success: true, data: undefined }
}

export async function contarAulasAgendadas(
  student_id: string,
  autoescola_id: string
): Promise<number> {
  const supabase = createServiceClient()

  // Buscar document_id do aluno para encontrar agendamentos (vinculados por cpf_cnh)
  const { data: student } = await supabase
    .from('students')
    .select('document_id')
    .eq('id', student_id)
    .eq('autoescola_id', autoescola_id)
    .single()

  if (!student?.document_id) return 0

  const { count } = await supabase
    .from('agendamentos')
    .select('id', { count: 'exact', head: true })
    .eq('autoescola_id', autoescola_id)
    .eq('cpf_cnh', student.document_id)
    .in('status', ['scheduled', 'confirmed'])

  return count ?? 0
}

export async function excluirAluno(
  id: string,
  autoescola_id: string
): Promise<ActionResult<void>> {
  const guard = await assertPodeEditar('cadastros')
  if (!guard.ok) return { success: false, error: guard.error }

  const supabase = createServiceClient()

  // Buscar document_id para encontrar agendamentos vinculados por cpf_cnh
  const { data: student } = await supabase
    .from('students')
    .select('document_id')
    .eq('id', id)
    .eq('autoescola_id', autoescola_id)
    .single()

  // Excluir agendamentos futuros/agendados (libera horários)
  if (student?.document_id) {
    await supabase
      .from('agendamentos')
      .delete()
      .eq('autoescola_id', autoescola_id)
      .eq('cpf_cnh', student.document_id)
      .in('status', ['scheduled', 'confirmed'])
  }

  // Excluir créditos (FK)
  await supabase.from('student_credits').delete().eq('student_id', id).eq('autoescola_id', autoescola_id)

  const { error } = await supabase.from('students').delete().eq('id', id).eq('autoescola_id', autoescola_id)
  if (error) return { success: false, error: 'Erro ao excluir aluno.' }

  const userAct = await getCurrentUsername()
  await supabase.from('activity_logs_painel').insert({
    username: userAct,
    action_type: 'aluno',
    description: `Aluno excluído (ID: ${id}, Doc: ${student?.document_id || '?'})`,
    autoescola_id,
  })

  return { success: true, data: undefined }
}

export async function ajustarCredito(
  student_id: string,
  categoria: 'a' | 'b' | 'c' | 'd' | 'e',
  /** Inteiro diferente de zero (positivo adiciona, negativo remove). */
  delta: number,
  autoescola_id: string
): Promise<ActionResult<AlunoCreditos>> {
  const guard = await assertPodeEditar('cadastros')
  if (!guard.ok) return { success: false, error: guard.error }
  if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 1000) {
    return { success: false, error: 'Informe uma quantidade inteira maior que 0.' }
  }

  const supabase = createServiceClient()
  const col = `aulas_cat_${categoria}` as const

  // Buscar valor atual
  const { data: atual } = await supabase
    .from('student_credits')
    .select('*')
    .eq('student_id', student_id)
    .eq('autoescola_id', autoescola_id)
    .single()

  if (!atual) return { success: false, error: 'Créditos não encontrados.' }

  const currentVal = (atual as Record<string, number>)[col] ?? 0
  const newVal = Math.max(0, currentVal + delta)

  const { data: updated, error } = await supabase
    .from('student_credits')
    .update({ [col]: newVal })
    .eq('student_id', student_id)
    .eq('autoescola_id', autoescola_id)
    .select()
    .single()

  if (error || !updated) return { success: false, error: 'Erro ao ajustar crédito.' }

  const userAct = await getCurrentUsername()
  await supabase.from('activity_logs_painel').insert({
    username: userAct,
    action_type: 'creditos',
    description: `${Math.abs(delta)} crédito(s) Cat. ${categoria.toUpperCase()} ${delta > 0 ? 'adicionado(s)' : 'removido(s)'} para aluno (ID: ${student_id}, novo total: ${newVal})`,
    autoescola_id,
  })

  return { success: true, data: updated as AlunoCreditos }
}

export interface QuantidadesPorCategoria {
  a?: number
  b?: number
  c?: number
  d?: number
  e?: number
}

/**
 * Adicionar crédito é sempre uma venda: exige valor + forma de pagamento
 * antes de aplicar. Reaproveita o mesmo mecanismo de venda manual usado no
 * cadastro de aluno (pedidos_loja + creditarPedido), então cai automaticamente
 * no histórico financeiro da autoescola e do vendedor (usuário logado).
 */
export async function venderCreditosAluno(
  student_id: string,
  autoescola_id: string,
  quantidades: QuantidadesPorCategoria,
  valor_centavos: number,
  payment_method: string,
  /** FormData com o campo `arquivo` (comprovante de pagamento, opcional). */
  comprovante?: FormData | null
): Promise<ActionResult<AlunoComCreditos>> {
  const guard = await assertPodeEditar('vendas')
  if (!guard.ok) return { success: false, error: guard.error }

  const bloqueio = await bloqueioFeature(autoescola_id, 'vendas')
  if (bloqueio) return { success: false, error: bloqueio }

  const total = (quantidades.a ?? 0) + (quantidades.b ?? 0) + (quantidades.c ?? 0) + (quantidades.d ?? 0) + (quantidades.e ?? 0)
  if (total <= 0) return { success: false, error: 'Nenhuma quantidade de crédito informada.' }
  if (!Number.isInteger(valor_centavos) || valor_centavos <= 0) {
    return { success: false, error: 'Informe o valor da venda.' }
  }

  const supabase = createServiceClient()

  const { data: aluno } = await supabase
    .from('students')
    .select('*')
    .eq('id', student_id)
    .eq('autoescola_id', autoescola_id)
    .single()

  if (!aluno) return { success: false, error: 'Aluno não encontrado.' }

  const snapshot: ProdutoSnapshot = {
    nome: 'Ajuste de créditos (venda manual)',
    tipo: 'pacote',
    automatico: false,
    preco_centavos: valor_centavos,
    qtd_cat_a: quantidades.a ?? 0,
    qtd_cat_b: quantidades.b ?? 0,
    qtd_cat_c: quantidades.c ?? 0,
    qtd_cat_d: quantidades.d ?? 0,
    qtd_cat_e: quantidades.e ?? 0,
  }

  const userAct = await getCurrentUsername()
  const vendedorId = await getCurrentUserId()

  // Comprovante (opcional): sobe antes da venda para abortar se o arquivo for inválido
  const arquivo = comprovante?.get('arquivo') ?? null
  let anexo: Awaited<ReturnType<typeof enviarArquivoAnexo>> | null = null
  if (arquivo instanceof File && arquivo.size > 0) {
    anexo = await enviarArquivoAnexo(supabase, autoescola_id, student_id, arquivo)
    if (!anexo.ok) return { success: false, error: anexo.error }
  }

  const { data: pedido, error: pedidoError } = await supabase
    .from('pedidos_loja')
    .insert({
      autoescola_id,
      student_id,
      produto_id: null,
      produto_snapshot: snapshot,
      valor_centavos,
      status: 'aprovado',
      payment_method,
      creditos_liberados: true,
      paid_at: new Date().toISOString(),
      origem: 'manual',
      vendedor_user_id: vendedorId,
    })
    .select()
    .single()

  if (pedidoError || !pedido) {
    if (anexo?.ok) await removerArquivoAnexo(supabase, anexo.anexo.path)
    return { success: false, error: 'Erro ao registrar a venda.' }
  }

  await creditarPedido(supabase, pedido as PedidoLoja, {
    username: userAct,
    label: `Venda manual (${userAct})`,
  })

  if (anexo?.ok) {
    await supabase.from('aluno_anexos').insert({
      autoescola_id,
      student_id,
      pedido_id: pedido.id,
      tipo: 'comprovante',
      ...anexo.anexo,
      enviado_por: userAct,
    })
    // Cita o pedido pelos 8 primeiros caracteres: é assim que o detalhe da venda acha o log
    await supabase.from('activity_logs_painel').insert({
      username: userAct,
      action_type: 'venda',
      description: `Comprovante de pagamento anexado (pedido ${pedido.id.slice(0, 8)}): ${anexo.anexo.nome}`,
      autoescola_id,
    })
  }

  const { data: creditos } = await supabase
    .from('student_credits')
    .select('*')
    .eq('student_id', student_id)
    .eq('autoescola_id', autoescola_id)
    .single()

  return { success: true, data: { ...aluno, creditos: creditos ?? null } as AlunoComCreditos }
}
