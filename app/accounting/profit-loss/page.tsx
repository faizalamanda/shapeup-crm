"use client"
import { useState, useEffect, useMemo, useCallback, useRef } from 'react'
import { supabase } from '@/lib/supabase'
import { 
  formatCurrencyIDR, 
  fetchLedgerBalances, 
  Account 
} from '../utils'
import { useUserContext } from '@/components/UserContext'
import { TemporalDateFilter, TemporalFilterValue } from '@/components/ui/TemporalDateFilter'
import { 
  ComparisonMode,
  getLocalDateRangeLimits, 
  resolveComparisonRange, 
  getBusinessTimezone, 
  DEFAULT_TIMEZONE 
} from '@/lib/localzone'

function calculateGrowth(current: number, previous: number): { percent: number; isUp: boolean } | null {
  if (!previous || previous === 0) return null
  const diff = current - previous
  const percent = (diff / Math.abs(previous)) * 100
  return { percent, isUp: percent >= 0 }
}

function GrowthBadge({ current, previous, reversePolarity = false }: { current: number; previous: number; reversePolarity?: boolean }) {
  const g = calculateGrowth(current, previous)
  if (!g) return null
  const isPositiveGrowth = g.isUp
  // For Revenue/Profit: up is good (green), down is bad (red)
  // For Expenses/HPP: up is bad (red), down is good (green)
  const isGood = reversePolarity ? !isPositiveGrowth : isPositiveGrowth
  return (
    <span className={`inline-flex items-center gap-0.5 text-[10px] font-bold px-1.5 py-0.5 rounded ${
      isGood ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'
    }`}>
      {isPositiveGrowth ? '▲' : '▼'} {Math.abs(g.percent).toFixed(1)}%
    </span>
  )
}

function computePLReportData(accounts: Account[], balMap: Record<string, { debit: number; credit: number }>) {
  if (Object.keys(balMap).length === 0) {
    return {
      revenueList: [] as { account: Account; balance: number }[],
      otherIncomeList: [] as { account: Account; balance: number }[],
      totalOperatingRevenue: 0,
      totalOtherIncome: 0,
      totalRevenue: 0,
      hppList: [] as { account: Account; balance: number }[],
      totalHpp: 0,
      grossProfit: 0,
      grossMargin: 0,
      expenseList: [] as { account: Account; balance: number }[],
      totalExpenses: 0,
      ebitda: 0,
      ebitdaMargin: 0,
      depreciationList: [] as { account: Account; balance: number }[],
      totalDepreciation: 0,
      ebit: 0,
      interestList: [] as { account: Account; balance: number }[],
      totalInterest: 0,
      ebt: 0,
      incomeTaxList: [] as { account: Account; balance: number }[],
      totalIncomeTax: 0,
      netProfit: 0,
      netMargin: 0
    }
  }

  const revenueList: { account: Account; balance: number }[] = []
  const otherIncomeList: { account: Account; balance: number }[] = []
  const hppList: { account: Account; balance: number }[] = []
  const expenseList: { account: Account; balance: number }[] = []
  const depreciationList: { account: Account; balance: number }[] = []
  const interestList: { account: Account; balance: number }[] = []
  const incomeTaxList: { account: Account; balance: number }[] = []

  accounts.forEach(acc => {
    const b = balMap[acc.id] || { debit: 0, credit: 0 }
    const code = String(acc.code || '').trim()
    const name = String(acc.name || '').toLowerCase()
    const subType = String(acc.sub_type || '').trim()

    if (acc.type === 'REVENUE') {
      const bal = b.credit - b.debit
      const isOtherIncome =
        subType === 'other_income' ||
        (!subType && (code.startsWith('403') || name.includes('lain-lain')))
      if (isOtherIncome) {
        otherIncomeList.push({ account: acc, balance: bal })
      } else {
        revenueList.push({ account: acc, balance: bal })
      }
    } else if (acc.type === 'EXPENSE') {
      const bal = b.debit - b.credit

      const isHpp =
        subType === 'cogs' ||
        (!subType && (
          code.startsWith('501') ||
          name.includes('harga pokok') ||
          name.includes('hpp')
        ))

      const isDepreciation =
        !isHpp && (
          subType === 'depreciation' ||
          (!subType && (
            code.startsWith('505') ||
            ((name.includes('penyusutan') || name.includes('amortisasi')) && !code.startsWith('502') && !name.includes('retur'))
          ))
        )

      const isInterest =
        !isHpp && !isDepreciation && (
          subType === 'interest' ||
          (!subType && (code.startsWith('504') || name.includes('bunga')))
        )

      const isIncomeTax =
        !isHpp && !isDepreciation && !isInterest && (
          subType === 'income_tax' ||
          (!subType && (code.startsWith('506') || name.includes('pajak penghasilan') || name.includes('pph')))
        )

      if (isHpp) {
        hppList.push({ account: acc, balance: bal })
      } else if (isDepreciation) {
        depreciationList.push({ account: acc, balance: bal })
      } else if (isInterest) {
        interestList.push({ account: acc, balance: bal })
      } else if (isIncomeTax) {
        incomeTaxList.push({ account: acc, balance: bal })
      } else {
        expenseList.push({ account: acc, balance: bal })
      }
    }
  })

  const sumBalances = (list: { balance: number }[]) => list.reduce((sum, item) => sum + item.balance, 0)

  const totalOperatingRevenue = sumBalances(revenueList)
  const totalOtherIncome = sumBalances(otherIncomeList)
  const totalRevenue = totalOperatingRevenue + totalOtherIncome
  const totalHpp = sumBalances(hppList)
  const grossProfit = totalOperatingRevenue - totalHpp
  const totalExpenses = sumBalances(expenseList)
  const ebitda = grossProfit - totalExpenses
  const totalDepreciation = sumBalances(depreciationList)
  const ebit = ebitda - totalDepreciation
  const totalInterest = sumBalances(interestList)
  const ebt = ebit + totalOtherIncome - totalInterest
  const totalIncomeTax = sumBalances(incomeTaxList)
  const netProfit = ebt - totalIncomeTax

  const marginBase = totalOperatingRevenue > 0 ? totalOperatingRevenue : 0
  const grossMargin = marginBase > 0 ? (grossProfit / marginBase) * 100 : 0
  const ebitdaMargin = marginBase > 0 ? (ebitda / marginBase) * 100 : 0
  const netMargin = marginBase > 0 ? (netProfit / marginBase) * 100 : 0

  return {
    revenueList: revenueList.filter(item => item.balance !== 0),
    otherIncomeList: otherIncomeList.filter(item => item.balance !== 0),
    totalOperatingRevenue,
    totalOtherIncome,
    totalRevenue,
    hppList: hppList.filter(item => item.balance !== 0),
    totalHpp,
    grossProfit,
    grossMargin,
    expenseList: expenseList.filter(item => item.balance !== 0),
    totalExpenses,
    ebitda,
    ebitdaMargin,
    depreciationList: depreciationList.filter(item => item.balance !== 0),
    totalDepreciation,
    ebit,
    interestList: interestList.filter(item => item.balance !== 0),
    totalInterest,
    ebt,
    incomeTaxList: incomeTaxList.filter(item => item.balance !== 0),
    totalIncomeTax,
    netProfit,
    netMargin
  }
}

export default function ProfitLossPage() {
  const { activeBusiness, bizLoading } = useUserContext()
  const activeBizTimezone = getBusinessTimezone(activeBusiness?.timezone)

  const [activeBizId, setActiveBizId] = useState<string | null>(null)
  const [activeBizName, setActiveBizName] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  // Ledger state
  const [accounts, setAccounts] = useState<Account[]>([])
  const [balances, setBalances] = useState<Record<string, { debit: number; credit: number }>>({})
  const [prevBalances, setPrevBalances] = useState<Record<string, { debit: number; credit: number }>>({})

  // Temporal Date & Comparison Filter
  const [temporalFilter, setTemporalFilter] = useState<TemporalFilterValue>(() => {
    const limits = getLocalDateRangeLimits('this-month', activeBizTimezone)
    const comp = resolveComparisonRange('previous_period', limits.start, limits.end)
    return {
      startDate: limits.start,
      endDate: limits.end,
      preset: 'this-month',
      comparisonMode: 'previous_period',
      comparisonStartDate: comp.start,
      comparisonEndDate: comp.end,
      comparisonLabel: comp.label,
    }
  })

  const startDate = temporalFilter.startDate
  const endDate = temporalFilter.endDate
  const compStartDate = temporalFilter.comparisonStartDate
  const compEndDate = temporalFilter.comparisonEndDate
  const compMode = temporalFilter.comparisonMode

  const [basis, setBasis] = useState<'accrual' | 'cash'>('accrual')

  // Toggle detail rows
  const [showRevenueDetail, setShowRevenueDetail] = useState(true)
  const [showExpenseDetail, setShowExpenseDetail] = useState(true)

  // Load Active Business Profile from UserContext
  useEffect(() => {
    if (bizLoading) return
    if (activeBusiness?.id) {
      setActiveBizId(activeBusiness.id)
      setActiveBizName(activeBusiness.name || 'Toko')

      const savedBasis = localStorage.getItem(`su_pl_basis_${activeBusiness.id}`)
      if (savedBasis === 'accrual' || savedBasis === 'cash') {
        setBasis(savedBasis)
      }
    } else {
      setErrorMsg('Belum ada unit bisnis aktif yang dipilih.')
      setLoading(false)
    }
  }, [activeBusiness, bizLoading])

  const requestIdRef = useRef(0)

  // Fetch data from Ledger using server-side RPC
  const loadData = useCallback(async (
    businessId: string, 
    startD: string, 
    endD: string, 
    timezone: string, 
    reportBasis: 'accrual' | 'cash',
    cMode: ComparisonMode,
    cStart: string,
    cEnd: string
  ) => {
    const reqId = ++requestIdRef.current
    setLoading(true)
    try {
      if (cMode !== 'none' && cStart && cEnd) {
        const [currData, prevData] = await Promise.all([
          fetchLedgerBalances(supabase, businessId, endD, startD, timezone, reportBasis),
          fetchLedgerBalances(supabase, businessId, cEnd, cStart, timezone, reportBasis)
        ])
        if (reqId !== requestIdRef.current) return
        setAccounts(currData.accounts)
        setBalances(currData.balances)
        setPrevBalances(prevData.balances)
      } else {
        const data = await fetchLedgerBalances(supabase, businessId, endD, startD, timezone, reportBasis)
        if (reqId !== requestIdRef.current) return
        setAccounts(data.accounts)
        setBalances(data.balances)
        setPrevBalances({})
      }
      setErrorMsg(null)
    } catch (err: any) {
      if (reqId !== requestIdRef.current) return
      console.error('Error loading ledger data:', err)
      setErrorMsg(err.message || 'Gagal memuat data pembukuan')
    } finally {
      if (reqId === requestIdRef.current) {
        setLoading(false)
      }
    }
  }, [])

  // Trigger load when business, date range, or basis change
  useEffect(() => {
    if (activeBizId && startDate && endDate && activeBizTimezone) {
      loadData(activeBizId, startDate, endDate, activeBizTimezone, basis, compMode, compStartDate, compEndDate)
    }
  }, [activeBizId, startDate, endDate, activeBizTimezone, basis, compMode, compStartDate, compEndDate, loadData])

  // Dynamic calculations based on selected date ranges
  const reportData = useMemo(() => computePLReportData(accounts, balances), [accounts, balances])
  
  const prevReportData = useMemo(() => {
    if (compMode === 'none' || Object.keys(prevBalances).length === 0) return null
    return computePLReportData(accounts, prevBalances)
  }, [accounts, prevBalances, compMode])

  // Map previous balances by account id for easy inline lookup
  const prevBalancesByAccount = useMemo(() => {
    const map = new Map<string, number>()
    if (!prevReportData) return map
    prevReportData.revenueList.forEach(item => map.set(item.account.id, item.balance))
    prevReportData.otherIncomeList.forEach(item => map.set(item.account.id, item.balance))
    prevReportData.hppList.forEach(item => map.set(item.account.id, item.balance))
    prevReportData.expenseList.forEach(item => map.set(item.account.id, item.balance))
    prevReportData.depreciationList.forEach(item => map.set(item.account.id, item.balance))
    prevReportData.interestList.forEach(item => map.set(item.account.id, item.balance))
    prevReportData.incomeTaxList.forEach(item => map.set(item.account.id, item.balance))
    return map
  }, [prevReportData])

  const handlePrint = () => {
    window.print()
  }

  const isComparisonActive = compMode !== 'none' && Boolean(prevReportData)

  return (
    <div className="space-y-6">
      {/* CSS Print Styles */}
      <style jsx global>{`
        @media print {
          body {
            background: white !important;
            color: black !important;
          }
          aside, header, button, .no-print, select, input {
            display: none !important;
          }
          main {
            margin-left: 0 !important;
            padding: 0 !important;
          }
          .print-container {
            width: 100% !important;
            max-width: 100% !important;
            box-shadow: none !important;
            border: none !important;
            background: transparent !important;
          }
          .kpi-grid {
            display: grid !important;
            grid-template-columns: repeat(4, 1fr) !important;
            gap: 8px !important;
          }
          .kpi-card {
            border: 1px solid #ccc !important;
            padding: 10px !important;
          }
        }
      `}</style>

      {/* Top Header Actions */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 pb-2 border-b border-gray-200 no-print">
        <div>
          <h1 className="text-xl font-black text-gray-900 tracking-tight">Laporan Laba Rugi</h1>
          <p className="text-xs text-gray-500 mt-0.5">
            Evaluasi pendapatan, beban, dan profitabilitas bersih unit usaha {activeBizName || ''}.
          </p>
        </div>
        
        <div className="flex items-center gap-2">
          <button
            onClick={handlePrint}
            className="flex items-center gap-1.5 px-3 py-2 bg-white border border-gray-300 rounded-lg text-xs font-bold text-gray-700 hover:bg-gray-50 transition cursor-pointer shadow-xs active:scale-95"
          >
            🖨️ Cetak Laporan
          </button>
        </div>
      </div>

      {/* Print-Only Header */}
      <div className="hidden print:block text-center mb-6">
        <h1 className="text-2xl font-black text-gray-900 uppercase tracking-wider">{activeBizName || 'ShapeUp Business'}</h1>
        <h2 className="text-lg font-black uppercase text-blue-600 mt-1">
          Laporan Laba Rugi ({basis === 'cash' ? 'Cash Basis' : 'Accrual Basis'})
        </h2>
        <p className="text-xs text-gray-500 mt-1">
          Periode: {startDate} s/d {endDate} {isComparisonActive ? `vs ${compStartDate} s/d ${compEndDate}` : ''}
        </p>
        <hr className="my-4 border-gray-300" />
      </div>

      {/* Date & Basis Filter Bar (Lifetimely-Grade) */}
      <div className="bg-white border border-gray-200 rounded-2xl p-4 shadow-xs flex flex-wrap items-end justify-between gap-4 no-print">
        <TemporalDateFilter
          value={temporalFilter}
          onChange={setTemporalFilter}
          timezone={activeBizTimezone}
          showComparison={true}
          allowAllTime={false}
        />

        <div className="flex flex-col gap-1">
          <label className="text-[10px] font-bold uppercase tracking-wider text-gray-400">Basis Pelaporan</label>
          <select
            className="p-2 border border-gray-300 rounded-xl text-xs font-semibold text-gray-700 outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 bg-white min-w-36"
            value={basis}
            onChange={e => {
              const val = e.target.value as 'accrual' | 'cash'
              setBasis(val)
              if (activeBizId) {
                localStorage.setItem(`su_pl_basis_${activeBizId}`, val)
              }
            }}
          >
            <option value="accrual">Accrual Basis</option>
            <option value="cash">Cash Basis</option>
          </select>
        </div>
      </div>

      {/* Loading & Errors */}
      {loading ? (
        <div className="bg-white border border-gray-200 rounded-xl p-8 text-center text-xs font-bold text-gray-400 uppercase tracking-widest animate-pulse">
          Memuat data laporan laba rugi...
        </div>
      ) : errorMsg ? (
        <div className="bg-red-50 border border-red-200 text-red-700 rounded-xl p-4 text-xs font-semibold">
          ⚠️ {errorMsg}
        </div>
      ) : (
        <div className="print-container space-y-6">
          
          {/* KPI Row (Comparative Summary) */}
          <div className="kpi-grid grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            
            {/* Operating Revenue */}
            <div className="kpi-card bg-white border border-gray-200 rounded-xl p-5 shadow-xs transition-all">
              <div className="flex items-center justify-between">
                <span className="text-[9px] font-extrabold text-gray-400 uppercase tracking-widest">Pendapatan Usaha</span>
                {prevReportData && (
                  <GrowthBadge current={reportData.totalOperatingRevenue} previous={prevReportData.totalOperatingRevenue} />
                )}
              </div>
              <div className="text-xl font-black text-gray-900 mt-1">{formatCurrencyIDR(reportData.totalOperatingRevenue)}</div>
              {prevReportData ? (
                <div className="text-[10px] text-gray-500 font-semibold mt-1">
                  vs {formatCurrencyIDR(prevReportData.totalOperatingRevenue)}
                </div>
              ) : (
                <div className="text-[9px] text-emerald-600 font-bold mt-1.5 uppercase">Omzet bersih operasional</div>
              )}
            </div>

            {/* Gross Profit */}
            <div className="kpi-card bg-white border border-gray-200 rounded-xl p-5 shadow-xs transition-all">
              <div className="flex items-center justify-between">
                <span className="text-[9px] font-extrabold text-gray-400 uppercase tracking-widest">Laba Kotor (Gross Profit)</span>
                {prevReportData && (
                  <GrowthBadge current={reportData.grossProfit} previous={prevReportData.grossProfit} />
                )}
              </div>
              <div className="text-xl font-black text-gray-900 mt-1">{formatCurrencyIDR(reportData.grossProfit)}</div>
              {prevReportData ? (
                <div className="text-[10px] text-gray-500 font-semibold mt-1">
                  Margin {reportData.grossMargin.toFixed(1)}% · vs {formatCurrencyIDR(prevReportData.grossProfit)}
                </div>
              ) : (
                <div className="text-[9px] text-gray-500 font-bold mt-1.5 uppercase">
                  Gross Margin {reportData.grossMargin.toFixed(1)}%
                </div>
              )}
            </div>

            {/* EBITDA */}
            <div className="kpi-card bg-indigo-50/55 border border-indigo-200 rounded-xl p-5 shadow-xs transition-all">
              <div className="flex items-center justify-between">
                <span className="text-[9px] font-extrabold text-indigo-700 uppercase tracking-widest">EBITDA</span>
                {prevReportData && (
                  <GrowthBadge current={reportData.ebitda} previous={prevReportData.ebitda} />
                )}
              </div>
              <div className={`text-xl font-black mt-1 ${
                reportData.ebitda >= 0 ? 'text-indigo-700' : 'text-rose-700'
              }`}>
                {formatCurrencyIDR(reportData.ebitda)}
              </div>
              {prevReportData ? (
                <div className="text-[10px] text-indigo-700/80 font-semibold mt-1">
                  Margin {reportData.ebitdaMargin.toFixed(1)}% · vs {formatCurrencyIDR(prevReportData.ebitda)}
                </div>
              ) : (
                <div className="text-[9px] text-indigo-700 font-bold mt-1.5 uppercase">
                  Margin {reportData.ebitdaMargin.toFixed(1)}% · Laba Ops Tunai
                </div>
              )}
            </div>

            {/* Net Income */}
            <div className={`kpi-card border rounded-xl p-5 shadow-xs transition-all ${
              reportData.netProfit >= 0 
                ? 'bg-emerald-50/55 border-emerald-200' 
                : 'bg-rose-50/55 border-rose-200'
            }`}>
              <div className="flex items-center justify-between">
                <span className="text-[9px] font-extrabold text-gray-500 uppercase tracking-widest">Laba Bersih (Net Profit)</span>
                {prevReportData && (
                  <GrowthBadge current={reportData.netProfit} previous={prevReportData.netProfit} />
                )}
              </div>
              <div className={`text-xl font-black mt-1 ${
                reportData.netProfit >= 0 ? 'text-emerald-700' : 'text-rose-700'
              }`}>
                {formatCurrencyIDR(reportData.netProfit)}
              </div>
              <div className="text-[9px] font-extrabold mt-1.5 uppercase">
                {reportData.netProfit >= 0 ? `🟢 Surplus · Net Margin ${reportData.netMargin.toFixed(1)}%` : `🔴 Defisit · Net Margin ${reportData.netMargin.toFixed(1)}%`}
              </div>
            </div>
            
          </div>

          {/* Statement Report Table (Multi-Step EBITDA Ready & Comparative Ready) */}
          <div className="bg-white border border-gray-200 rounded-xl shadow-xs overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-gray-50 border-b border-gray-200 uppercase text-[10px] text-gray-400 font-bold tracking-widest">
                    <th className="p-4">Kategori Akun</th>
                    <th className="p-4 text-right">
                      {isComparisonActive ? 'Periode Berjalan' : 'Jumlah'}
                    </th>
                    {isComparisonActive && (
                      <>
                        <th className="p-4 text-right">Pembanding</th>
                        <th className="p-4 text-right">Perubahan</th>
                      </>
                    )}
                  </tr>
                </thead>
                <tbody className="text-xs font-semibold text-gray-700 divide-y divide-gray-100">
                  
                  {/* 1. OPERATING REVENUE SECTION */}
                  <tr className="bg-gray-50/40">
                    <td className="p-4 flex items-center gap-2">
                      <button 
                        onClick={() => setShowRevenueDetail(!showRevenueDetail)}
                        className="no-print text-gray-400 hover:text-gray-600 font-bold text-xs cursor-pointer select-none"
                      >
                        {showRevenueDetail ? '▼' : '▶'}
                      </button>
                      <span className="font-extrabold text-gray-800 uppercase tracking-wider text-[11px]">Pendapatan Usaha (Operating Revenue)</span>
                    </td>
                    <td className="p-4 text-right font-extrabold text-gray-900">
                      {formatCurrencyIDR(reportData.totalOperatingRevenue)}
                    </td>
                    {isComparisonActive && (
                      <>
                        <td className="p-4 text-right font-semibold text-gray-500">
                          {formatCurrencyIDR(prevReportData!.totalOperatingRevenue)}
                        </td>
                        <td className="p-4 text-right">
                          <GrowthBadge current={reportData.totalOperatingRevenue} previous={prevReportData!.totalOperatingRevenue} />
                        </td>
                      </>
                    )}
                  </tr>

                  {showRevenueDetail && (
                    <>
                      {reportData.revenueList.length === 0 ? (
                        <tr>
                          <td className="p-3 pl-10 text-gray-400 italic font-normal">Tidak ada transaksi pendapatan usaha</td>
                          <td className="p-3 text-right text-gray-400">-</td>
                          {isComparisonActive && (
                            <>
                              <td className="p-3 text-right text-gray-400">-</td>
                              <td className="p-3 text-right text-gray-400">-</td>
                            </>
                          )}
                        </tr>
                      ) : (
                        reportData.revenueList.map(item => {
                          const prevBal = prevBalancesByAccount.get(item.account.id) ?? 0
                          return (
                            <tr key={item.account.id} className="hover:bg-gray-50/30 transition-colors">
                              <td className="p-3 pl-10 text-gray-600 font-medium">
                                ({item.account.code}) {item.account.name}
                              </td>
                              <td className="p-3 text-right font-semibold text-gray-800">
                                {formatCurrencyIDR(item.balance)}
                              </td>
                              {isComparisonActive && (
                                <>
                                  <td className="p-3 text-right font-medium text-gray-500">
                                    {formatCurrencyIDR(prevBal)}
                                  </td>
                                  <td className="p-3 text-right">
                                    <GrowthBadge current={item.balance} previous={prevBal} />
                                  </td>
                                </>
                              )}
                            </tr>
                          )
                        })
                      )}
                    </>
                  )}

                  {/* 2. COST OF GOODS SOLD SECTION */}
                  <tr className="bg-gray-50/40">
                    <td className="p-4 pl-10">
                      <span className="font-extrabold text-gray-800 uppercase tracking-wider text-[11px]">(-) Harga Pokok Penjualan (HPP)</span>
                    </td>
                    <td className="p-4 text-right font-extrabold text-rose-600">
                      ({formatCurrencyIDR(reportData.totalHpp)})
                    </td>
                    {isComparisonActive && (
                      <>
                        <td className="p-4 text-right font-semibold text-rose-400">
                          ({formatCurrencyIDR(prevReportData!.totalHpp)})
                        </td>
                        <td className="p-4 text-right">
                          <GrowthBadge current={reportData.totalHpp} previous={prevReportData!.totalHpp} reversePolarity={true} />
                        </td>
                      </>
                    )}
                  </tr>

                  {showRevenueDetail && reportData.hppList.map(item => {
                    const prevBal = prevBalancesByAccount.get(item.account.id) ?? 0
                    return (
                      <tr key={item.account.id} className="hover:bg-gray-50/30 transition-colors">
                        <td className="p-3 pl-10 text-gray-600 font-medium">
                          ({item.account.code}) {item.account.name}
                        </td>
                        <td className="p-3 text-right font-semibold text-rose-600">
                          {formatCurrencyIDR(item.balance)}
                        </td>
                        {isComparisonActive && (
                          <>
                            <td className="p-3 text-right font-medium text-rose-400">
                              {formatCurrencyIDR(prevBal)}
                            </td>
                            <td className="p-3 text-right">
                              <GrowthBadge current={item.balance} previous={prevBal} reversePolarity={true} />
                            </td>
                          </>
                        )}
                      </tr>
                    )
                  })}

                  {/* GROSS PROFIT */}
                  <tr className="bg-gray-100/60 border-t border-b border-gray-200">
                    <td className="p-4 pl-6 font-extrabold text-gray-800 uppercase tracking-wider text-[11px] flex items-center gap-2">
                      <span>Laba Kotor (Gross Profit)</span>
                      <span className="text-[10px] font-bold text-gray-500 bg-white px-2 py-0.5 rounded-full border border-gray-200">
                        {reportData.grossMargin.toFixed(1)}%
                      </span>
                    </td>
                    <td className="p-4 text-right font-black text-gray-900 text-sm">
                      {formatCurrencyIDR(reportData.grossProfit)}
                    </td>
                    {isComparisonActive && (
                      <>
                        <td className="p-4 text-right font-extrabold text-gray-600 text-sm">
                          {formatCurrencyIDR(prevReportData!.grossProfit)}
                        </td>
                        <td className="p-4 text-right">
                          <GrowthBadge current={reportData.grossProfit} previous={prevReportData!.grossProfit} />
                        </td>
                      </>
                    )}
                  </tr>

                  {/* 3. OPERATING EXPENSES SECTION (OPEX) */}
                  <tr className="bg-gray-50/40">
                    <td className="p-4 flex items-center gap-2">
                      <button 
                        onClick={() => setShowExpenseDetail(!showExpenseDetail)}
                        className="no-print text-gray-400 hover:text-gray-600 font-bold text-xs cursor-pointer select-none"
                      >
                        {showExpenseDetail ? '▼' : '▶'}
                      </button>
                      <span className="font-extrabold text-gray-800 uppercase tracking-wider text-[11px]">(-) Beban Operasional (OpEx)</span>
                    </td>
                    <td className="p-4 text-right font-extrabold text-orange-600">
                      ({formatCurrencyIDR(reportData.totalExpenses)})
                    </td>
                    {isComparisonActive && (
                      <>
                        <td className="p-4 text-right font-semibold text-orange-400">
                          ({formatCurrencyIDR(prevReportData!.totalExpenses)})
                        </td>
                        <td className="p-4 text-right">
                          <GrowthBadge current={reportData.totalExpenses} previous={prevReportData!.totalExpenses} reversePolarity={true} />
                        </td>
                      </>
                    )}
                  </tr>

                  {showExpenseDetail && (
                    <>
                      {reportData.expenseList.length === 0 ? (
                        <tr>
                          <td className="p-3 pl-10 text-gray-400 italic font-normal">Tidak ada transaksi beban operasional</td>
                          <td className="p-3 text-right text-gray-400">-</td>
                          {isComparisonActive && (
                            <>
                              <td className="p-3 text-right text-gray-400">-</td>
                              <td className="p-3 text-right text-gray-400">-</td>
                            </>
                          )}
                        </tr>
                      ) : (
                        reportData.expenseList.map(item => {
                          const prevBal = prevBalancesByAccount.get(item.account.id) ?? 0
                          return (
                            <tr key={item.account.id} className="hover:bg-gray-50/30 transition-colors">
                              <td className="p-3 pl-10 text-gray-600 font-medium">
                                ({item.account.code}) {item.account.name}
                              </td>
                              <td className="p-3 text-right font-semibold text-orange-600">
                                {formatCurrencyIDR(item.balance)}
                              </td>
                              {isComparisonActive && (
                                <>
                                  <td className="p-3 text-right font-medium text-orange-400">
                                    {formatCurrencyIDR(prevBal)}
                                  </td>
                                  <td className="p-3 text-right">
                                    <GrowthBadge current={item.balance} previous={prevBal} reversePolarity={true} />
                                  </td>
                                </>
                              )}
                            </tr>
                          )
                        })
                      )}
                    </>
                  )}

                  {/* EBITDA SUMMARY ROW */}
                  <tr className="bg-indigo-50/70 border-t border-b border-indigo-200">
                    <td className="p-4 pl-6 font-black text-indigo-900 uppercase tracking-wider text-[11px] flex items-center gap-2">
                      <span>EBITDA (Laba Operasional Sebelum D&amp;A, Bunga &amp; Pajak)</span>
                      <span className="text-[10px] font-bold text-indigo-700 bg-white px-2 py-0.5 rounded-full border border-indigo-200">
                        {reportData.ebitdaMargin.toFixed(1)}%
                      </span>
                    </td>
                    <td className={`p-4 text-right font-black text-sm ${
                      reportData.ebitda >= 0 ? 'text-indigo-700' : 'text-rose-700'
                    }`}>
                      {formatCurrencyIDR(reportData.ebitda)}
                    </td>
                    {isComparisonActive && (
                      <>
                        <td className="p-4 text-right font-extrabold text-indigo-500 text-sm">
                          {formatCurrencyIDR(prevReportData!.ebitda)}
                        </td>
                        <td className="p-4 text-right">
                          <GrowthBadge current={reportData.ebitda} previous={prevReportData!.ebitda} />
                        </td>
                      </>
                    )}
                  </tr>

                  {/* 4. DEPRECIATION & AMORTIZATION (D&A) */}
                  <tr className="bg-gray-50/40">
                    <td className="p-4 pl-10">
                      <span className="font-extrabold text-gray-700 uppercase tracking-wider text-[11px]">(-) Penyusutan &amp; Amortisasi (D&amp;A)</span>
                    </td>
                    <td className="p-4 text-right font-bold text-gray-700">
                      {reportData.totalDepreciation === 0 ? 'Rp 0' : `(${formatCurrencyIDR(reportData.totalDepreciation)})`}
                    </td>
                    {isComparisonActive && (
                      <>
                        <td className="p-4 text-right font-semibold text-gray-500">
                          {prevReportData!.totalDepreciation === 0 ? 'Rp 0' : `(${formatCurrencyIDR(prevReportData!.totalDepreciation)})`}
                        </td>
                        <td className="p-4 text-right">
                          <GrowthBadge current={reportData.totalDepreciation} previous={prevReportData!.totalDepreciation} reversePolarity={true} />
                        </td>
                      </>
                    )}
                  </tr>

                  {showExpenseDetail && reportData.depreciationList.map(item => {
                    const prevBal = prevBalancesByAccount.get(item.account.id) ?? 0
                    return (
                      <tr key={item.account.id} className="hover:bg-gray-50/30 transition-colors">
                        <td className="p-3 pl-10 text-gray-600 font-medium">
                          ({item.account.code}) {item.account.name}
                        </td>
                        <td className="p-3 text-right font-semibold text-gray-700">
                          {formatCurrencyIDR(item.balance)}
                        </td>
                        {isComparisonActive && (
                          <>
                            <td className="p-3 text-right font-medium text-gray-500">
                              {formatCurrencyIDR(prevBal)}
                            </td>
                            <td className="p-3 text-right">
                              <GrowthBadge current={item.balance} previous={prevBal} reversePolarity={true} />
                            </td>
                          </>
                        )}
                      </tr>
                    )
                  })}

                  {/* EBIT / OPERATING PROFIT */}
                  <tr className="bg-gray-100/50 border-t border-b border-gray-200">
                    <td className="p-4 pl-6 font-extrabold text-gray-800 uppercase tracking-wider text-[11px]">
                      EBIT / Laba Operasional (Operating Profit)
                    </td>
                    <td className="p-4 text-right font-black text-gray-900 text-sm">
                      {formatCurrencyIDR(reportData.ebit)}
                    </td>
                    {isComparisonActive && (
                      <>
                        <td className="p-4 text-right font-extrabold text-gray-600 text-sm">
                          {formatCurrencyIDR(prevReportData!.ebit)}
                        </td>
                        <td className="p-4 text-right">
                          <GrowthBadge current={reportData.ebit} previous={prevReportData!.ebit} />
                        </td>
                      </>
                    )}
                  </tr>

                  {/* 5. NON-OPERATING: OTHER INCOME & INTEREST EXPENSE */}
                  {(reportData.totalOtherIncome !== 0 || reportData.totalInterest !== 0 || (isComparisonActive && (prevReportData!.totalOtherIncome !== 0 || prevReportData!.totalInterest !== 0))) && (
                    <>
                      <tr className="bg-gray-50/40">
                        <td className="p-4 pl-10">
                          <span className="font-extrabold text-gray-700 uppercase tracking-wider text-[11px]">Pendapatan Lain-lain &amp; Beban Bunga (Non-Operasional)</span>
                        </td>
                        <td className="p-4 text-right font-bold text-gray-800">
                          {formatCurrencyIDR(reportData.totalOtherIncome - reportData.totalInterest)}
                        </td>
                        {isComparisonActive && (
                          <>
                            <td className="p-4 text-right font-semibold text-gray-500">
                              {formatCurrencyIDR(prevReportData!.totalOtherIncome - prevReportData!.totalInterest)}
                            </td>
                            <td className="p-4 text-right">
                              <GrowthBadge
                                current={reportData.totalOtherIncome - reportData.totalInterest}
                                previous={prevReportData!.totalOtherIncome - prevReportData!.totalInterest}
                              />
                            </td>
                          </>
                        )}
                      </tr>

                      {reportData.otherIncomeList.map(item => {
                        const prevBal = prevBalancesByAccount.get(item.account.id) ?? 0
                        return (
                          <tr key={item.account.id} className="hover:bg-gray-50/30 transition-colors">
                            <td className="p-3 pl-10 text-gray-600 font-medium">
                              (+) ({item.account.code}) {item.account.name}
                            </td>
                            <td className="p-3 text-right font-semibold text-emerald-700">
                              {formatCurrencyIDR(item.balance)}
                            </td>
                            {isComparisonActive && (
                              <>
                                <td className="p-3 text-right font-medium text-gray-500">
                                  {formatCurrencyIDR(prevBal)}
                                </td>
                                <td className="p-3 text-right">
                                  <GrowthBadge current={item.balance} previous={prevBal} />
                                </td>
                              </>
                            )}
                          </tr>
                        )
                      })}

                      {reportData.interestList.map(item => {
                        const prevBal = prevBalancesByAccount.get(item.account.id) ?? 0
                        return (
                          <tr key={item.account.id} className="hover:bg-gray-50/30 transition-colors">
                            <td className="p-3 pl-10 text-gray-600 font-medium">
                              (-) ({item.account.code}) {item.account.name}
                            </td>
                            <td className="p-3 text-right font-semibold text-orange-600">
                              ({formatCurrencyIDR(item.balance)})
                            </td>
                            {isComparisonActive && (
                              <>
                                <td className="p-3 text-right font-medium text-orange-400">
                                  ({formatCurrencyIDR(prevBal)})
                                </td>
                                <td className="p-3 text-right">
                                  <GrowthBadge current={item.balance} previous={prevBal} reversePolarity={true} />
                                </td>
                              </>
                            )}
                          </tr>
                        )
                      })}
                    </>
                  )}

                  {/* EBT / EARNINGS BEFORE TAX */}
                  <tr className="bg-gray-100/50 border-t border-b border-gray-200">
                    <td className="p-4 pl-6 font-extrabold text-gray-800 uppercase tracking-wider text-[11px]">
                      EBT / Laba Sebelum Pajak (Earnings Before Tax)
                    </td>
                    <td className="p-4 text-right font-black text-gray-900 text-sm">
                      {formatCurrencyIDR(reportData.ebt)}
                    </td>
                    {isComparisonActive && (
                      <>
                        <td className="p-4 text-right font-extrabold text-gray-600 text-sm">
                          {formatCurrencyIDR(prevReportData!.ebt)}
                        </td>
                        <td className="p-4 text-right">
                          <GrowthBadge current={reportData.ebt} previous={prevReportData!.ebt} />
                        </td>
                      </>
                    )}
                  </tr>

                  {/* 6. INCOME TAX EXPENSE */}
                  <tr className="bg-gray-50/40">
                    <td className="p-4 pl-10">
                      <span className="font-extrabold text-gray-700 uppercase tracking-wider text-[11px]">(-) Beban Pajak Penghasilan (PPh)</span>
                    </td>
                    <td className="p-4 text-right font-bold text-rose-600">
                      {reportData.totalIncomeTax === 0 ? 'Rp 0' : `(${formatCurrencyIDR(reportData.totalIncomeTax)})`}
                    </td>
                    {isComparisonActive && (
                      <>
                        <td className="p-4 text-right font-semibold text-rose-400">
                          {prevReportData!.totalIncomeTax === 0 ? 'Rp 0' : `(${formatCurrencyIDR(prevReportData!.totalIncomeTax)})`}
                        </td>
                        <td className="p-4 text-right">
                          <GrowthBadge current={reportData.totalIncomeTax} previous={prevReportData!.totalIncomeTax} reversePolarity={true} />
                        </td>
                      </>
                    )}
                  </tr>

                  {reportData.incomeTaxList.map(item => {
                    const prevBal = prevBalancesByAccount.get(item.account.id) ?? 0
                    return (
                      <tr key={item.account.id} className="hover:bg-gray-50/30 transition-colors">
                        <td className="p-3 pl-10 text-gray-600 font-medium">
                          ({item.account.code}) {item.account.name}
                        </td>
                        <td className="p-3 text-right font-semibold text-rose-600">
                          {formatCurrencyIDR(item.balance)}
                        </td>
                        {isComparisonActive && (
                          <>
                            <td className="p-3 text-right font-medium text-rose-400">
                              {formatCurrencyIDR(prevBal)}
                            </td>
                            <td className="p-3 text-right">
                              <GrowthBadge current={item.balance} previous={prevBal} reversePolarity={true} />
                            </td>
                          </>
                        )}
                      </tr>
                    )
                  })}

                  {/* NET INCOME FOOTER */}
                  <tr className={`border-t-2 border-gray-300 font-black text-sm ${
                    reportData.netProfit >= 0 ? 'bg-emerald-50/40' : 'bg-rose-50/40'
                  }`}>
                    <td className="p-4 pl-6 uppercase tracking-wider text-gray-900 flex items-center gap-2">
                      <span>Laba Bersih (Net Profit / Net Income)</span>
                      <span className="text-[10px] font-bold text-gray-600 bg-white px-2 py-0.5 rounded-full border border-gray-200">
                        {reportData.netMargin.toFixed(1)}%
                      </span>
                    </td>
                    <td className={`p-4 text-right text-base ${
                      reportData.netProfit >= 0 ? 'text-emerald-700' : 'text-rose-700'
                    }`}>
                      {formatCurrencyIDR(reportData.netProfit)}
                    </td>
                    {isComparisonActive && (
                      <>
                        <td className={`p-4 text-right text-base font-extrabold ${
                          prevReportData!.netProfit >= 0 ? 'text-emerald-600' : 'text-rose-600'
                        }`}>
                          {formatCurrencyIDR(prevReportData!.netProfit)}
                        </td>
                        <td className="p-4 text-right">
                          <GrowthBadge current={reportData.netProfit} previous={prevReportData!.netProfit} />
                        </td>
                      </>
                    )}
                  </tr>

                </tbody>
              </table>
            </div>
          </div>
          
        </div>
      )}
    </div>
  )
}
