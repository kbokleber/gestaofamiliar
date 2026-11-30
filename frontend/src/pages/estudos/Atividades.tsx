import { useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { createPortal } from 'react-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { isAxiosError } from 'axios'
import { ClipboardList, Plus, Pencil, Trash2, Search, ImagePlus, Eye, FileText, X, Megaphone, Presentation, Download } from 'lucide-react'
import api from '../../lib/api'
import FileViewerModal, { type ArquivoVisualizado } from '../../components/FileViewerModal'
import { useAuthStore } from '../../stores/authStore'
import Button from '../../components/Button'
import Modal from '../../components/Modal'
import ConfirmDeleteModal from '../../components/ConfirmDeleteModal'
import { baixarBlob } from '../../utils/baixarArquivo'
import LembreteCelular from './LembreteCelular'
import { formatarCadastro } from './formatarCadastro'

interface Atividade {
  id: number
  aluno_id: number
  aluno_nome: string
  titulo: string
  descricao: string
  disciplina: string | null
  professor: string
  data: string
  prazo_entrega: string | null
  tipo: 'atividade' | 'comunicado'
  autor: string | null
  numero: string | null
  status: 'pendente' | 'concluida' | null
  lido: boolean
  criado_pelo_app?: boolean
  anexos: Anexo[]
  concluida_em: string | null
  created_at?: string | null
}

interface Anexo {
  name: string
  type: string
  size: number
}

interface RemocaoAnexo {
  atividadeId: number
  indice: number
  anexo: Anexo
}

async function excluirAnexo(atividadeId: number, indice: number): Promise<Atividade> {
  const { data } = await api.delete<Atividade>(`/estudos/atividades/${atividadeId}/anexos/${indice}`)
  return { ...data, anexos: data.anexos ?? [] }
}

const TIPO_PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'

interface AlunoOption {
  id: number
  username: string
  first_name: string
  last_name: string
  is_superuser: boolean
  is_active: boolean
  is_child?: boolean
  family_id?: number | null
}

interface FormState {
  tipo: 'atividade' | 'comunicado'
  aluno_id: number
  aluno_ids: number[]
  titulo: string
  descricao: string
  disciplina: string
  professor: string
  data: string
  prazo: string
  autor: string
  numero: string
}

const emptyForm: FormState = {
  tipo: 'atividade',
  aluno_id: 0,
  aluno_ids: [],
  titulo: '',
  descricao: '',
  disciplina: '',
  professor: '',
  data: '',
  prazo: '',
  autor: '',
  numero: '',
}

function semAcento(valor: string) {
  return valor.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
}

function textosData(isoDate: string, prazo?: string) {
  const data = new Date(`${isoDate}T12:00:00`)
  const formatos = [
    isoDate,
    data.toLocaleDateString('pt-BR'),
    data.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' }),
    data.toLocaleDateString('pt-BR', { day: 'numeric', month: 'long' }),
    data.toLocaleDateString('pt-BR', { day: 'numeric', month: 'long', year: 'numeric' }),
    data.toLocaleDateString('pt-BR', { weekday: 'long' }),
    data.toLocaleDateString('pt-BR', { month: 'long' }),
  ]
  if (prazo) {
    const entrega = new Date(prazo)
    formatos.push(
      entrega.toLocaleDateString('pt-BR'),
      entrega.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' }),
      entrega.toLocaleDateString('pt-BR', { day: 'numeric', month: 'long', year: 'numeric' }),
    )
  }
  return formatos
}

function nomeAluno(aluno: AlunoOption) {
  const nome = `${aluno.first_name || ''} ${aluno.last_name || ''}`.trim()
  return nome || aluno.username
}

function formatDia(isoDate: string) {
  const data = new Date(`${isoDate}T12:00:00`)
  const semana = data.toLocaleDateString('pt-BR', { weekday: 'long' })
  const dia = data.getDate()
  const mes = data.toLocaleDateString('pt-BR', { month: 'short' }).replace('.', '')
  return `${semana}, ${dia}/${mes}`
}

function formatPrazoCurto(iso: string) {
  return new Date(iso).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })
}

function formatDataHora(iso: string) {
  return new Date(iso).toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function formatPrazoLongo(iso: string) {
  const data = new Date(iso)
  const dia = data.toLocaleDateString('pt-BR', { day: 'numeric', month: 'long' })
  const hora = data.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
  return `${dia} às ${hora}`
}

function diaDoPrazo(iso: string) {
  const data = new Date(iso)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${data.getFullYear()}-${pad(data.getMonth() + 1)}-${pad(data.getDate())}`
}

function ehComunicado(item: Atividade) {
  return item.tipo === 'comunicado'
}

/** Só comunicados criados pela tela do app (não pela integração) aceitam Editar/Excluir. */
function podeEditarExcluir(item: Atividade, isAdmin: boolean) {
  if (!isAdmin) return false
  if (ehComunicado(item) && !item.criado_pelo_app) return false
  return true
}

function diaDoItem(item: Atividade) {
  if (ehComunicado(item)) return item.data
  return diaDoPrazo(item.prazo_entrega || item.data)
}

function rotuloDia(dia: string, itens: Atividade[]) {
  const texto = formatDia(dia.split('#')[0])
  return itens.every(ehComunicado) ? texto : `Prazo ${texto}`
}

function agruparPorPrazo(itens: Atividade[], maisNovosPrimeiro = false) {
  const montar = (grupo: Atividade[], sufixo = '') => {
    const ordenados = [...grupo].sort((a, b) => {
      const momento = (item: Atividade) => (
        ehComunicado(item)
          ? new Date(`${item.data}T12:00:00`).getTime()
          : new Date(item.prazo_entrega || item.data).getTime()
      )
      const diferenca = maisNovosPrimeiro ? momento(b) - momento(a) : momento(a) - momento(b)
      if (diferenca !== 0) return diferenca
      return maisNovosPrimeiro ? b.id - a.id : a.id - b.id
    })
    const mapa = new Map<string, Atividade[]>()
    for (const item of ordenados) {
      const chave = `${diaDoItem(item)}${sufixo}`
      const lista = mapa.get(chave) ?? []
      lista.push(item)
      mapa.set(chave, lista)
    }
    return Array.from(mapa.entries())
  }
  if (maisNovosPrimeiro) return montar(itens)
  const abertas = itens.filter((item) => item.status !== 'concluida')
  const feitas = itens.filter((item) => item.status === 'concluida')
  return [...montar(abertas), ...montar(feitas, '#concluida')]
}

function CartaoAtividade({
  atividade,
  isAdmin,
  onAbrir,
  onEditar,
  onExcluir,
}: {
  atividade: Atividade
  isAdmin: boolean
  onAbrir: (atividade: Atividade) => void
  onEditar: (atividade: Atividade) => void
  onExcluir: (atividade: Atividade) => void
}) {
  const mostraAcoes = podeEditarExcluir(atividade, isAdmin)
  return (
    <article className="overflow-hidden rounded-2xl border border-gray-200 bg-white shadow-sm">
      <button
        type="button"
        onClick={() => onAbrir(atividade)}
        className="w-full px-4 py-4 text-left active:bg-indigo-50"
      >
        <div className="flex flex-wrap items-center gap-2">
          {ehComunicado(atividade) ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-orange-100 px-2.5 py-1 text-xs font-semibold text-orange-800">
              <Megaphone className="h-3.5 w-3.5" />
              Comunicado
            </span>
          ) : (
            <span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${atividade.status === 'concluida' ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'}`}>
              {atividade.status === 'concluida' ? 'Concluída' : 'Pendente'}
            </span>
          )}
          {atividade.disciplina && (
            <span className="text-sm text-gray-500">{atividade.disciplina}</span>
          )}
        </div>
        <p className="mt-2 text-lg font-semibold leading-snug text-gray-900">{atividade.titulo}</p>
        {!ehComunicado(atividade) && atividade.prazo_entrega && (
          <p className="mt-1 text-base text-gray-700">Prazo: {formatPrazoCurto(atividade.prazo_entrega)}</p>
        )}
        {ehComunicado(atividade) && (atividade.autor || atividade.numero) && (
          <p className="mt-1 text-sm text-gray-600">
            {[atividade.numero ? `nº ${atividade.numero}` : '', atividade.autor].filter(Boolean).join(' · ')}
          </p>
        )}
        {!ehComunicado(atividade) && atividade.status === 'concluida' && atividade.concluida_em && (
          <p className="mt-1 text-sm font-medium text-emerald-800">
            Concluída em {formatDataHora(atividade.concluida_em)}
          </p>
        )}
        {atividade.professor && (
          <p className="mt-0.5 text-sm text-gray-500">{atividade.professor}</p>
        )}
        {atividade.created_at && (
          <p className="mt-1 break-words text-xs text-gray-400">
            {formatarCadastro(atividade.created_at, atividade.tipo)}
          </p>
        )}
      </button>
      {mostraAcoes && (
        <div className="grid grid-cols-2 border-t border-gray-100">
          <button
            type="button"
            onClick={() => onEditar(atividade)}
            className="flex min-h-12 items-center justify-center gap-2 text-base text-blue-700 active:bg-blue-50"
          >
            <Pencil className="h-5 w-5" />
            Editar
          </button>
          <button
            type="button"
            onClick={() => onExcluir(atividade)}
            className="flex min-h-12 items-center justify-center gap-2 border-l border-gray-100 text-base text-red-700 active:bg-red-50"
          >
            <Trash2 className="h-5 w-5" />
            Excluir
          </button>
        </div>
      )}
    </article>
  )
}

function formatarTamanho(bytes: number) {
  if (!bytes) return ''
  const unidades = ['B', 'KB', 'MB']
  let valor = bytes
  let indice = 0
  while (valor >= 1024 && indice < unidades.length - 1) {
    valor /= 1024
    indice += 1
  }
  const texto = valor.toLocaleString('pt-BR', { maximumFractionDigits: indice === 0 ? 0 : 1 })
  return `${texto} ${unidades[indice]}`
}

/** Miniatura de imagem buscada por blob com Bearer (não aponta a URL da API direto). */
function MiniaturaAnexo({
  atividadeId,
  indice,
  nome,
  tipo,
}: {
  atividadeId: number
  indice: number
  nome: string
  tipo: string
}) {
  const [url, setUrl] = useState('')
  const [erro, setErro] = useState(false)

  useEffect(() => {
    let vivo = true
    let endereco = ''
    setErro(false)
    setUrl('')
    ;(async () => {
      try {
        const resposta = await api.get(
          `/estudos/atividades/${atividadeId}/anexos/${indice}/download`,
          { params: { inline: 1 }, responseType: 'blob' },
        )
        endereco = URL.createObjectURL(new Blob([resposta.data], { type: tipo || 'application/octet-stream' }))
        if (vivo) setUrl(endereco)
        else URL.revokeObjectURL(endereco)
      } catch {
        if (vivo) setErro(true)
      }
    })()
    return () => {
      vivo = false
      if (endereco) URL.revokeObjectURL(endereco)
    }
  }, [atividadeId, indice, tipo])

  if (erro) {
    return (
      <div className="flex h-40 items-center justify-center bg-gray-100 text-sm text-gray-500">
        Não foi possível carregar
      </div>
    )
  }
  if (!url) {
    return (
      <div className="flex h-40 items-center justify-center bg-gray-100 text-sm text-gray-500">
        Carregando…
      </div>
    )
  }
  return <img src={url} alt={nome} className="max-h-72 w-full bg-neutral-50 object-contain" />
}

function GaleriaAnexos({
  atividade,
  isAdmin,
  onChange,
  onPedirRemocao,
}: {
  atividade: Atividade
  isAdmin: boolean
  onChange: (atividade: Atividade) => void
  onPedirRemocao?: (alvo: RemocaoAnexo) => void
}) {
  const [enviando, setEnviando] = useState(false)
  const [erro, setErro] = useState('')
  const [aberto, setAberto] = useState<number | null>(null)
  const [urlAberta, setUrlAberta] = useState('')
  const [pdfAberto, setPdfAberto] = useState<ArquivoVisualizado | null>(null)
  const anexos = atividade.anexos ?? []
  const podeGerirAnexos = podeEditarExcluir(atividade, isAdmin)

  const enviar = async (arquivo: File) => {
    const corpo = new FormData()
    corpo.append('file', arquivo)
    setEnviando(true)
    setErro('')
    try {
      const resposta = await api.post<Atividade>(`/estudos/atividades/${atividade.id}/anexos`, corpo, {
        transformRequest: [(dados, headers) => {
          if (typeof headers.delete === 'function') headers.delete('Content-Type')
          else delete headers['Content-Type']
          return dados
        }],
      })
      onChange({ ...resposta.data, anexos: resposta.data.anexos ?? [] })
    } catch (error: any) {
      setErro(error.response?.data?.detail || 'Não foi possível enviar o arquivo.')
    } finally {
      setEnviando(false)
    }
  }

  const remover = async (indice: number, anexo: Anexo) => {
    setErro('')
    if (onPedirRemocao) {
      onPedirRemocao({ atividadeId: atividade.id, indice, anexo })
      return
    }
    try {
      onChange(await excluirAnexo(atividade.id, indice))
    } catch (error: any) {
      setErro(error.response?.data?.detail || 'Não foi possível excluir o anexo.')
    }
  }

  const fechar = () => {
    setUrlAberta((atual) => {
      if (atual.startsWith('blob:')) URL.revokeObjectURL(atual)
      return ''
    })
    setAberto(null)
  }

  const visualizar = async (indice: number) => {
    const anexo = anexos[indice]
    if (!anexo) return
    const imagem = anexo.type.startsWith('image/')
    setErro('')
    if (!imagem) {
      try {
        const resposta = await api.get(
          `/estudos/atividades/${atividade.id}/anexos/${indice}/download`,
          { responseType: 'blob' },
        )
        const tipo = anexo.type || 'application/pdf'
        if (tipo === TIPO_PPTX) {
          baixarBlob(resposta.data, anexo.name, tipo)
        } else {
          setPdfAberto({ blob: new Blob([resposta.data], { type: tipo }), nome: anexo.name, tipo })
        }
      } catch (error: any) {
        setErro(error.response?.data?.detail || 'Não foi possível abrir o arquivo.')
      }
      return
    }
    setAberto(indice)
    setUrlAberta('')
    try {
      const resposta = await api.get(
        `/estudos/atividades/${atividade.id}/anexos/${indice}/download`,
        { params: { inline: 1 }, responseType: 'blob' },
      )
      const endereco = URL.createObjectURL(new Blob([resposta.data], { type: anexo.type || 'application/octet-stream' }))
      setUrlAberta(endereco)
    } catch (error: any) {
      setAberto(null)
      setErro(error.response?.data?.detail || 'Não foi possível abrir o arquivo.')
    }
  }

  return (
    <div className="space-y-3">
      {pdfAberto && createPortal(
        <FileViewerModal arquivo={pdfAberto} onClose={() => setPdfAberto(null)} />,
        document.body,
      )}
      {anexos.length > 0 && (
        <div className="space-y-3">
          {anexos.map((anexo, indice) => {
            const imagem = anexo.type.startsWith('image/')
            const powerpoint = anexo.type === TIPO_PPTX
            const IconeAcao = powerpoint ? Download : Eye
            const textoAcao = imagem ? 'Ver em tela cheia' : powerpoint ? 'Baixar PowerPoint' : 'Abrir PDF'
            return (
              <article key={`${anexo.name}-${indice}`} className="overflow-hidden rounded-xl border border-gray-200 bg-white">
                {imagem ? (
                  <button
                    type="button"
                    onClick={() => visualizar(indice)}
                    className="block w-full active:opacity-90"
                    aria-label={`Abrir ${anexo.name} em tela cheia`}
                  >
                    <MiniaturaAnexo atividadeId={atividade.id} indice={indice} nome={anexo.name} tipo={anexo.type} />
                    <div className="flex items-center gap-2 px-4 py-2 text-left">
                      <ImagePlus className="h-5 w-5 shrink-0 text-indigo-600" />
                      <div className="min-w-0">
                        <p className="truncate text-sm text-gray-800">{anexo.name}</p>
                        {anexo.size > 0 && <p className="text-xs text-gray-500">{formatarTamanho(anexo.size)}</p>}
                      </div>
                    </div>
                  </button>
                ) : (
                  <div className="flex items-center gap-3 px-4 py-4">
                    {powerpoint
                      ? <Presentation className="h-6 w-6 shrink-0 text-orange-700" />
                      : <FileText className="h-6 w-6 shrink-0 text-red-600" />}
                    <div className="min-w-0">
                      <p className="truncate text-base text-gray-800">{anexo.name}</p>
                      {anexo.size > 0 && <p className="text-sm text-gray-500">{formatarTamanho(anexo.size)}</p>}
                    </div>
                  </div>
                )}
                <div className={podeGerirAnexos ? 'grid grid-cols-2 border-t border-gray-100' : 'border-t border-gray-100'}>
                  <button
                    type="button"
                    onClick={() => visualizar(indice)}
                    className="flex min-h-12 items-center justify-center gap-2 text-base text-indigo-700 active:bg-indigo-50"
                  >
                    <IconeAcao className="h-5 w-5" />
                    {textoAcao}
                  </button>
                  {podeGerirAnexos && (
                    <button
                      type="button"
                      onClick={() => remover(indice, anexo)}
                      disabled={!!onPedirRemocao && enviando}
                      className="flex min-h-12 items-center justify-center gap-2 border-l border-gray-100 text-base text-red-700 active:bg-red-50"
                    >
                      <Trash2 className="h-5 w-5" />
                      Remover
                    </button>
                  )}
                </div>
              </article>
            )
          })}
        </div>
      )}
      {podeGerirAnexos && (
        <label className="flex min-h-12 w-full cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed border-gray-300 px-3 text-base text-gray-700">
          <ImagePlus className="h-5 w-5" />
          {enviando ? 'Enviando...' : 'Adicionar imagem, PDF ou PowerPoint'}
          <input
            type="file"
            accept={`image/png,image/jpeg,.png,.jpg,.jpeg,application/pdf,.pdf,${TIPO_PPTX},.pptx`}
            className="hidden"
            disabled={enviando}
            onChange={(evento) => {
              const arquivo = evento.target.files?.[0]
              evento.target.value = ''
              if (arquivo) enviar(arquivo)
            }}
          />
        </label>
      )}
      {erro && <p className="text-sm text-red-700">{erro}</p>}
      {aberto !== null && createPortal(
        <div className="fixed inset-0 z-[80] flex flex-col bg-neutral-900">
          <div className="flex items-center justify-between gap-3 bg-white px-3 py-2">
            <p className="truncate text-base font-medium text-gray-900">{anexos[aberto]?.name}</p>
            <button
              type="button"
              onClick={fechar}
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-gray-600"
              aria-label="Fechar visualização"
            >
              <X className="h-6 w-6" />
            </button>
          </div>
          {!urlAberta && <p className="px-4 py-6 text-center text-sm text-white">Abrindo arquivo...</p>}
          {urlAberta && (
            <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-neutral-800 p-2">
              <img src={urlAberta} alt={anexos[aberto]?.name || 'Imagem'} className="max-h-full max-w-full object-contain" />
            </div>
          )}
        </div>,
        document.body,
      )}
    </div>
  )
}

function toDateTimeLocal(iso: string) {
  const data = new Date(iso)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${data.getFullYear()}-${pad(data.getMonth() + 1)}-${pad(data.getDate())}T${pad(data.getHours())}:${pad(data.getMinutes())}`
}

function limitesDaSemana() {
  const hoje = new Date()
  hoje.setHours(12, 0, 0, 0)
  const inicio = new Date(hoje)
  inicio.setDate(hoje.getDate() - ((hoje.getDay() + 6) % 7))
  const fim = new Date(inicio)
  fim.setDate(inicio.getDate() + 6)
  return { inicio, fim }
}

function naSemanaAtual(dataIso: string) {
  const data = new Date(`${dataIso}T12:00:00`)
  const { inicio, fim } = limitesDaSemana()
  return data >= inicio && data <= fim
}

/** Prévia (antes de salvar) de um arquivo escolhido no formulário. */
function PreviaAnexoForm({ arquivo, onRemover }: { arquivo: File; onRemover: () => void }) {
  const imagem = arquivo.type.startsWith('image/')
  const url = useMemo(() => (imagem ? URL.createObjectURL(arquivo) : ''), [arquivo, imagem])
  useEffect(() => () => { if (url) URL.revokeObjectURL(url) }, [url])
  return (
    <div className="relative overflow-hidden rounded-xl border border-gray-200 bg-white">
      <button
        type="button"
        onClick={onRemover}
        className="absolute right-1.5 top-1.5 z-10 flex h-8 w-8 items-center justify-center rounded-full bg-black/60 text-white"
        aria-label={`Remover ${arquivo.name}`}
      >
        <X className="h-4 w-4" />
      </button>
      {imagem && url ? (
        <img src={url} alt={arquivo.name} className="h-28 w-full object-cover" />
      ) : (
        <div className="flex h-28 items-center justify-center bg-gray-50">
          <FileText className="h-8 w-8 text-red-600" />
        </div>
      )}
      <div className="px-2 py-1">
        <p className="truncate text-xs text-gray-700">{arquivo.name}</p>
        {arquivo.size > 0 && <p className="text-[11px] text-gray-400">{formatarTamanho(arquivo.size)}</p>}
      </div>
    </div>
  )
}

export default function Atividades({ modo = 'atividade' }: { modo?: 'atividade' | 'comunicado' }) {
  const [searchParams] = useSearchParams()
  const telaComunicado = modo === 'comunicado'
  const user = useAuthStore((state) => state.user)
  const isAdmin = !!user?.is_superuser
  const isChild = !!user?.is_child
  const podeMarcarLido = telaComunicado && !isChild
  const queryClient = useQueryClient()
  const [alunoFiltro, setAlunoFiltro] = useState<number | ''>('')
  const [selecionada, setSelecionada] = useState<Atividade | null>(null)
  const [form, setForm] = useState<FormState>(emptyForm)
  const [editando, setEditando] = useState<Atividade | null>(null)
  const [formAberto, setFormAberto] = useState(false)
  const [anexosForm, setAnexosForm] = useState<File[]>([])
  const [erro, setErro] = useState('')
  const [excluindo, setExcluindo] = useState<Atividade | null>(null)
  const [anexoParaRemover, setAnexoParaRemover] = useState<RemocaoAnexo | null>(null)
  const [confirmarConclusao, setConfirmarConclusao] = useState(false)
  const [confirmarReabertura, setConfirmarReabertura] = useState(false)
  const [busca, setBusca] = useState('')
  const recortePedido = searchParams.get('recorte')
  const [recorte, setRecorte] = useState<'todas' | 'pendentes' | 'trinta'>(
    recortePedido === 'trinta' || recortePedido === 'pendentes' ? recortePedido : 'pendentes',
  )
  const [somenteSemana, setSomenteSemana] = useState(searchParams.get('semana') === 'atual')
  const [buscaServidor, setBuscaServidor] = useState('')
  const [mostrarLidas, setMostrarLidas] = useState(false)
  const [extras, setExtras] = useState<Atividade[]>([])
  const [temMaisExtras, setTemMaisExtras] = useState(false)
  const [carregandoExtras, setCarregandoExtras] = useState(false)

  const { data: detalhe } = useQuery<Atividade>({
    queryKey: ['atividade', selecionada?.id],
    queryFn: async () => (await api.get<Atividade>(`/estudos/atividades/${selecionada!.id}`)).data,
    enabled: !!selecionada,
  })

  useEffect(() => {
    if (!telaComunicado) return
    const agendar = window.setTimeout(() => setBuscaServidor(busca.trim()), 300)
    return () => window.clearTimeout(agendar)
  }, [busca, telaComunicado])

  useEffect(() => {
    if (telaComunicado) {
      setSomenteSemana(searchParams.get('semana') === 'atual')
      return
    }
    const pedido = searchParams.get('recorte')
    if (pedido === 'pendentes' || pedido === 'trinta') setRecorte(pedido)
  }, [searchParams, telaComunicado])

  useEffect(() => {
    setExtras([])
    setTemMaisExtras(false)
  }, [modo, alunoFiltro, buscaServidor, mostrarLidas])

  const { data: lista, isError } = useQuery<{ itens: Atividade[], temAnteriores: boolean, temMais: boolean }>({
    queryKey: ['atividades', modo, isAdmin ? alunoFiltro : 'minhas', telaComunicado ? buscaServidor : '', telaComunicado && podeMarcarLido ? mostrarLidas : false],
    queryFn: async () => {
      const response = await api.get<Atividade[]>('/estudos/atividades', {
        params: {
          tipo: modo,
          ...(isAdmin && alunoFiltro ? { aluno_id: alunoFiltro } : {}),
          ...(telaComunicado && buscaServidor ? { q: buscaServidor } : {}),
          ...(telaComunicado && podeMarcarLido && mostrarLidas ? { lidos: 1 } : {}),
        },
      })
      return {
        itens: response.data,
        temAnteriores: response.headers['x-tem-anteriores'] === '1',
        temMais: response.headers['x-tem-mais'] === '1',
      }
    },
    placeholderData: { itens: [], temAnteriores: false, temMais: false },
    retry: false,
  })

  const atividades = lista?.itens ?? []

  const { data: usuarios = [] } = useQuery<AlunoOption[]>({
    queryKey: ['users'],
    queryFn: async () => (await api.get('/users/')).data,
    enabled: isAdmin,
  })

  const filhos = usuarios.filter((aluno) => (
    aluno.is_active
    && aluno.is_child
    && !aluno.is_superuser
    && user?.family_id != null
    && aluno.family_id === user.family_id
  ))

  const agora = new Date()
  const inicioConcluidas = new Date(agora)
  inicioConcluidas.setHours(0, 0, 0, 0)
  inicioConcluidas.setDate(inicioConcluidas.getDate() - 30)

  const concluidaNosUltimos30Dias = (item: Atividade) => {
    if (ehComunicado(item) || item.status !== 'concluida') return false
    const data = item.concluida_em ? new Date(item.concluida_em) : new Date(`${item.data}T12:00:00`)
    return data >= inicioConcluidas
  }

  const totalPendentes = atividades.filter((item) => !ehComunicado(item) && item.status !== 'concluida').length
  const totalConcluidas30Dias = atividades.filter(concluidaNosUltimos30Dias).length

  const visiveis = useMemo(() => {
    if (telaComunicado) return atividades
    const termo = busca.trim().toLowerCase()
    return atividades.filter((item) => {
      if (recorte === 'pendentes' && (ehComunicado(item) || item.status === 'concluida')) return false
      if (recorte === 'trinta' && !concluidaNosUltimos30Dias(item)) return false
      if (!termo) return true
      const texto = semAcento([
        item.titulo,
        item.disciplina,
        item.descricao,
        item.professor,
        item.autor,
        item.numero,
        item.aluno_nome,
        ...textosData(item.data, item.prazo_entrega || undefined),
      ].join(' '))
      return texto.includes(semAcento(termo))
    })
  }, [atividades, busca, recorte, telaComunicado])

  const listaAtual = telaComunicado
    ? (somenteSemana ? atividades.filter((item) => naSemanaAtual(item.data)) : [...atividades, ...extras])
    : visiveis
  const podeCarregarMais = telaComunicado && !somenteSemana && (
    buscaServidor
      ? (extras.length > 0 ? temMaisExtras : !!lista?.temMais)
      : (extras.length > 0 ? temMaisExtras : !!lista?.temAnteriores)
  )
  const podeOcultar = telaComunicado && !somenteSemana && !buscaServidor && extras.length > 0 && !temMaisExtras
  const semana = limitesDaSemana()
  const rotuloSemana = `${semana.inicio.toLocaleDateString('pt-BR')} a ${semana.fim.toLocaleDateString('pt-BR')}`

  const carregarMais = async () => {
    const ultimo = listaAtual[listaAtual.length - 1]
    setCarregandoExtras(true)
    try {
      const resposta = await api.get<Atividade[]>('/estudos/atividades', {
        params: {
          tipo: 'comunicado',
          limite: 20,
          ...(isAdmin && alunoFiltro ? { aluno_id: alunoFiltro } : {}),
          ...(buscaServidor ? { q: buscaServidor } : { anteriores: 1 }),
          ...(podeMarcarLido && mostrarLidas ? { lidos: 1 } : {}),
          ...(ultimo && (buscaServidor || extras.length > 0) ? { antes_de: ultimo.data, antes_id: ultimo.id } : {}),
        },
      })
      setExtras((atual) => [...atual, ...resposta.data])
      setTemMaisExtras(resposta.headers['x-tem-mais'] === '1')
    } finally {
      setCarregandoExtras(false)
    }
  }

  const grupos = useMemo(() => agruparPorPrazo(listaAtual, telaComunicado), [listaAtual, telaComunicado])

  const porFilho = useMemo(() => {
    if (!isAdmin) return []
    const mapa = new Map<number, Atividade[]>()
    for (const item of listaAtual) {
      const lista = mapa.get(item.aluno_id) ?? []
      lista.push(item)
      mapa.set(item.aluno_id, lista)
    }
    if (!busca.trim() && recorte === 'todas') {
      for (const filho of filhos) {
        if (alunoFiltro && filho.id !== alunoFiltro) continue
        if (!mapa.has(filho.id)) mapa.set(filho.id, [])
      }
    }
    return Array.from(mapa.entries())
      .map(([id, itens]) => {
        const cadastro = filhos.find((filho) => filho.id === id)
        const nome = itens[0]?.aluno_nome || (cadastro ? nomeAluno(cadastro) : 'Filho')
        return {
          id,
          nome,
          total: itens.length,
          pendentes: itens.filter((item) => !ehComunicado(item) && item.status !== 'concluida').length,
          dias: agruparPorPrazo(itens, telaComunicado),
        }
      })
      .sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'))
  }, [isAdmin, listaAtual, filhos, busca, recorte, alunoFiltro, telaComunicado])

  const salvar = useMutation({
    mutationFn: async () => {
      const comunicado = form.tipo === 'comunicado'
      const payload = {
        tipo: form.tipo,
        aluno_id: editando || !comunicado ? form.aluno_id : undefined,
        aluno_ids: !editando && comunicado ? form.aluno_ids : undefined,
        titulo: form.titulo.trim(),
        descricao: form.descricao.trim(),
        disciplina: comunicado ? null : form.disciplina.trim(),
        professor: comunicado ? '' : form.professor.trim(),
        data: form.data,
        prazo_entrega: comunicado ? null : new Date(form.prazo).toISOString(),
        autor: comunicado ? form.autor.trim() || null : null,
        numero: comunicado ? form.numero.trim() || null : null,
      }
      if (editando) {
        await api.put(`/estudos/atividades/${editando.id}`, payload)
      } else if (anexosForm.length > 0) {
        // Comunicado/atividade com anexos: envia tudo no mesmo POST multipart.
        const corpo = new FormData()
        corpo.append('payload', JSON.stringify(payload))
        anexosForm.forEach((arquivo) => corpo.append('files', arquivo))
        await api.post('/estudos/atividades', corpo, {
          transformRequest: [(dados, headers) => {
            if (typeof headers.delete === 'function') headers.delete('Content-Type')
            else delete headers['Content-Type']
            return dados
          }],
        })
      } else {
        await api.post('/estudos/atividades', payload)
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['atividades'] })
      setFormAberto(false)
      setEditando(null)
      setForm(emptyForm)
      setAnexosForm([])
      setErro('')
    },
    onError: (error: any) => {
      setErro(error.response?.data?.detail || 'Não foi possível salvar a atividade.')
    },
  })

  const concluir = useMutation({
    mutationFn: async (id: number) => {
      const response = await api.post<Atividade>(`/estudos/atividades/${id}/concluir`)
      return response.data
    },
    onSuccess: (atividade) => {
      queryClient.setQueryData(['atividade', atividade.id], atividade)
      queryClient.invalidateQueries({ queryKey: ['atividades'] })
      setConfirmarConclusao(false)
      setSelecionada(null)
    },
  })

  const reabrir = useMutation({
    mutationFn: async (id: number) => {
      const response = await api.post<Atividade>(`/estudos/atividades/${id}/reabrir`)
      return response.data
    },
    onSuccess: (atividade) => {
      queryClient.invalidateQueries({ queryKey: ['atividades'] })
      setSelecionada(atividade)
      setConfirmarReabertura(false)
    },
  })

  const excluir = useMutation({
    mutationFn: async (id: number) => {
      await api.delete(`/estudos/atividades/${id}`)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['atividades'] })
      setExcluindo(null)
      setSelecionada(null)
    },
  })

  const toggleLido = useMutation({
    mutationFn: async (atividade: Atividade) => {
      if (atividade.lido) {
        await api.delete(`/estudos/atividades/${atividade.id}/lido`)
      } else {
        await api.post(`/estudos/atividades/${atividade.id}/lido`)
      }
      return { id: atividade.id, lido: !atividade.lido }
    },
    onSuccess: ({ id, lido }) => {
      // Sem "Lidas": some ao marcar. Com "Lidas": some ao desmarcar.
      setExtras((atual) => atual
        .map((item) => (item.id === id ? { ...item, lido } : item))
        .filter((item) => {
          if (buscaServidor) return true
          return mostrarLidas ? item.lido : !item.lido
        }))
      queryClient.setQueryData<Atividade>(['atividade', id], (anterior) =>
        anterior ? { ...anterior, lido } : anterior)
      if (lido || (mostrarLidas && !lido)) {
        setSelecionada(null)
      } else if (selecionada?.id === id) {
        setSelecionada({ ...selecionada, lido })
      }
      queryClient.invalidateQueries({ queryKey: ['atividades'] })
    },
  })

  const abrirNova = () => {
    setEditando(null)
    setForm({ ...emptyForm, tipo: modo })
    setAnexosForm([])
    setErro('')
    setFormAberto(true)
  }

  const abrirEdicao = (atividade: Atividade) => {
    if (!podeEditarExcluir(atividade, isAdmin)) return
    setEditando(atividade)
    setForm({
      tipo: atividade.tipo || 'atividade',
      aluno_id: atividade.aluno_id,
      aluno_ids: [atividade.aluno_id],
      titulo: atividade.titulo,
      descricao: atividade.descricao,
      disciplina: atividade.disciplina || '',
      professor: atividade.professor,
      data: atividade.data,
      prazo: atividade.prazo_entrega ? toDateTimeLocal(atividade.prazo_entrega) : '',
      autor: atividade.autor || '',
      numero: atividade.numero || '',
    })
    setAnexosForm([])
    setErro('')
    setSelecionada(null)
    setFormAberto(true)
  }

  const enviar = () => {
    const comunicado = form.tipo === 'comunicado'
    const temFilho = comunicado ? form.aluno_ids.length > 0 : !!form.aluno_id
    if (!temFilho || !form.titulo.trim() || !form.data || (!comunicado && !form.prazo)) {
      setErro(comunicado ? 'Preencha ao menos um filho, o título e a data.' : 'Preencha filho, título, data e prazo de entrega.')
      return
    }
    salvar.mutate()
  }

  const atividadeAberta = selecionada && detalhe?.id === selecionada.id ? detalhe : selecionada
  const atualizarAnexos = (atividade: Atividade) => {
    setSelecionada(atividade)
    queryClient.setQueryData(['atividade', atividade.id], atividade)
  }

  const removerAnexo = useMutation({
    mutationFn: async ({ atividadeId, indice, anexo }: RemocaoAnexo) => {
      const atividadeAtual = queryClient.getQueryData<Atividade>(['atividade', atividadeId]) ?? atividadeAberta
      const atual = atividadeAtual?.anexos?.[indice]
      if (atividadeAtual?.id !== atividadeId || !atual
        || atual.name !== anexo.name || atual.type !== anexo.type || atual.size !== anexo.size) {
        throw new Error('Os anexos da atividade mudaram. Feche este aviso e selecione o anexo novamente.')
      }
      return excluirAnexo(atividadeId, indice)
    },
    onSuccess: (atividade) => {
      atualizarAnexos(atividade)
      setAnexoParaRemover(null)
    },
  })

  const pedirRemocaoAnexo = (alvo: RemocaoAnexo) => {
    removerAnexo.reset()
    setAnexoParaRemover(alvo)
  }

  const falhaRemocao = removerAnexo.error
  const detalheRemocao = isAxiosError(falhaRemocao) ? falhaRemocao.response?.data?.detail : falhaRemocao?.message
  const mensagemFalhaRemocao = typeof detalheRemocao === 'string' ? detalheRemocao : 'Não foi possível excluir o anexo.'

  const campo = 'mt-1 w-full rounded-xl border border-gray-300 px-3 py-3 text-base'

  return (
    <div className="mx-auto w-full max-w-lg lg:max-w-3xl">
      <div className="mb-4 flex flex-col gap-3">
        <h1 className="flex items-center gap-2 text-xl font-bold text-gray-900 sm:text-2xl">
          {telaComunicado
            ? <Megaphone className="h-7 w-7 shrink-0 text-orange-600" />
            : <ClipboardList className="h-7 w-7 shrink-0 text-indigo-600" />}
          {telaComunicado ? 'Comunicados' : 'Atividades'}
        </h1>
        {telaComunicado && somenteSemana && (
          <p className="text-sm text-gray-600">
            Semana de {rotuloSemana}.{' '}
            <button type="button" onClick={() => setSomenteSemana(false)} className="font-medium text-orange-700 underline">
              Ver os recentes
            </button>
          </p>
        )}
        {isAdmin && (
          <div className="flex flex-col gap-2 sm:flex-row">
            <select
              value={alunoFiltro}
              onChange={(event) => setAlunoFiltro(event.target.value ? Number(event.target.value) : '')}
              className={campo}
              aria-label="Filtrar por filho"
            >
              <option value="">Todos os filhos</option>
              {filhos.map((aluno) => (
                <option key={aluno.id} value={aluno.id}>{nomeAluno(aluno)}</option>
              ))}
            </select>
            <Button onClick={abrirNova} className="flex min-h-12 w-full items-center justify-center gap-2 text-base sm:w-auto">
              <Plus className="h-5 w-5" />
              {telaComunicado ? 'Novo comunicado' : 'Nova atividade'}
            </Button>
          </div>
        )}
      </div>

      {!telaComunicado && <LembreteCelular />}

      {!telaComunicado && (
      <div className="mb-3 grid grid-cols-2 gap-3">
        <button
          type="button"
          onClick={() => setRecorte('pendentes')}
          className={`rounded-2xl border px-4 py-3 text-left shadow-sm active:scale-[0.98] ${recorte === 'pendentes' ? 'border-amber-400 bg-amber-50' : 'border-gray-200 bg-white'}`}
          aria-pressed={recorte === 'pendentes'}
        >
          <p className="text-3xl font-bold text-amber-700">{totalPendentes}</p>
          <p className="mt-1 text-sm font-medium leading-tight text-gray-700">Pendentes</p>
        </button>
        <button
          type="button"
          onClick={() => setRecorte('trinta')}
          className={`rounded-2xl border px-4 py-3 text-left shadow-sm active:scale-[0.98] ${recorte === 'trinta' ? 'border-emerald-400 bg-emerald-50' : 'border-gray-200 bg-white'}`}
          aria-pressed={recorte === 'trinta'}
        >
          <p className="text-3xl font-bold text-emerald-700">{totalConcluidas30Dias}</p>
          <p className="mt-1 text-sm font-medium leading-tight text-gray-700">Concluídas em 30 dias</p>
        </button>
      </div>
      )}

      <div className={`mb-4 ${telaComunicado && podeMarcarLido ? 'flex flex-col gap-3 sm:flex-row sm:items-center' : ''}`}>
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-5 w-5 -translate-y-1/2 text-gray-400" />
          <input
            value={busca}
            onChange={(event) => setBusca(event.target.value)}
            placeholder={telaComunicado ? 'Buscar também nos anteriores' : 'Data, matéria ou descrição'}
            aria-label="Pesquisar tarefas"
            className="w-full rounded-xl border border-gray-300 py-3 pl-10 pr-3 text-base"
          />
        </div>
        {telaComunicado && podeMarcarLido && (
          <label className="flex min-h-12 shrink-0 cursor-pointer items-center gap-2 rounded-xl border border-gray-300 px-3 text-base text-gray-800">
            <input
              type="checkbox"
              className="h-5 w-5"
              checked={mostrarLidas}
              onChange={(event) => setMostrarLidas(event.target.checked)}
            />
            Lidas
          </label>
        )}
      </div>

      {isError && (
        <p className="mb-4 text-sm text-red-700">Não foi possível carregar {telaComunicado ? 'os comunicados' : 'as atividades'}.</p>
      )}

      {!isError && listaAtual.length === 0 && (
        <p className="text-gray-600">
          {telaComunicado && mostrarLidas
            ? 'Nenhum comunicado lido neste período.'
            : telaComunicado && buscaServidor
            ? 'Nenhum comunicado encontrado.'
            : telaComunicado && lista?.temAnteriores
              ? 'Nenhum comunicado das últimas duas semanas.'
              : telaComunicado
                ? 'Nenhum comunicado por aqui.'
                : busca.trim()
                  ? 'Nenhuma tarefa encontrada.'
                  : 'Nenhuma atividade por aqui.'}
        </p>
      )}

      {isAdmin && (
        <div className="space-y-5">
          {porFilho.map((filho) => (
            <section key={filho.id} className="overflow-hidden rounded-2xl border border-indigo-100">
              <header className="bg-indigo-50 px-4 py-3">
                <h2 className="text-lg font-bold text-indigo-950">{filho.nome}</h2>
                <p className="text-sm text-indigo-800">
                  {telaComunicado
                    ? `${filho.total} ${filho.total === 1 ? 'comunicado' : 'comunicados'}`
                    : recorte === 'trinta'
                      ? `${filho.total} ${filho.total === 1 ? 'concluída' : 'concluídas'} em 30 dias`
                      : `${filho.pendentes} ${filho.pendentes === 1 ? 'pendente' : 'pendentes'}${filho.dias.length === 0 ? ' · nenhuma tarefa' : ''}`}
                </p>
              </header>
              <div className="space-y-4 bg-gray-50 px-3 py-3">
                {filho.dias.length === 0 && (
                  <p className="text-sm text-gray-600">
                    {telaComunicado ? 'Nenhum comunicado recente deste filho.' : 'Nenhuma tarefa deste filho.'}
                  </p>
                )}
                {filho.dias.map(([dia, itens]) => (
                  <div key={dia}>
                    <h3 className="mb-2 text-sm font-semibold uppercase tracking-wide text-gray-500">
                      {rotuloDia(dia, itens)}
                    </h3>
                    <div className="space-y-2">
                      {itens.map((atividade) => (
                        <CartaoAtividade
                          key={atividade.id}
                          atividade={atividade}
                          isAdmin={isAdmin}
                          onAbrir={setSelecionada}
                          onEditar={abrirEdicao}
                          onExcluir={setExcluindo}
                        />
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}

      {!isAdmin && (
      <div className="space-y-6">
        {grupos.map(([dia, itens]) => (
          <section key={dia}>
            <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-gray-500">
              {rotuloDia(dia, itens)}
            </h2>
            <div className="space-y-2">
              {itens.map((atividade) => (
                <CartaoAtividade
                  key={atividade.id}
                  atividade={atividade}
                  isAdmin={false}
                  onAbrir={setSelecionada}
                  onEditar={abrirEdicao}
                  onExcluir={setExcluindo}
                />
              ))}
            </div>
          </section>
        ))}
      </div>
      )}

      {telaComunicado && (podeCarregarMais || podeOcultar) && (
        <button
          type="button"
          onClick={() => {
            if (!buscaServidor && extras.length > 0 && !temMaisExtras) {
              setExtras([])
              setTemMaisExtras(false)
              return
            }
            carregarMais()
          }}
          disabled={carregandoExtras}
          className="mt-4 flex min-h-12 w-full items-center justify-center rounded-xl border border-orange-200 bg-white text-base font-medium text-orange-800 active:bg-orange-50 disabled:opacity-60"
        >
          {carregandoExtras
            ? 'Carregando...'
            : buscaServidor
              ? 'Mostrar mais resultados'
              : extras.length === 0
                ? 'Mostrar anteriores'
                : temMaisExtras
                  ? 'Mostrar mais anteriores'
                  : 'Ocultar anteriores'}
        </button>
      )}

      <Modal isOpen={!!selecionada && !confirmarConclusao && !confirmarReabertura && !anexoParaRemover} onClose={() => setSelecionada(null)} title={atividadeAberta && ehComunicado(atividadeAberta) ? 'Comunicado' : 'Atividade'}>
        {atividadeAberta && (
          <div className="space-y-4 text-left">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div>
                <h3 className="text-lg font-semibold text-gray-900">{atividadeAberta.titulo}</h3>
                <p className="text-sm text-gray-500">Data: {new Date(`${atividadeAberta.data}T12:00:00`).toLocaleDateString('pt-BR')}</p>
                {atividadeAberta.created_at && (
                  <p className="break-words text-xs text-gray-400">
                    {formatarCadastro(atividadeAberta.created_at, atividadeAberta.tipo)}
                  </p>
                )}
                {!ehComunicado(atividadeAberta) && (
                  <p className="mt-2 text-sm text-gray-700">
                    {atividadeAberta.prazo_entrega ? `Prazo: ${formatPrazoCurto(atividadeAberta.prazo_entrega)}` : ''}
                    {atividadeAberta.disciplina ? ` · ${atividadeAberta.disciplina}` : ''}
                    {atividadeAberta.professor ? ` · ${atividadeAberta.professor}` : ''}
                  </p>
                )}
                {ehComunicado(atividadeAberta) && (atividadeAberta.autor || atividadeAberta.numero) && (
                  <p className="mt-2 text-sm text-orange-800">
                    {[atividadeAberta.numero ? `nº ${atividadeAberta.numero}` : '', atividadeAberta.autor].filter(Boolean).join(' · ')}
                  </p>
                )}
                {isAdmin && <p className="mt-1 text-sm text-indigo-700">{atividadeAberta.aluno_nome}</p>}
                {!ehComunicado(atividadeAberta) && (
                  <p className={`mt-2 text-sm font-medium ${atividadeAberta.status === 'concluida' ? 'text-emerald-800' : 'text-amber-800'}`}>
                    {atividadeAberta.status === 'concluida'
                      ? `Concluída em ${atividadeAberta.concluida_em ? formatDataHora(atividadeAberta.concluida_em) : 'data não registrada'}`
                      : 'Pendente'}
                  </p>
                )}
              </div>
              {!ehComunicado(atividadeAberta) && atividadeAberta.prazo_entrega && (
              <div className="rounded-lg border border-indigo-200 px-3 py-2 text-sm text-indigo-800">
                <p className="text-xs uppercase tracking-wide">Prazo de entrega</p>
                <p className="font-medium">{formatPrazoLongo(atividadeAberta.prazo_entrega)}</p>
              </div>
              )}
            </div>
            <p className="whitespace-pre-wrap text-base leading-relaxed text-gray-800">{atividadeAberta.descricao || 'Sem descrição.'}</p>
            <GaleriaAnexos
              atividade={atividadeAberta}
              isAdmin={isAdmin}
              onChange={atualizarAnexos}
              onPedirRemocao={telaComunicado ? undefined : pedirRemocaoAnexo}
            />
            {podeMarcarLido && ehComunicado(atividadeAberta) && (
              <Button
                variant={atividadeAberta.lido ? 'outline' : 'primary'}
                onClick={() => toggleLido.mutate(atividadeAberta)}
                disabled={toggleLido.isPending}
                className="min-h-12 w-full text-base"
              >
                {atividadeAberta.lido ? 'Marcar como não lido' : 'Marcar como lido'}
              </Button>
            )}
            {!isAdmin && !ehComunicado(atividadeAberta) && atividadeAberta.status !== 'concluida' && (
              <Button onClick={() => setConfirmarConclusao(true)} className="min-h-12 w-full text-base">
                Marcar como concluída
              </Button>
            )}
            {isAdmin && !ehComunicado(atividadeAberta) && atividadeAberta.status === 'concluida' && (
              <Button variant="outline" onClick={() => setConfirmarReabertura(true)} className="min-h-12 w-full text-base">
                Voltar para pendente
              </Button>
            )}
          </div>
        )}
      </Modal>

      <ConfirmDeleteModal
        isOpen={!!anexoParaRemover}
        onClose={() => { if (!removerAnexo.isPending) setAnexoParaRemover(null) }}
        title="Remover anexo"
        message={anexoParaRemover && (
          <>
            <span className="break-words">Remover o anexo “{anexoParaRemover.anexo.name}”?</span>
            {falhaRemocao && <span role="alert" className="mt-2 block text-sm text-red-700">{mensagemFalhaRemocao}</span>}
          </>
        )}
        warningText="Esta ação não pode ser desfeita."
        confirmLabel="Remover"
        onConfirm={() => { if (anexoParaRemover && !removerAnexo.isPending) removerAnexo.mutate(anexoParaRemover) }}
        isLoading={removerAnexo.isPending}
      />

      <Modal
        isOpen={confirmarConclusao && !!selecionada}
        onClose={() => setConfirmarConclusao(false)}
        title="Concluir atividade"
      >
        {selecionada && (
          <div className="space-y-4 text-left">
            <p className="text-gray-700">
              Confirmar que "{selecionada.titulo}" está concluída? Só um administrador pode deixar ela pendente de novo.
            </p>
            <div className="flex flex-col gap-2">
              <Button onClick={() => concluir.mutate(selecionada.id)} disabled={concluir.isPending} className="min-h-12 w-full text-base">
                {concluir.isPending ? 'Salvando...' : 'Confirmar'}
              </Button>
              <Button variant="outline" onClick={() => setConfirmarConclusao(false)} className="min-h-12 w-full text-base">
                Cancelar
              </Button>
            </div>
          </div>
        )}
      </Modal>

      <Modal
        isOpen={confirmarReabertura && !!selecionada}
        onClose={() => setConfirmarReabertura(false)}
        title="Voltar para pendente"
      >
        {selecionada && (
          <div className="space-y-4 text-left">
            <p className="text-gray-700">
              Deixar "{selecionada.titulo}" pendente de novo? O filho volta a ver essa tarefa em aberto.
            </p>
            <div className="flex flex-col gap-2">
              <Button onClick={() => reabrir.mutate(selecionada.id)} disabled={reabrir.isPending} className="min-h-12 w-full text-base">
                {reabrir.isPending ? 'Salvando...' : 'Confirmar'}
              </Button>
              <Button variant="outline" onClick={() => setConfirmarReabertura(false)} className="min-h-12 w-full text-base">
                Cancelar
              </Button>
            </div>
          </div>
        )}
      </Modal>

      <Modal
        isOpen={formAberto}
        onClose={() => setFormAberto(false)}
        title={editando
          ? (form.tipo === 'comunicado' ? 'Editar comunicado' : 'Editar atividade')
          : (form.tipo === 'comunicado' ? 'Novo comunicado' : 'Nova atividade')}
      >
        <div className="space-y-3 text-left">
          {form.tipo === 'comunicado' && !editando ? (
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium text-gray-700">Filhos</legend>
              {filhos.map((aluno) => (
                <label key={aluno.id} className="flex min-h-11 items-center gap-2 text-base text-gray-800">
                  <input
                    type="checkbox"
                    checked={form.aluno_ids.includes(aluno.id)}
                    onChange={() => {
                      const marcado = form.aluno_ids.includes(aluno.id)
                      setForm({
                        ...form,
                        aluno_ids: marcado
                          ? form.aluno_ids.filter((id) => id !== aluno.id)
                          : [...form.aluno_ids, aluno.id],
                      })
                    }}
                  />
                  {nomeAluno(aluno)}
                </label>
              ))}
            </fieldset>
          ) : (
            <label className="block text-sm font-medium text-gray-700">
              Filho
              <select
                value={form.aluno_id || ''}
                onChange={(event) => setForm({ ...form, aluno_id: Number(event.target.value) })}
                className={campo}
              >
                <option value="">Selecione</option>
                {filhos.map((aluno) => (
                  <option key={aluno.id} value={aluno.id}>{nomeAluno(aluno)}</option>
                ))}
              </select>
            </label>
          )}
          <label className="block text-sm font-medium text-gray-700">
            Título
            <input
              value={form.titulo}
              onChange={(event) => setForm({ ...form, titulo: event.target.value })}
              className={campo}
            />
          </label>
          <label className="block text-sm font-medium text-gray-700">
            Descrição
            <textarea
              value={form.descricao}
              onChange={(event) => setForm({ ...form, descricao: event.target.value })}
              rows={3}
              className={campo}
            />
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            {form.tipo === 'comunicado' ? (
              <>
                <label className="block text-sm font-medium text-gray-700">
                  Autor
                  <input
                    value={form.autor}
                    onChange={(event) => setForm({ ...form, autor: event.target.value })}
                    placeholder="Secretaria CAdG"
                    className={campo}
                  />
                </label>
                <label className="block text-sm font-medium text-gray-700">
                  Número
                  <input
                    value={form.numero}
                    onChange={(event) => setForm({ ...form, numero: event.target.value })}
                    placeholder="2626"
                    className={campo}
                  />
                </label>
              </>
            ) : (
              <>
                <label className="block text-sm font-medium text-gray-700">
                  Disciplina
                  <input
                    value={form.disciplina}
                    onChange={(event) => setForm({ ...form, disciplina: event.target.value })}
                    className={campo}
                  />
                </label>
                <label className="block text-sm font-medium text-gray-700">
                  Professor
                  <input
                    value={form.professor}
                    onChange={(event) => setForm({ ...form, professor: event.target.value })}
                    className={campo}
                  />
                </label>
              </>
            )}
            <label className="block text-sm font-medium text-gray-700">
              Data
              <input
                type="date"
                value={form.data}
                onChange={(event) => setForm({ ...form, data: event.target.value })}
                className={campo}
              />
            </label>
            {form.tipo !== 'comunicado' && (
              <label className="block text-sm font-medium text-gray-700">
                Prazo de entrega
                <input
                  type="datetime-local"
                  value={form.prazo}
                  onChange={(event) => setForm({ ...form, prazo: event.target.value })}
                  className={campo}
                />
              </label>
            )}
          </div>
          {!editando && (
            <div className="space-y-2">
              <p className="text-sm font-medium text-gray-700">Anexos (imagens ou PDFs)</p>
              {anexosForm.length > 0 && (
                <div className="grid grid-cols-3 gap-2">
                  {anexosForm.map((arquivo, indice) => (
                    <PreviaAnexoForm
                      key={`${arquivo.name}-${arquivo.size}-${indice}`}
                      arquivo={arquivo}
                      onRemover={() => setAnexosForm((atual) => atual.filter((_, i) => i !== indice))}
                    />
                  ))}
                </div>
              )}
              <label className="flex min-h-12 w-full cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed border-gray-300 px-3 text-base text-gray-700">
                <ImagePlus className="h-5 w-5" />
                Adicionar imagens ou PDFs
                <input
                  type="file"
                  multiple
                  accept="image/png,image/jpeg,.png,.jpg,.jpeg,application/pdf,.pdf"
                  className="hidden"
                  onChange={(evento) => {
                    const novos = Array.from(evento.target.files ?? [])
                    evento.target.value = ''
                    if (novos.length) setAnexosForm((atual) => [...atual, ...novos].slice(0, 10))
                  }}
                />
              </label>
              {anexosForm.length >= 10 && (
                <p className="text-xs text-gray-500">Máximo de 10 arquivos.</p>
              )}
            </div>
          )}
          {erro && <p className="text-sm text-red-700">{erro}</p>}
          <div className="flex flex-col gap-2 pt-2">
            <Button onClick={enviar} disabled={salvar.isPending} className="min-h-12 w-full text-base">
              {salvar.isPending ? 'Salvando...' : 'Salvar'}
            </Button>
            <Button variant="outline" onClick={() => setFormAberto(false)} className="min-h-12 w-full text-base">
              Cancelar
            </Button>
          </div>
        </div>
      </Modal>

      <ConfirmDeleteModal
        isOpen={!!excluindo}
        onClose={() => setExcluindo(null)}
        message={excluindo ? `Excluir ${ehComunicado(excluindo) ? 'o comunicado' : 'a atividade'} "${excluindo.titulo}"?` : ''}
        onConfirm={() => excluindo && excluir.mutate(excluindo.id)}
        isLoading={excluir.isPending}
      />
    </div>
  )
}
