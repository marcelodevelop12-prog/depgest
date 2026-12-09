import { useEffect, useState } from 'react'
import { ShoppingCart, Package, Clock, CheckCircle, AlertTriangle, TrendingUp, Users, Wallet } from 'lucide-react'
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, Cell } from 'recharts'
import { dataLocal, formatCurrency, formatDate, formatDateTime, statusLabel } from '../lib/utils'
import { useNavigate } from 'react-router-dom'

interface ContaPendente {
  id: number
  tipo: 'pagar' | 'receber'
  descricao: string
  valor: number
  vencimento: string | null
}

interface ContaComAlerta extends ContaPendente {
  vencimento: string
  dias: number
}

interface DashData {
  totalVendasHoje: number
  pedidosHoje: number
  pedidosAbertos: number
  pedidosEntregues: number
  totalFiado: number
  contasAPagar: number
  contasAReceber: number
  saldoCaixa: number
  vendasSemana: { data: string; total: number }[]
  ultimosPedidos: any[]
  alertas: { estoqueMinimo: any[]; contasVencer: ContaComAlerta[] }
}

function alertasDeVencimento(contas: ContaPendente[], hoje: string): ContaComAlerta[] {
  const diaAtual = Date.parse(hoje)
  return contas.flatMap(conta => {
    if (!conta.vencimento) return []
    // As datas do Financeiro não têm horário. A diferença em dias civis independe do fuso.
    const dias = (Date.parse(conta.vencimento) - diaAtual) / 86_400_000
    if (!Number.isInteger(dias) || dias > 3) return []
    return [{ ...conta, vencimento: conta.vencimento, dias }]
  })
}

function resumoItens(itens: any): string {
  try {
    const arr = typeof itens === 'string' ? JSON.parse(itens) : itens
    if (!Array.isArray(arr)) return ''
    return arr
      .filter((i: any) => i && i.nome)
      .map((i: any) => `${i.quantidade}x ${i.nome}`)
      .join(', ')
  } catch {
    return ''
  }
}

export default function Dashboard() {
  const navigate = useNavigate()
  const [data, setData] = useState<DashData | null>(null)
  const [loading, setLoading] = useState(true)
  const [erro, setErro] = useState(false)
  const [diasVendas, setDiasVendas] = useState(7)

  useEffect(() => {
    loadData()
    const interval = setInterval(loadData, 30000)
    return () => clearInterval(interval)
  }, [diasVendas])

  async function loadData() {
    if (!window.api) {
      // Dados mock para dev
      setData(mockData)
      setLoading(false)
      return
    }

    try {
      const agora = new Date()
      const hoje = dataLocal(agora)
      const inicioPeriodo = new Date(agora)
      inicioPeriodo.setDate(agora.getDate() - (diasVendas - 1))
      const [pedidos, vendas, estoque, caixa, clientes, contas] = await Promise.all([
        window.api.pedidos.list({ data: hoje }),
        window.api.relatorios.vendas({ inicio: dataLocal(inicioPeriodo), fim: hoje }),
        window.api.estoque.alertas(),
        window.api.caixa.getResumo(),
        window.api.clientes.list({ com_fiado: true }),
        window.api.financeiro.listContas({ pago: false }),
      ])

      const abertos = pedidos.filter((p: any) => ['novo', 'separando', 'a_caminho'].includes(p.status))
      const entregues = pedidos.filter((p: any) => p.status === 'entregue')
      const totalHoje = pedidos.filter((p: any) => p.status !== 'cancelado').reduce((s: number, p: any) => s + p.total, 0)
      const totalFiado = clientes.reduce((s: number, c: any) => s + (c.saldo_fiado || 0), 0)

      const somarContas = (tipo: 'pagar' | 'receber') => contas
        .filter((conta: { tipo: string }) => conta.tipo === tipo)
        .reduce((total: number, conta: { valor: number }) => total + Math.round(conta.valor * 100), 0) / 100

      // Monta o período completo, preenchendo com 0 os dias sem venda
      const porDia: Record<string, number> = {}
      for (const d of vendas?.totalPorDia || []) porDia[String(d.data)] = d.total || 0
      const vendasSemana = Array.from({ length: diasVendas }, (_, i) => {
        const dt = new Date(inicioPeriodo)
        dt.setDate(inicioPeriodo.getDate() + i)
        const iso = dataLocal(dt)
        const [, m, dia] = iso.split('-')
        return { data: `${dia}/${m}`, total: porDia[iso] || 0 }
      })

      setErro(false)
      setData({
        contasAPagar: somarContas('pagar'),
        contasAReceber: somarContas('receber'),
        totalVendasHoje: totalHoje,
        pedidosHoje: pedidos.length,
        pedidosAbertos: abertos.length,
        pedidosEntregues: entregues.length,
        totalFiado,
        saldoCaixa: caixa?.saldo_esperado || 0,
        vendasSemana,
        ultimosPedidos: pedidos.slice(0, 8).map((p: any) => ({ ...p, itens_resumo: resumoItens(p.itens) })),
        alertas: { estoqueMinimo: estoque, contasVencer: alertasDeVencimento(contas, hoje) },
      })
    } catch {
      setErro(true)
    } finally {
      setLoading(false)
    }
  }

  if (loading) return <PageLoading />

  if (erro || !data) return (
    <div className="h-full flex flex-col items-center justify-center gap-3">
      <p>Não foi possível carregar os dados da loja.</p>
      <button type="button" onClick={loadData} className="text-amber-400">Tentar novamente</button>
    </div>
  )
  const d = data

  return (
    <div className="h-full flex flex-col overflow-hidden">
      <div className="flex-shrink-0 px-6 pt-5 pb-4" style={{ borderBottom: '1px solid var(--border)' }}>
        <h1 className="text-xl font-bold">Dashboard</h1>
        <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
          {new Date().toLocaleDateString('pt-BR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}
        </p>
      </div>

      <div className="flex-1 overflow-y-auto scroll-area p-6 space-y-6">
        {/* Cards métricas */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <MetricCard icon={TrendingUp} label="Vendas Hoje" value={formatCurrency(d.totalVendasHoje)} color="#22C55E" onClick={() => navigate('/relatorios')} />
          <MetricCard icon={ShoppingCart} label="Pedidos Hoje" value={String(d.pedidosHoje)} color="#3B82F6" onClick={() => navigate('/pedidos')} />
          <MetricCard icon={Clock} label="Em Aberto" value={String(d.pedidosAbertos)} color="#F5A623" onClick={() => navigate('/pedidos')} />
          <MetricCard icon={CheckCircle} label="Entregues" value={String(d.pedidosEntregues)} color="#22C55E" />
          <MetricCard icon={Users} label="Total Fiado" value={formatCurrency(d.totalFiado)} color="#EF4444" onClick={() => navigate('/clientes')} />
          <MetricCard icon={Wallet} label="Saldo Caixa" value={formatCurrency(d.saldoCaixa)} color="#A855F7" onClick={() => navigate('/caixa')} />
          <MetricCard icon={Wallet} label="Contas a pagar" value={formatCurrency(d.contasAPagar)} color="#EF4444" onClick={() => navigate('/financeiro')} />
          <MetricCard icon={Wallet} label="Contas a receber" value={formatCurrency(d.contasAReceber)} color="#22C55E" onClick={() => navigate('/financeiro?aba=receber')} />
        </div>

        <div className="grid grid-cols-3 gap-4">
          {/* Gráfico vendas semana */}
          <div className="col-span-2 rounded-2xl p-5" style={{ background: 'var(--card)', border: '1px solid var(--border)' }}>
            <div className="flex items-center justify-between mb-4">
              <h3 className="font-semibold">Vendas {diasVendas === 7 ? 'da Semana' : `(${diasVendas} dias)`}</h3>
              <div className="flex gap-1">
                {[7, 15, 30].map(n => (
                  <button key={n} onClick={() => setDiasVendas(n)}
                    className="px-2.5 py-1 rounded-lg text-xs font-medium transition-colors"
                    style={{
                      background: diasVendas === n ? '#F5A623' : 'transparent',
                      color: diasVendas === n ? '#000' : 'var(--text-secondary)',
                      border: '1px solid var(--border)',
                    }}>
                    {n}d
                  </button>
                ))}
              </div>
            </div>
            {d.vendasSemana.length > 0 ? (
              <ResponsiveContainer width="100%" height={180}>
                <BarChart data={d.vendasSemana} barCategoryGap={diasVendas > 7 ? '15%' : '25%'}>
                  <XAxis dataKey="data" tick={{ fontSize: 12, fill: '#888' }} axisLine={false} tickLine={false}
                    interval={diasVendas === 7 ? 0 : diasVendas === 15 ? 1 : 3} />
                  <YAxis tick={{ fontSize: 11, fill: '#888' }} axisLine={false} tickLine={false} width={55} tickFormatter={v => `R$${v}`} />
                  <Tooltip
                    cursor={{ fill: '#F5A62311' }}
                    contentStyle={{ background: '#242424', border: '1px solid #3A3A3A', borderRadius: 8, boxShadow: '0 4px 12px rgba(0,0,0,0.4)' }}
                    labelStyle={{ color: '#FFFFFF', fontWeight: 600, marginBottom: 2 }}
                    itemStyle={{ color: '#F5A623', fontWeight: 600 }}
                    formatter={(v: number) => [formatCurrency(v), 'Vendas']}
                  />
                  <Bar dataKey="total" radius={[6, 6, 0, 0]} maxBarSize={48}>
                    {d.vendasSemana.map((_, i) => (
                      <Cell key={i} fill="#F5A623" />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <div className="h-44 flex items-center justify-center text-sm" style={{ color: 'var(--text-secondary)' }}>
                Nenhum dado de vendas ainda
              </div>
            )}
          </div>

          {/* Alertas */}
          <div className="rounded-2xl p-5" style={{ background: 'var(--card)', border: '1px solid var(--border)' }}>
            <h3 className="font-semibold mb-4 flex items-center gap-2">
              <AlertTriangle size={16} style={{ color: '#F5A623' }} />
              Alertas
            </h3>

            {d.alertas.estoqueMinimo.length === 0 && d.alertas.contasVencer.length === 0 ? (
              <div className="text-sm text-center py-8" style={{ color: 'var(--text-secondary)' }}>
                ✓ Nenhum alerta no momento
              </div>
            ) : (
              <div className="space-y-3">
                {d.alertas.contasVencer.length > 0 && (
                  <section>
                    <h4 className="mb-1 text-xs font-semibold">
                      Contas vencidas ou a vencer ({d.alertas.contasVencer.length})
                    </h4>
                    <ul className="max-h-56 space-y-1 overflow-y-auto scroll-area">
                      {d.alertas.contasVencer.map(conta => (
                        <li key={conta.id}>
                          <button type="button" onClick={() => navigate('/financeiro?aba=' + conta.tipo)}
                            className="flex w-full items-start justify-between gap-2 rounded-lg p-2 text-left hover:bg-white/5">
                            <span className="min-w-0">
                              <span className="block break-words text-xs font-medium">{conta.descricao}</span>
                              <span className="block text-xs" style={{ color: 'var(--text-secondary)' }}>
                                {conta.tipo === 'pagar' ? 'A pagar' : 'A receber'} · {formatDate(conta.vencimento)}
                              </span>
                            </span>
                            <span className="shrink-0 text-right text-xs">
                              <span className="block font-medium">{formatCurrency(conta.valor)}</span>
                              <span className="block" style={{ color: conta.dias < 0 ? '#EF4444' : '#F5A623' }}>
                                {conta.dias < 0 ? 'Vencida' : conta.dias === 0 ? 'Vence hoje' :
                                  conta.dias === 1 ? 'Vence amanhã' : 'Vence em ' + conta.dias + ' dias'}
                              </span>
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
                {d.alertas.estoqueMinimo.slice(0, 5).map((p: any) => (
                  <div key={p.id} className="flex items-center gap-2 p-2 rounded-lg cursor-pointer hover:bg-white/5 transition-colors"
                    onClick={() => navigate('/estoque')}>
                    <div className="w-2 h-2 rounded-full flex-shrink-0" style={{ background: '#EF4444' }} />
                    <div className="flex-1 min-w-0">
                      <p className="text-xs font-medium truncate">{p.nome}</p>
                      <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>Estoque: {p.saldo} / Mín: {p.estoque_minimo}</p>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Últimos pedidos */}
        <div className="rounded-2xl" style={{ background: 'var(--card)', border: '1px solid var(--border)' }}>
          <div className="flex items-center justify-between px-5 py-4" style={{ borderBottom: '1px solid var(--border)' }}>
            <h3 className="font-semibold">Últimos Pedidos</h3>
            <button onClick={() => navigate('/pedidos')} className="text-xs px-3 py-1 rounded-lg transition-colors hover:bg-white/10"
              style={{ color: '#F5A623' }}>
              Ver todos
            </button>
          </div>
          <div>
            {d.ultimosPedidos.length === 0 ? (
              <div className="py-12 text-center text-sm" style={{ color: 'var(--text-secondary)' }}>
                Nenhum pedido ainda hoje
              </div>
            ) : (
              d.ultimosPedidos.map((p: any) => (
                <div key={p.id} className="flex items-center gap-4 px-5 py-3 hover:bg-white/5 transition-colors cursor-pointer"
                  style={{ borderBottom: '1px solid var(--border)' }}
                  onClick={() => navigate('/pedidos')}>
                  <span className="text-xs font-mono" style={{ color: 'var(--text-secondary)' }}>#{p.numero}</span>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium truncate">{p.cliente_nome || 'Cliente não informado'}</p>
                    <p className="text-xs truncate" style={{ color: 'var(--text-secondary)' }}>{p.itens_resumo}</p>
                  </div>
                  <span className={`text-xs px-2 py-0.5 rounded-full status-${p.status}`}>
                    {statusLabel(p.status)}
                  </span>
                  <span className="text-sm font-semibold">{formatCurrency(p.total)}</span>
                  <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>{formatDateTime(p.created_at)}</span>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

function MetricCard({ icon: Icon, label, value, color, onClick }: {
  icon: any; label: string; value: string; color: string; onClick?: () => void
}) {
  return (
    <div
      onClick={onClick}
      className={`rounded-2xl p-4 ${onClick ? 'cursor-pointer hover:scale-[1.02]' : ''} transition-transform`}
      style={{ background: 'var(--card)', border: '1px solid var(--border)' }}>
      <div className="flex items-center gap-2 mb-2">
        <div className="p-1.5 rounded-lg" style={{ background: `${color}20` }}>
          <Icon size={14} style={{ color }} />
        </div>
        <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>{label}</span>
      </div>
      <div className="text-xl font-bold" style={{ color }}>{value}</div>
    </div>
  )
}

function PageLoading() {
  return (
    <div className="h-full flex items-center justify-center">
      <div className="text-center">
        <div className="w-8 h-8 rounded-full border-2 border-t-transparent spinner mx-auto mb-3"
          style={{ borderColor: '#F5A62340', borderTopColor: '#F5A623' }} />
        <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>Carregando...</p>
      </div>
    </div>
  )
}

const mockData: DashData = {
  totalVendasHoje: 1240.5,
  pedidosHoje: 8,
  pedidosAbertos: 2,
  pedidosEntregues: 5,
  totalFiado: 380,
  contasAPagar: 0,
  contasAReceber: 0,
  saldoCaixa: 950,
  vendasSemana: [
    { data: 'Seg', total: 850 }, { data: 'Ter', total: 1200 },
    { data: 'Qua', total: 980 }, { data: 'Qui', total: 1450 },
    { data: 'Sex', total: 1800 }, { data: 'Sáb', total: 2200 },
    { data: 'Dom', total: 1240 },
  ],
  ultimosPedidos: [],
  alertas: { estoqueMinimo: [], contasVencer: [] },
}
