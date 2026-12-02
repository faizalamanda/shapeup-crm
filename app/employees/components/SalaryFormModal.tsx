"use client"

import { useState, useEffect, useMemo, useRef } from 'react'
import SettingsModal, { type SettingsModalTab } from '@/components/SettingsModal'
import { formatCurrencyIDR } from '@/app/accounting/utils'
import {
  type Employee,
  type Account,
  type SalaryPayment,
  type SalaryRecord,
  type SalaryLineItem,
  type PayrollType,
  type PayFrequency,
  SALARY_ITEM_PRESETS,
  PAY_FREQUENCY_LABELS,
  getCurrentMonthStr,
  getTodayStr,
  getWeekBounds
} from './payrollTypes'

interface SalaryFormModalProps {
  isOpen: boolean
  onClose: () => void
  editingSalary: SalaryRecord | null
  employees: Employee[]
  paymentAccounts: Account[]
  expenseAccounts: Account[]
  getAccountName: (accId: string | null | undefined) => string
  onOpenVoidPayment: (sal: SalaryRecord, target: SalaryPayment | null) => void
  onSaved: (result: {
    data: any
    isEdit: boolean
    employeeName: string
    periodLabel: string
    numAmount: number
    numAmountPaid: number
  }) => Promise<void> | void
}

type ModalTabId = 'karyawan' | 'rincian' | 'pembayaran' | 'jurnal'

type DraftItem = {
  id: string
  label: string
  kind: 'earning' | 'deduction'
  qty: string
  unit: string
  rate: string
  account_id: string
}

function makeDraftId(): string {
  return `it-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
}

function getActivePaymentsList(sal: SalaryRecord | null): SalaryPayment[] {
  if (!sal?.salary_payments) return []
  return sal.salary_payments.filter(p => (p.status || 'active') === 'active')
}

function buildInitialDraftItemsFromSalary(sal: SalaryRecord): DraftItem[] {
  if (Array.isArray(sal.salary_items) && sal.salary_items.length > 0) {
    return sal.salary_items.map((it, idx) => ({
      id: it.id || `legacy-${idx}`,
      label: it.label || 'Gaji / Upah',
      kind: it.kind === 'deduction' ? 'deduction' : 'earning',
      qty: String(Number(it.qty) > 0 ? it.qty : 1),
      unit: it.unit || 'unit',
      rate: String(Number(it.rate) >= 0 ? it.rate : 0),
      account_id: it.account_id || ''
    }))
  }

  // Synthesize from legacy scalar fields
  const units = Number(sal.work_units) > 0 ? Number(sal.work_units) : 1
  const allow = Number(sal.allowances) || 0
  const deduct = Number(sal.deductions) || 0
  const baseRate =
    Number(sal.rate_per_unit) > 0
      ? Number(sal.rate_per_unit)
      : Math.max(0, Math.round((Number(sal.amount) - allow + deduct) / units))
  const unitLabel = sal.unit_label || 'bulan'
  const baseLabel =
    sal.payroll_type === 'meal_transport'
      ? 'Uang Makan / Transport'
      : sal.payroll_type === 'piece_rate'
      ? 'Upah Borongan'
      : sal.payroll_type === 'bonus'
      ? 'Bonus / Komisi'
      : 'Gaji Pokok'

  const list: DraftItem[] = [
    {
      id: makeDraftId(),
      label: baseLabel,
      kind: 'earning',
      qty: String(units),
      unit: unitLabel,
      rate: String(baseRate),
      account_id: ''
    }
  ]

  if (allow > 0) {
    list.push({
      id: makeDraftId(),
      label: 'Tambahan / Lembur',
      kind: 'earning',
      qty: '1',
      unit: 'paket',
      rate: String(allow),
      account_id: ''
    })
  }

  if (deduct > 0) {
    list.push({
      id: makeDraftId(),
      label: 'Potongan',
      kind: 'deduction',
      qty: '1',
      unit: 'kali',
      rate: String(deduct),
      account_id: ''
    })
  }

  return list
}

export default function SalaryFormModal({
  isOpen,
  onClose,
  editingSalary,
  employees,
  paymentAccounts,
  expenseAccounts,
  getAccountName,
  onOpenVoidPayment,
  onSaved
}: SalaryFormModalProps) {
  const prevIsOpenRef = useRef(false)
  const [activeTab, setActiveTab] = useState<ModalTabId>('karyawan')

  // Tab 1: Karyawan & Periode
  const [salEmployeeId, setSalEmployeeId] = useState('')
  const [salSlipTitle, setSalSlipTitle] = useState('')
  const [salPayFrequency, setSalPayFrequency] = useState<PayFrequency>('monthly')
  const [salMonthPeriod, setSalMonthPeriod] = useState(getCurrentMonthStr)
  const [salPeriodStart, setSalPeriodStart] = useState(() => getWeekBounds(0).start)
  const [salPeriodEnd, setSalPeriodEnd] = useState(() => getWeekBounds(0).end)
  const [salNotes, setSalNotes] = useState('')

  // Tab 2: Rincian Item + Advanced COA
  const [items, setItems] = useState<DraftItem[]>([])
  const [showAdvancedCoa, setShowAdvancedCoa] = useState(false)

  // Tab 3: Pembayaran (1 Tahap atau 2 Tahap)
  const [payMode, setPayMode] = useState<'paid' | 'two_stage' | 'pending'>('paid')
  const [stage1Amount, setStage1Amount] = useState('')
  const [stage1AccountId, setStage1AccountId] = useState('')
  const [stage1Date, setStage1Date] = useState(getTodayStr)
  const [enableStage2, setEnableStage2] = useState(false)
  const [stage2Amount, setStage2Amount] = useState('')
  const [stage2AccountId, setStage2AccountId] = useState('')
  const [stage2Date, setStage2Date] = useState(getTodayStr)

  const [salEditReason, setSalEditReason] = useState('')
  const [salForceResetPayments, setSalForceResetPayments] = useState(false)
  const [salSubmitting, setSalSubmitting] = useState(false)
  const [salModalError, setSalModalError] = useState<string | null>(null)

  const defaultSalaryExpenseAcc = useMemo(() => {
    return (
      expenseAccounts.find(a => a.code === '503300') ||
      expenseAccounts.find(a => a.name.toLowerCase().includes('gaji')) ||
      null
    )
  }, [expenseAccounts])

  const selectedEmployee = useMemo(
    () => employees.find(e => e.id === salEmployeeId),
    [employees, salEmployeeId]
  )

  // Item totals
  const { totalEarnings, totalDeductions, netTotal, normalizedItems } = useMemo(() => {
    let earn = 0
    let ded = 0
    const norm: SalaryLineItem[] = []
    for (const it of items) {
      const q = parseFloat(it.qty) || 0
      const r = parseFloat(it.rate) || 0
      const sub = Math.max(0, Math.round(q * r))
      if (it.kind === 'deduction') {
        ded += sub
      } else {
        earn += sub
      }
      if (it.label.trim() && q > 0 && sub > 0) {
        norm.push({
          id: it.id,
          label: it.label.trim(),
          kind: it.kind,
          qty: q,
          unit: it.unit.trim() || 'unit',
          rate: Math.round(r),
          subtotal: sub,
          account_id: it.account_id || null
        })
      }
    }
    return {
      totalEarnings: earn,
      totalDeductions: ded,
      netTotal: Math.max(0, earn - ded),
      normalizedItems: norm
    }
  }, [items])

  // Infer payroll_type smoothly from slip items so existing filters & reports keep working
  const inferredPayrollType: PayrollType = useMemo(() => {
    if (editingSalary?.payroll_type && items.length === 0) {
      return editingSalary.payroll_type
    }
    const earningItems = items.filter(it => it.kind === 'earning' && it.label.trim())
    if (earningItems.length === 1) {
      const lbl = earningItems[0].label.toLowerCase()
      if (lbl.includes('makan') || lbl.includes('transport')) return 'meal_transport'
      if (lbl.includes('borongan') || lbl.includes('target')) return 'piece_rate'
      if (lbl.includes('bonus') || lbl.includes('komisi') || lbl.includes('thr')) return 'bonus'
    }
    return 'regular'
  }, [items, editingSalary])

  // One-Time Transition Guard (AGENTS.md Rule #18)
  useEffect(() => {
    const justOpened = isOpen && !prevIsOpenRef.current
    prevIsOpenRef.current = isOpen
    if (!justOpened) return

    setActiveTab('karyawan')
    setSalModalError(null)
    setSalForceResetPayments(false)

    if (editingSalary) {
      const activePays = getActivePaymentsList(editingSalary)
      const pFreq: PayFrequency = editingSalary.pay_frequency || 'monthly'

      setSalEmployeeId(editingSalary.employee_id)
      setSalSlipTitle(editingSalary.slip_title || '')
      setSalPayFrequency(pFreq)

      const cleanPeriod = String(editingSalary.period || '').split(' (Batal')[0].trim()
      if (pFreq === 'monthly') {
        setSalMonthPeriod(/^\d{4}-\d{2}$/.test(cleanPeriod) ? cleanPeriod : getCurrentMonthStr())
      }
      setSalPeriodStart(
        editingSalary.period_start ||
          (/^\d{4}-\d{2}-\d{2}$/.test(cleanPeriod) ? cleanPeriod : getWeekBounds(0).start)
      )
      setSalPeriodEnd(
        editingSalary.period_end ||
          (/^\d{4}-\d{2}-\d{2}$/.test(cleanPeriod) ? cleanPeriod : getWeekBounds(0).end)
      )
      setSalNotes(editingSalary.notes || '')

      const initItems = buildInitialDraftItemsFromSalary(editingSalary)
      setItems(initItems)
      setShowAdvancedCoa(initItems.some(it => Boolean(it.account_id)))

      const defaultAccId = paymentAccounts[0]?.id || ''
      if (editingSalary.payment_status === 'pending' || activePays.length === 0) {
        setPayMode('pending')
        setStage1Amount('')
        setStage1AccountId(defaultAccId)
        setStage1Date(getTodayStr())
        setEnableStage2(false)
        setStage2Amount('')
        setStage2AccountId(defaultAccId)
        setStage2Date(getTodayStr())
      } else if (activePays.length >= 2) {
        setPayMode('two_stage')
        setStage1Amount(String(activePays[0].amount))
        setStage1AccountId(activePays[0].payment_method_account_id || defaultAccId)
        setStage1Date(activePays[0].date || getTodayStr())
        setEnableStage2(true)
        const remainingStagesTotal = activePays.slice(1).reduce((s, p) => s + Number(p.amount || 0), 0)
        const lastPay = activePays[activePays.length - 1]
        setStage2Amount(String(remainingStagesTotal))
        setStage2AccountId(lastPay.payment_method_account_id || defaultAccId)
        setStage2Date(lastPay.date || getTodayStr())
      } else if (editingSalary.payment_status === 'partial') {
        setPayMode('two_stage')
        setStage1Amount(String(activePays[0].amount))
        setStage1AccountId(activePays[0].payment_method_account_id || defaultAccId)
        setStage1Date(activePays[0].date || getTodayStr())
        setEnableStage2(false)
        setStage2Amount('')
        setStage2AccountId(defaultAccId)
        setStage2Date(getTodayStr())
      } else {
        setPayMode('paid')
        setStage1Amount(String(activePays[0].amount))
        setStage1AccountId(activePays[0].payment_method_account_id || defaultAccId)
        setStage1Date(activePays[0].date || getTodayStr())
        setEnableStage2(false)
        setStage2Amount('')
        setStage2AccountId(defaultAccId)
        setStage2Date(getTodayStr())
      }

      setSalEditReason('Koreksi data gaji / pembayaran')
    } else {
      // New form defaults clean & empty per settings-modal-layout rule #5
      setSalEmployeeId('')
      setSalSlipTitle('')
      setSalPayFrequency('monthly')
      setSalMonthPeriod(getCurrentMonthStr())
      const wk = getWeekBounds(0)
      setSalPeriodStart(wk.start)
      setSalPeriodEnd(wk.end)
      setSalNotes('')
      setItems([])
      setShowAdvancedCoa(false)

      const defaultAccId = paymentAccounts[0]?.id || ''
      setPayMode('paid')
      setStage1Amount('')
      setStage1AccountId(defaultAccId)
      setStage1Date(getTodayStr())
      setEnableStage2(false)
      setStage2Amount('')
      setStage2AccountId(defaultAccId)
      setStage2Date(getTodayStr())
      setSalEditReason('')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, editingSalary])

  // Async metadata fill without wiping user-entered values
  useEffect(() => {
    if (!isOpen || paymentAccounts.length === 0) return
    if (!stage1AccountId) setStage1AccountId(paymentAccounts[0].id)
    if (!stage2AccountId) setStage2AccountId(paymentAccounts[0].id)
  }, [isOpen, paymentAccounts, stage1AccountId, stage2AccountId])

  // Sync payment state if payments are voided while modal stays open
  const prevVoidSigRef = useRef<string>('')
  useEffect(() => {
    if (!isOpen || !editingSalary) {
      prevVoidSigRef.current = ''
      return
    }
    const sig = `${editingSalary.id}:${editingSalary.payment_status}:${editingSalary.amount_paid}`
    if (prevVoidSigRef.current && prevVoidSigRef.current !== sig) {
      const activePays = getActivePaymentsList(editingSalary)
      if (activePays.length === 0) {
        setPayMode('pending')
        setStage1Amount('')
        setEnableStage2(false)
        setStage2Amount('')
      } else {
        setPayMode(editingSalary.payment_status === 'paid' && activePays.length === 1 ? 'paid' : 'two_stage')
        setStage1Amount(String(activePays[0].amount))
      }
      setSalForceResetPayments(false)
    }
    prevVoidSigRef.current = sig
  }, [isOpen, editingSalary])

  // Compute planned payment stages & total paid
  const plannedPayments = useMemo(() => {
    if (payMode === 'pending' || netTotal <= 0) return []
    if (payMode === 'paid') {
      return [
        {
          amount: netTotal,
          payment_method_account_id: stage1AccountId,
          date: stage1Date,
          notes: 'Pelunasan Gaji Saat Pencatatan'
        }
      ]
    }
    const list: Array<{
      amount: number
      payment_method_account_id: string
      date: string
      notes: string
    }> = []
    const amt1 = Math.round(parseFloat(stage1Amount) || 0)
    if (amt1 > 0) {
      list.push({
        amount: amt1,
        payment_method_account_id: stage1AccountId,
        date: stage1Date,
        notes: 'Pembayaran Tahap 1'
      })
    }
    if (enableStage2) {
      const amt2 = Math.round(parseFloat(stage2Amount) || 0)
      if (amt2 > 0) {
        list.push({
          amount: amt2,
          payment_method_account_id: stage2AccountId,
          date: stage2Date,
          notes: 'Pembayaran Tahap 2 (Pelunasan)'
        })
      }
    }
    return list
  }, [
    payMode,
    netTotal,
    stage1Amount,
    stage1AccountId,
    stage1Date,
    enableStage2,
    stage2Amount,
    stage2AccountId,
    stage2Date
  ])

  const plannedTotalPaid = useMemo(
    () => plannedPayments.reduce((s, p) => s + p.amount, 0),
    [plannedPayments]
  )
  const plannedOutstanding = Math.max(0, netTotal - plannedTotalPaid)

  // Live edit impact analysis
  const editImpactAnalysis = useMemo(() => {
    if (!editingSalary) return null
    const activePays = getActivePaymentsList(editingSalary)
    const currentPaid = activePays.reduce((s, p) => s + Number(p.amount || 0), 0)
    if (currentPaid <= 0) {
      return {
        hasActivePayments: false,
        requiresPaymentReset: false,
        currentPaid: 0,
        newAmount: netTotal,
        newRequestedPaid: plannedTotalPaid,
        newOutstanding: plannedOutstanding
      }
    }

    let paymentsDiffer = plannedPayments.length !== activePays.length
    if (!paymentsDiffer) {
      for (let i = 0; i < plannedPayments.length; i++) {
        const a = plannedPayments[i]
        const b = activePays[i]
        if (
          Math.abs(a.amount - (Number(b.amount) || 0)) > 0.01 ||
          a.payment_method_account_id !== b.payment_method_account_id ||
          a.date !== b.date
        ) {
          paymentsDiffer = true
          break
        }
      }
    }

    const requiresPaymentReset =
      salForceResetPayments ||
      salEmployeeId !== editingSalary.employee_id ||
      paymentsDiffer

    return {
      hasActivePayments: true,
      activePaymentsCount: activePays.length,
      currentPaid,
      requiresPaymentReset,
      newAmount: netTotal,
      newRequestedPaid: plannedTotalPaid,
      newOutstanding: Math.max(
        0,
        netTotal - (requiresPaymentReset ? plannedTotalPaid : currentPaid)
      )
    }
  }, [
    editingSalary,
    netTotal,
    plannedPayments,
    plannedTotalPaid,
    plannedOutstanding,
    salForceResetPayments,
    salEmployeeId
  ])

  // Accrual journal preview grouped by Expense Account COA
  const journalPreviewAccrual = useMemo(() => {
    const fallbackName = defaultSalaryExpenseAcc
      ? `(${defaultSalaryExpenseAcc.code}) ${defaultSalaryExpenseAcc.name}`
      : '(503300) Beban Gaji, Tunjangan & Upah'

    const map = new Map<string, { label: string; net: number }>()
    for (const it of normalizedItems) {
      const acc = it.account_id ? expenseAccounts.find(a => a.id === it.account_id) : null
      const key = acc ? acc.id : 'default'
      const label = acc ? `(${acc.code}) ${acc.name}` : fallbackName
      const delta = it.kind === 'deduction' ? -it.subtotal : it.subtotal
      const prev = map.get(key)
      map.set(key, { label, net: (prev?.net || 0) + delta })
    }

    return Array.from(map.values()).filter(v => v.net !== 0)
  }, [normalizedItems, expenseAccounts, defaultSalaryExpenseAcc])

  // Explicit helper button: Apply employee's compensation profile to form
  const handleApplyEmployeeProfile = () => {
    if (!selectedEmployee) return
    const empFreq = selectedEmployee.pay_frequency || 'monthly'
    const mappedFreq: PayFrequency = empFreq === 'piece_rate' ? 'adhoc' : (empFreq as PayFrequency)
    setSalPayFrequency(mappedFreq)

    if (mappedFreq === 'daily') {
      const t = getTodayStr()
      setSalPeriodStart(t)
      setSalPeriodEnd(t)
    } else if (mappedFreq === 'weekly' || mappedFreq === 'biweekly') {
      const b = getWeekBounds(0)
      setSalPeriodStart(b.start)
      setSalPeriodEnd(b.end)
    } else {
      setSalMonthPeriod(getCurrentMonthStr())
    }

    const baseRate = Number(selectedEmployee.base_rate || 0)
    const mealRate = Number(selectedEmployee.daily_allowance_rate || 0)
    const pieceRate = Number(selectedEmployee.piece_rate_default || 0)

    const nextItems: DraftItem[] = []
    if (empFreq === 'piece_rate' && pieceRate > 0) {
      nextItems.push({
        id: makeDraftId(),
        label: 'Upah Borongan',
        kind: 'earning',
        qty: '1',
        unit: selectedEmployee.default_unit_label || 'pcs',
        rate: String(pieceRate),
        account_id: ''
      })
    } else if (baseRate > 0) {
      nextItems.push({
        id: makeDraftId(),
        label: mappedFreq === 'monthly' ? 'Gaji Pokok' : 'Upah Pokok',
        kind: 'earning',
        qty: '1',
        unit: selectedEmployee.default_unit_label || 'bulan',
        rate: String(baseRate),
        account_id: ''
      })
    }
    if (mealRate > 0) {
      const mealQty = mappedFreq === 'weekly' ? '6' : '1'
      nextItems.push({
        id: makeDraftId(),
        label: 'Uang Makan',
        kind: 'earning',
        qty: mealQty,
        unit: 'hari',
        rate: String(mealRate),
        account_id: ''
      })
    }

    if (nextItems.length > 0) {
      setItems(nextItems)
    }
  }

  const handleAddPresetItem = (presetKey: string) => {
    if (presetKey === 'custom') {
      setItems(prev => [
        ...prev,
        {
          id: makeDraftId(),
          label: '',
          kind: 'earning',
          qty: '1',
          unit: 'unit',
          rate: '',
          account_id: ''
        }
      ])
      return
    }

    const preset = SALARY_ITEM_PRESETS.find(p => p.key === presetKey)
    if (!preset) return

    let defaultRate = ''
    let defaultUnit = preset.defaultUnit
    let defaultQty = '1'

    if (selectedEmployee) {
      if (presetKey === 'gaji_pokok' && Number(selectedEmployee.base_rate || 0) > 0) {
        defaultRate = String(selectedEmployee.base_rate)
        defaultUnit = selectedEmployee.default_unit_label || preset.defaultUnit
      } else if (presetKey === 'uang_makan' && Number(selectedEmployee.daily_allowance_rate || 0) > 0) {
        defaultRate = String(selectedEmployee.daily_allowance_rate)
        defaultQty = salPayFrequency === 'weekly' ? '6' : '1'
      } else if (presetKey === 'borongan' && Number(selectedEmployee.piece_rate_default || 0) > 0) {
        defaultRate = String(selectedEmployee.piece_rate_default)
      }
    }

    setItems(prev => [
      ...prev,
      {
        id: makeDraftId(),
        label: preset.label,
        kind: preset.kind,
        qty: defaultQty,
        unit: defaultUnit,
        rate: defaultRate,
        account_id: ''
      }
    ])
  }

  const handleUpdateItem = (id: string, patch: Partial<DraftItem>) => {
    setItems(prev => prev.map(it => (it.id === id ? { ...it, ...patch } : it)))
  }

  const handleRemoveItem = (id: string) => {
    setItems(prev => prev.filter(it => it.id !== id))
  }

  const handleFrequencyChange = (nextFreq: PayFrequency) => {
    setSalPayFrequency(nextFreq)
    if (nextFreq === 'daily') {
      const target = getTodayStr()
      setSalPeriodStart(target)
      setSalPeriodEnd(target)
    } else if (nextFreq === 'weekly' || nextFreq === 'biweekly') {
      const bounds = getWeekBounds(0)
      setSalPeriodStart(bounds.start)
      setSalPeriodEnd(bounds.end)
    } else if (nextFreq === 'monthly') {
      setSalMonthPeriod(getCurrentMonthStr())
    } else {
      const t = getTodayStr()
      setSalPeriodStart(t)
      setSalPeriodEnd(t)
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setSalModalError(null)

    if (!salEmployeeId) {
      setActiveTab('karyawan')
      setSalModalError('Silakan pilih karyawan penerima terlebih dahulu.')
      return
    }

    if (salPayFrequency === 'monthly' && !salMonthPeriod) {
      setActiveTab('karyawan')
      setSalModalError('Periode bulan/tahun wajib diisi.')
      return
    }
    if (salPayFrequency === 'daily' && !salPeriodStart) {
      setActiveTab('karyawan')
      setSalModalError('Tanggal kerja harian wajib diisi.')
      return
    }
    if (
      (salPayFrequency === 'weekly' || salPayFrequency === 'biweekly' || salPayFrequency === 'adhoc') &&
      (!salPeriodStart || !salPeriodEnd || salPeriodEnd < salPeriodStart)
    ) {
      setActiveTab('karyawan')
      setSalModalError('Rentang tanggal periode tidak valid (tanggal selesai harus >= tanggal mulai).')
      return
    }

    if (normalizedItems.length === 0 || netTotal <= 0) {
      setActiveTab('rincian')
      setSalModalError('Tambahkan minimal 1 item rincian gaji dengan total bersih lebih dari Rp 0.')
      return
    }

    if (payMode !== 'pending') {
      if (plannedPayments.length === 0) {
        setActiveTab('pembayaran')
        setSalModalError('Nominal pembayaran Tahap 1 harus lebih dari Rp 0.')
        return
      }
      if (plannedTotalPaid > netTotal) {
        setActiveTab('pembayaran')
        setSalModalError(
          `Total pembayaran (${formatCurrencyIDR(plannedTotalPaid)}) melebihi total slip (${formatCurrencyIDR(netTotal)}).`
        )
        return
      }
      for (let i = 0; i < plannedPayments.length; i++) {
        if (!plannedPayments[i].payment_method_account_id) {
          setActiveTab('pembayaran')
          setSalModalError(`Rekening Kas/Bank pada pembayaran Tahap ${i + 1} wajib dipilih.`)
          return
        }
        if (!plannedPayments[i].date) {
          setActiveTab('pembayaran')
          setSalModalError(`Tanggal bayar pada pembayaran Tahap ${i + 1} wajib diisi.`)
          return
        }
      }
    }

    const periodLabel =
      salPayFrequency === 'monthly'
        ? salMonthPeriod
        : salPayFrequency === 'daily' || salPeriodStart === salPeriodEnd
        ? salPeriodStart
        : `${salPeriodStart} s/d ${salPeriodEnd}`

    const derivedPayStatus: 'paid' | 'partial' | 'pending' =
      plannedTotalPaid <= 0 ? 'pending' : plannedOutstanding <= 0 ? 'paid' : 'partial'

    setSalSubmitting(true)
    try {
      const url = editingSalary
        ? `/api/employees/salary?id=${editingSalary.id}`
        : '/api/employees/salary'
      const method = editingSalary ? 'PUT' : 'POST'

      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          employee_id: salEmployeeId,
          slip_title: salSlipTitle.trim() || null,
          payroll_type: inferredPayrollType,
          pay_frequency: salPayFrequency,
          period: periodLabel,
          period_start: salPayFrequency === 'monthly' ? null : salPeriodStart,
          period_end:
            salPayFrequency === 'monthly'
              ? null
              : salPayFrequency === 'daily'
              ? salPeriodStart
              : salPeriodEnd,
          salary_items: normalizedItems.map(it => ({
            ...it,
            account_id: it.account_id || null
          })),
          notes: salNotes.trim() || null,
          amount: netTotal,
          payment_status: derivedPayStatus,
          payments: plannedPayments.map(p => ({
            amount: p.amount,
            payment_method_account_id: p.payment_method_account_id || null,
            date: p.date,
            notes: p.notes
          })),
          edit_reason: salEditReason || 'Koreksi Data Gaji',
          reset_payments: editImpactAnalysis?.requiresPaymentReset || false
        })
      })

      const data = await res.json().catch(() => null)
      if (!res.ok) {
        throw new Error(data?.error || 'Gagal menyimpan catatan penggajian.')
      }

      const empName =
        employees.find(emp => emp.id === salEmployeeId)?.name ||
        editingSalary?.employees?.name ||
        'Karyawan'

      onClose()
      await onSaved({
        data,
        isEdit: Boolean(editingSalary),
        employeeName: empName,
        periodLabel: data?.period || periodLabel,
        numAmount: netTotal,
        numAmountPaid: plannedTotalPaid
      })
    } catch (err: any) {
      setSalModalError(err.message)
    } finally {
      setSalSubmitting(false)
    }
  }

  const tabs: SettingsModalTab[] = [
    { id: 'karyawan', label: 'Karyawan & Periode', icon: '👤' },
    { id: 'rincian', label: `Rincian Item (${items.length})`, icon: '📋' },
    { id: 'pembayaran', label: 'Pembayaran', icon: '💳' },
    { id: 'jurnal', label: 'Jurnal', icon: '📒' }
  ]

  const accrualDateLabel =
    salPayFrequency === 'monthly'
      ? `Akhir ${salMonthPeriod}`
      : salPayFrequency === 'daily'
      ? salPeriodStart
      : salPeriodEnd

  return (
    <SettingsModal
      open={isOpen}
      onClose={onClose}
      title={editingSalary ? 'Edit & Koreksi Slip Payroll' : 'Catat Payroll / Upah Karyawan'}
      subtitle={
        editingSalary
          ? 'Perubahan rincian item & pembayaran tersinkron otomatis ke Buku Besar'
          : 'Susun item gaji custom (preset/manual), akun beban COA opsional, dan pembayaran hingga 2 tahap'
      }
      tabs={tabs}
      activeTab={activeTab}
      onTabChange={id => setActiveTab(id as ModalTabId)}
      onSubmit={handleSubmit}
      maxWidthClass="max-w-5xl"
      footer={
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <div>
              <span className="text-[10px] font-bold uppercase text-gray-400 mr-1.5">
                Total Bersih:
              </span>
              <span className="font-mono font-black text-gray-900 text-sm">
                {formatCurrencyIDR(netTotal)}
              </span>
            </div>
            {payMode !== 'pending' && netTotal > 0 && (
              <span className="text-[11px] font-semibold text-slate-600 bg-white border border-gray-200 px-2.5 py-0.5 rounded-full font-mono">
                Bayar: {formatCurrencyIDR(plannedTotalPaid)} • Sisa:{' '}
                {formatCurrencyIDR(plannedOutstanding)}
              </span>
            )}
          </div>

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 bg-white border border-gray-300 hover:bg-gray-50 text-gray-700 font-bold text-xs uppercase tracking-wider rounded-lg transition-all cursor-pointer"
            >
              Batal
            </button>
            <button
              type="submit"
              disabled={salSubmitting}
              className="px-5 py-2 bg-blue-600 hover:bg-blue-750 text-white font-bold text-xs uppercase tracking-wider rounded-lg shadow-sm transition-all disabled:opacity-50 cursor-pointer"
            >
              {salSubmitting
                ? 'Memproses Jurnal...'
                : editImpactAnalysis?.requiresPaymentReset
                ? 'Simpan & Koreksi Jurnal'
                : 'Simpan Slip'}
            </button>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        {salModalError && (
          <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold flex items-start gap-2.5">
            <span className="text-base leading-none">⚠️</span>
            <div>
              <div className="font-extrabold uppercase text-[10px] tracking-wider text-rose-800">
                Validasi Gagal
              </div>
              <div className="mt-0.5">{salModalError}</div>
            </div>
          </div>
        )}

        {/* SMART ACCOUNTING BANNER WHEN EDITING PAID/PARTIAL SALARY */}
        {editingSalary && editImpactAnalysis?.hasActivePayments && (
          <div
            className={`p-3.5 rounded-xl border space-y-2 transition-all ${
              editImpactAnalysis.requiresPaymentReset
                ? 'bg-amber-50/90 border-amber-200 text-amber-900'
                : 'bg-indigo-50/70 border-indigo-200 text-indigo-900'
            }`}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-sm">
                  {editImpactAnalysis.requiresPaymentReset ? '🔄' : '🛡️'}
                </span>
                <span className="text-[10px] font-black uppercase tracking-wider">
                  {editImpactAnalysis.requiresPaymentReset
                    ? 'Mode Koreksi Pembayaran Otomatis (Reversal & Re-entry)'
                    : `Pembayaran Aktif Terjaga: ${formatCurrencyIDR(editImpactAnalysis.currentPaid)}`}
                </span>
              </div>
              <button
                type="button"
                onClick={() => onOpenVoidPayment(editingSalary, null)}
                className="px-2.5 py-1 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg text-[10px] font-extrabold text-slate-700 uppercase shrink-0 cursor-pointer"
              >
                ↩️ Batal Bayar Saja
              </button>
            </div>

            {editImpactAnalysis.requiresPaymentReset && (
              <div className="text-[11px] font-medium space-y-1.5">
                <p>
                  Pembayaran lama ({formatCurrencyIDR(editImpactAnalysis.currentPaid)}) akan
                  dibalik otomatis dengan Jurnal Pembalik Kas/Bank, lalu diganti sesuai
                  pengaturan di tab Pembayaran.
                </p>
                <input
                  type="text"
                  placeholder="Alasan audit koreksi..."
                  className="w-full p-2 border border-amber-300 rounded-lg text-xs font-semibold text-slate-800 bg-white outline-none"
                  value={salEditReason}
                  onChange={e => setSalEditReason(e.target.value)}
                />
              </div>
            )}
          </div>
        )}

        {/* ═══ TAB 1: KARYAWAN & PERIODE ═══ */}
        {activeTab === 'karyawan' && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="block text-[10px] font-extrabold uppercase tracking-wider text-gray-500">
                    Karyawan Penerima *
                  </label>
                  {selectedEmployee && (
                    <button
                      type="button"
                      onClick={handleApplyEmployeeProfile}
                      className="text-[10px] font-bold text-blue-600 hover:text-blue-700 hover:underline cursor-pointer"
                    >
                      ✨ Pakai Profil Tarif
                    </button>
                  )}
                </div>
                <select
                  className="w-full p-2.5 border border-gray-300 rounded-lg text-xs font-semibold text-gray-700 focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 bg-white outline-none"
                  value={salEmployeeId}
                  onChange={e => setSalEmployeeId(e.target.value)}
                >
                  <option value="">-- Pilih Karyawan --</option>
                  {employees
                    .filter(e => e.status === 'active' || e.id === salEmployeeId)
                    .map(e => (
                      <option key={e.id} value={e.id}>
                        {e.name} ({e.position || 'Staf'}) —{' '}
                        {PAY_FREQUENCY_LABELS[e.pay_frequency || 'monthly']}
                      </option>
                    ))}
                </select>
              </div>

              <div className="space-y-1.5">
                <label className="block text-[10px] font-extrabold uppercase tracking-wider text-gray-500">
                  Judul / Label Slip (Opsional, Custom)
                </label>
                <input
                  type="text"
                  placeholder="Contoh: Gaji Mingguan W1, Uang Makan, Borongan Batch #3"
                  className="w-full p-2.5 border border-gray-300 rounded-lg text-xs font-semibold text-gray-700 focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 bg-white outline-none"
                  value={salSlipTitle}
                  onChange={e => setSalSlipTitle(e.target.value)}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label className="block text-[10px] font-extrabold uppercase tracking-wider text-gray-500">
                  Siklus Periode *
                </label>
                <select
                  className="w-full p-2.5 border border-gray-300 rounded-lg text-xs font-semibold text-gray-700 focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 bg-white outline-none"
                  value={salPayFrequency}
                  onChange={e => handleFrequencyChange(e.target.value as PayFrequency)}
                >
                  <option value="monthly">Bulanan (1 Bulan)</option>
                  <option value="weekly">Mingguan (Per Minggu)</option>
                  <option value="biweekly">2 Mingguan</option>
                  <option value="daily">Harian (1 Hari)</option>
                  <option value="adhoc">Insidental / Borongan Bebas</option>
                </select>
              </div>

              {salPayFrequency === 'monthly' && (
                <div className="space-y-1.5">
                  <label className="block text-[10px] font-extrabold uppercase tracking-wider text-gray-500">
                    Bulan & Tahun *
                  </label>
                  <input
                    type="month"
                    className="w-full p-2.5 border border-gray-300 rounded-lg text-xs font-semibold text-gray-700 focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 bg-white outline-none"
                    value={salMonthPeriod}
                    onChange={e => setSalMonthPeriod(e.target.value)}
                  />
                </div>
              )}

              {salPayFrequency === 'daily' && (
                <div className="space-y-1.5">
                  <label className="block text-[10px] font-extrabold uppercase tracking-wider text-gray-500">
                    Tanggal Kerja *
                  </label>
                  <input
                    type="date"
                    className="w-full p-2.5 border border-gray-300 rounded-lg text-xs font-semibold text-gray-700 focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 bg-white outline-none"
                    value={salPeriodStart}
                    onChange={e => {
                      setSalPeriodStart(e.target.value)
                      setSalPeriodEnd(e.target.value)
                    }}
                  />
                </div>
              )}
            </div>

            {(salPayFrequency === 'weekly' ||
              salPayFrequency === 'biweekly' ||
              salPayFrequency === 'adhoc') && (
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[10px] font-extrabold uppercase tracking-wider text-slate-500">
                    Rentang Tanggal Kerja *
                  </span>
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        const b = getWeekBounds(0)
                        setSalPeriodStart(b.start)
                        setSalPeriodEnd(b.end)
                      }}
                      className="px-2.5 py-1 bg-white hover:bg-blue-50 border border-slate-200 rounded text-[10px] font-bold text-slate-600 cursor-pointer"
                    >
                      Minggu Ini
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const b = getWeekBounds(-1)
                        setSalPeriodStart(b.start)
                        setSalPeriodEnd(b.end)
                      }}
                      className="px-2.5 py-1 bg-white hover:bg-blue-50 border border-slate-200 rounded text-[10px] font-bold text-slate-600 cursor-pointer"
                    >
                      Minggu Lalu
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const t = getTodayStr()
                        setSalPeriodStart(t)
                        setSalPeriodEnd(t)
                      }}
                      className="px-2.5 py-1 bg-white hover:bg-blue-50 border border-slate-200 rounded text-[10px] font-bold text-slate-600 cursor-pointer"
                    >
                      Hari Ini
                    </button>
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[9px] font-bold uppercase text-gray-500 mb-1">
                      Dari Tanggal
                    </label>
                    <input
                      type="date"
                      className="w-full p-2.5 border border-gray-300 rounded-lg text-xs font-semibold text-gray-700 bg-white outline-none"
                      value={salPeriodStart}
                      onChange={e => setSalPeriodStart(e.target.value)}
                    />
                  </div>
                  <div>
                    <label className="block text-[9px] font-bold uppercase text-gray-500 mb-1">
                      Sampai Tanggal (Tanggal Akrual Jurnal)
                    </label>
                    <input
                      type="date"
                      className="w-full p-2.5 border border-gray-300 rounded-lg text-xs font-semibold text-gray-700 bg-white outline-none"
                      value={salPeriodEnd}
                      onChange={e => setSalPeriodEnd(e.target.value)}
                    />
                  </div>
                </div>
              </div>
            )}

            <div className="space-y-1.5">
              <label className="block text-[10px] font-extrabold uppercase tracking-wider text-gray-500">
                Catatan Umum (Opsional)
              </label>
              <textarea
                rows={2}
                placeholder="Catatan tambahan untuk slip atau arsip HR..."
                className="w-full p-2.5 border border-gray-300 rounded-lg text-xs font-semibold text-gray-700 focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 bg-white outline-none resize-none"
                value={salNotes}
                onChange={e => setSalNotes(e.target.value)}
              />
            </div>

            <div className="flex justify-end pt-1">
              <button
                type="button"
                onClick={() => setActiveTab('rincian')}
                className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-lg text-xs font-bold cursor-pointer transition-colors"
              >
                Lanjut ke Rincian Item →
              </button>
            </div>
          </div>
        )}

        {/* ═══ TAB 2: RINCIAN ITEM (PRESET + MANUAL + ADVANCED COA) ═══ */}
        {activeTab === 'rincian' && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 border border-slate-200 rounded-xl p-3">
              <div>
                <div className="text-[11px] font-extrabold uppercase tracking-wider text-slate-700">
                  Tambah Item (Preset atau Input Manual)
                </div>
                <div className="text-[10px] text-slate-500">
                  Klik preset untuk langsung menambah baris ke daftar rincian di bawah.
                </div>
              </div>

              <label className="inline-flex items-center gap-2 cursor-pointer select-none bg-white border border-slate-200 px-3 py-1.5 rounded-lg">
                <input
                  type="checkbox"
                  checked={showAdvancedCoa}
                  onChange={e => setShowAdvancedCoa(e.target.checked)}
                  className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                />
                <span className="text-[11px] font-bold text-slate-700">
                  ⚙️ Mode Lanjutan: Pilih Akun COA
                </span>
              </label>
            </div>

            {/* Preset Bar */}
            <div className="flex flex-wrap gap-1.5">
              {SALARY_ITEM_PRESETS.map(p => (
                <button
                  key={p.key}
                  type="button"
                  onClick={() => handleAddPresetItem(p.key)}
                  className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-bold transition-all cursor-pointer ${
                    p.kind === 'deduction'
                      ? 'bg-rose-50 hover:bg-rose-100 border-rose-200 text-rose-700'
                      : 'bg-white hover:bg-blue-50 border-gray-200 text-gray-700 hover:border-blue-300'
                  }`}
                >
                  {p.icon} + {p.label}
                </button>
              ))}
              <button
                type="button"
                onClick={() => handleAddPresetItem('custom')}
                className="px-2.5 py-1.5 rounded-lg border border-dashed border-blue-400 bg-blue-50/60 hover:bg-blue-100/80 text-blue-700 text-[11px] font-bold transition-all cursor-pointer"
              >
                ✏️ + Item Custom
              </button>
            </div>

            {/* Vertical Itemized List */}
            {items.length === 0 ? (
              <div className="border-2 border-dashed border-gray-200 rounded-xl p-8 text-center space-y-2">
                <div className="text-sm font-bold text-gray-600">
                  Belum ada item rincian gaji
                </div>
                <p className="text-xs text-gray-400">
                  Pilih salah satu tombol preset di atas atau klik <strong>+ Item Custom</strong>{' '}
                  untuk menyusun komponen gaji, uang makan, borongan, bonus, atau potongan.
                </p>
              </div>
            ) : (
              <div className="space-y-2.5">
                {items.map((item, idx) => {
                  const qtyNum = parseFloat(item.qty) || 0
                  const rateNum = parseFloat(item.rate) || 0
                  const rowSubtotal = Math.max(0, Math.round(qtyNum * rateNum))
                  const isDeduction = item.kind === 'deduction'
                  const showCoaRow = showAdvancedCoa || Boolean(item.account_id)

                  return (
                    <div
                      key={item.id}
                      className={`p-3 rounded-xl border transition-colors ${
                        isDeduction
                          ? 'bg-rose-50/40 border-rose-200'
                          : 'bg-white border-gray-200'
                      }`}
                    >
                      <div className="grid grid-cols-12 gap-2 items-end">
                        {/* Jenis +/- */}
                        <div className="col-span-3 sm:col-span-2">
                          <label className="block text-[9px] font-bold uppercase text-gray-400 mb-1">
                            #{idx + 1} Tipe
                          </label>
                          <button
                            type="button"
                            onClick={() =>
                              handleUpdateItem(item.id, {
                                kind: isDeduction ? 'earning' : 'deduction'
                              })
                            }
                            className={`w-full py-2 px-2 rounded-lg text-[11px] font-extrabold border cursor-pointer transition-colors ${
                              isDeduction
                                ? 'bg-rose-100 border-rose-300 text-rose-800'
                                : 'bg-emerald-50 border-emerald-200 text-emerald-700'
                            }`}
                          >
                            {isDeduction ? '− Potong' : '+ Tambah'}
                          </button>
                        </div>

                        {/* Nama Item */}
                        <div className="col-span-9 sm:col-span-4">
                          <label className="block text-[9px] font-bold uppercase text-gray-400 mb-1">
                            Nama Item *
                          </label>
                          <input
                            type="text"
                            placeholder="Contoh: Uang Makan / Jahit Kemeja"
                            className="w-full p-2 border border-gray-300 rounded-lg text-xs font-semibold text-gray-800 bg-white outline-none focus:border-blue-500"
                            value={item.label}
                            onChange={e => handleUpdateItem(item.id, { label: e.target.value })}
                          />
                        </div>

                        {/* Qty */}
                        <div className="col-span-3 sm:col-span-1">
                          <label className="block text-[9px] font-bold uppercase text-gray-400 mb-1">
                            Qty
                          </label>
                          <input
                            type="number"
                            step="any"
                            min="0.01"
                            placeholder="1"
                            className="w-full p-2 border border-gray-300 rounded-lg text-xs font-semibold text-gray-800 bg-white outline-none font-mono"
                            value={item.qty}
                            onChange={e => handleUpdateItem(item.id, { qty: e.target.value })}
                          />
                        </div>

                        {/* Satuan */}
                        <div className="col-span-4 sm:col-span-1">
                          <label className="block text-[9px] font-bold uppercase text-gray-400 mb-1">
                            Satuan
                          </label>
                          <input
                            type="text"
                            placeholder="pcs"
                            className="w-full p-2 border border-gray-300 rounded-lg text-xs font-semibold text-gray-800 bg-white outline-none"
                            value={item.unit}
                            onChange={e => handleUpdateItem(item.id, { unit: e.target.value })}
                          />
                        </div>

                        {/* Tarif */}
                        <div className="col-span-5 sm:col-span-2">
                          <label className="block text-[9px] font-bold uppercase text-gray-400 mb-1">
                            Tarif (Rp)
                          </label>
                          <input
                            type="number"
                            min="0"
                            placeholder="0"
                            className="w-full p-2 border border-gray-300 rounded-lg text-xs font-semibold text-gray-800 bg-white outline-none font-mono"
                            value={item.rate}
                            onChange={e => handleUpdateItem(item.id, { rate: e.target.value })}
                          />
                        </div>

                        {/* Subtotal + Delete */}
                        <div className="col-span-12 sm:col-span-2 flex items-center justify-between sm:justify-end gap-2 pt-1 sm:pt-0">
                          <div className="text-right">
                            <div className="text-[9px] font-bold uppercase text-gray-400 sm:hidden">
                              Subtotal
                            </div>
                            <div
                              className={`text-xs font-black font-mono ${
                                isDeduction ? 'text-rose-700' : 'text-gray-900'
                              }`}
                            >
                              {isDeduction ? '−' : ''}
                              {formatCurrencyIDR(rowSubtotal)}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleRemoveItem(item.id)}
                            className="w-7 h-7 rounded-lg bg-gray-100 hover:bg-rose-100 text-gray-500 hover:text-rose-700 font-bold text-xs flex items-center justify-center cursor-pointer shrink-0"
                            title="Hapus item"
                          >
                            ✕
                          </button>
                        </div>
                      </div>

                      {/* Advanced Per-Item Expense Account Selector */}
                      {showCoaRow && (
                        <div className="mt-2.5 pt-2.5 border-t border-dashed border-gray-200 flex flex-col sm:flex-row sm:items-center gap-2">
                          <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 shrink-0">
                            📒 Akun Beban (COA):
                          </span>
                          <select
                            className="flex-1 p-1.5 border border-gray-300 rounded-lg text-[11px] font-semibold text-gray-700 bg-slate-50 outline-none focus:border-blue-500"
                            value={item.account_id}
                            onChange={e =>
                              handleUpdateItem(item.id, { account_id: e.target.value })
                            }
                          >
                            <option value="">
                              Default:{' '}
                              {defaultSalaryExpenseAcc
                                ? `(${defaultSalaryExpenseAcc.code}) ${defaultSalaryExpenseAcc.name}`
                                : '(503300) Beban Gaji, Tunjangan & Upah'}
                            </option>
                            {expenseAccounts.map(acc => (
                              <option key={acc.id} value={acc.id}>
                                ({acc.code}) {acc.name}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}

            {/* Summary Strip */}
            <div className="bg-slate-900 text-white rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap gap-5 text-xs">
                <div>
                  <div className="text-[9px] uppercase tracking-wider text-slate-400">
                    Total Pendapatan (+)
                  </div>
                  <div className="font-mono font-bold text-emerald-400">
                    {formatCurrencyIDR(totalEarnings)}
                  </div>
                </div>
                <div>
                  <div className="text-[9px] uppercase tracking-wider text-slate-400">
                    Total Potongan (−)
                  </div>
                  <div className="font-mono font-bold text-rose-400">
                    {formatCurrencyIDR(totalDeductions)}
                  </div>
                </div>
                <div>
                  <div className="text-[9px] uppercase tracking-wider text-slate-400">
                    Total Bersih (Take-Home Pay)
                  </div>
                  <div className="font-mono font-black text-base text-white">
                    {formatCurrencyIDR(netTotal)}
                  </div>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setActiveTab('pembayaran')}
                className="px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-xs font-bold cursor-pointer transition-colors"
              >
                Lanjut ke Pembayaran →
              </button>
            </div>
          </div>
        )}

        {/* ═══ TAB 3: PEMBAYARAN (1 ATAU 2 TAHAP) ═══ */}
        {activeTab === 'pembayaran' && (
          <div className="space-y-4">
            <div className="space-y-1.5">
              <label className="block text-[10px] font-extrabold uppercase tracking-wider text-gray-500">
                Metode / Tahapan Pembayaran
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <button
                  type="button"
                  onClick={() => setPayMode('paid')}
                  className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                    payMode === 'paid'
                      ? 'bg-emerald-50 border-emerald-500 ring-1 ring-emerald-500'
                      : 'bg-white border-gray-200 hover:bg-gray-50'
                  }`}
                >
                  <div className="text-xs font-extrabold text-gray-900">🟢 Lunas (1 Tahap)</div>
                  <div className="text-[10px] text-gray-500 mt-0.5">
                    Dibayar penuh sekali jalan dari 1 rekening.
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setPayMode('two_stage')
                    if (!stage1Amount && netTotal > 0) {
                      setStage1Amount(String(Math.round(netTotal / 2)))
                    }
                  }}
                  className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                    payMode === 'two_stage'
                      ? 'bg-indigo-50 border-indigo-500 ring-1 ring-indigo-500'
                      : 'bg-white border-gray-200 hover:bg-gray-50'
                  }`}
                >
                  <div className="text-xs font-extrabold text-gray-900">
                    🔵 2 Tahap / Sebagian
                  </div>
                  <div className="text-[10px] text-gray-500 mt-0.5">
                    DP / Cicilan Tahap 1, lalu Tahap 2 (sekarang atau nanti).
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => setPayMode('pending')}
                  className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                    payMode === 'pending'
                      ? 'bg-amber-50 border-amber-500 ring-1 ring-amber-500'
                      : 'bg-white border-gray-200 hover:bg-gray-50'
                  }`}
                >
                  <div className="text-xs font-extrabold text-gray-900">
                    🟡 Belum Dibayar
                  </div>
                  <div className="text-[10px] text-gray-500 mt-0.5">
                    Seluruh nominal dicatat ke Hutang Gaji (201100).
                  </div>
                </button>
              </div>
            </div>

            {payMode === 'paid' && (
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label className="block text-[10px] font-extrabold uppercase tracking-wider text-gray-500">
                    Tanggal Pembayaran Kas *
                  </label>
                  <input
                    type="date"
                    className="w-full p-2.5 border border-gray-300 rounded-lg text-xs font-semibold text-gray-700 bg-white outline-none"
                    value={stage1Date}
                    onChange={e => setStage1Date(e.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="block text-[10px] font-extrabold uppercase tracking-wider text-gray-500">
                    Sumber Dana (Kas/Bank) *
                  </label>
                  <select
                    className="w-full p-2.5 border border-gray-300 rounded-lg text-xs font-semibold text-gray-700 bg-white outline-none"
                    value={stage1AccountId}
                    onChange={e => setStage1AccountId(e.target.value)}
                  >
                    <option value="">-- Pilih Rekening --</option>
                    {paymentAccounts.map(acc => (
                      <option key={acc.id} value={acc.id}>
                        🏦 {acc.name} ({acc.code})
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}

            {payMode === 'two_stage' && (
              <div className="space-y-3">
                {/* Tahap 1 */}
                <div className="bg-indigo-50/40 border border-indigo-200 rounded-xl p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-black uppercase tracking-wider text-indigo-800">
                      Tahap 1 — Pembayaran Awal / DP
                    </span>
                    <span className="text-[10px] font-mono font-bold text-indigo-600">
                      Total Slip: {formatCurrencyIDR(netTotal)}
                    </span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-[9px] font-bold uppercase text-gray-500 mb-1">
                        Nominal Tahap 1 *
                      </label>
                      <input
                        type="number"
                        min="1"
                        placeholder="0"
                        className="w-full p-2.5 border border-gray-300 rounded-lg text-xs font-semibold text-gray-800 bg-white outline-none font-mono"
                        value={stage1Amount}
                        onChange={e => setStage1Amount(e.target.value)}
                      />
                    </div>
                    <div>
                      <label className="block text-[9px] font-bold uppercase text-gray-500 mb-1">
                        Tanggal Bayar *
                      </label>
                      <input
                        type="date"
                        className="w-full p-2.5 border border-gray-300 rounded-lg text-xs font-semibold text-gray-800 bg-white outline-none"
                        value={stage1Date}
                        onChange={e => setStage1Date(e.target.value)}
                      />
                    </div>
                    <div>
                      <label className="block text-[9px] font-bold uppercase text-gray-500 mb-1">
                        Rekening Kas/Bank *
                      </label>
                      <select
                        className="w-full p-2.5 border border-gray-300 rounded-lg text-xs font-semibold text-gray-800 bg-white outline-none"
                        value={stage1AccountId}
                        onChange={e => setStage1AccountId(e.target.value)}
                      >
                        <option value="">-- Pilih Rekening --</option>
                        {paymentAccounts.map(acc => (
                          <option key={acc.id} value={acc.id}>
                            🏦 {acc.name} ({acc.code})
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                </div>

                {/* Tahap 2 */}
                <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="inline-flex items-center gap-2 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={enableStage2}
                        onChange={e => {
                          const checked = e.target.checked
                          setEnableStage2(checked)
                          if (checked && !stage2Amount && netTotal > 0) {
                            const rem = Math.max(0, netTotal - (parseFloat(stage1Amount) || 0))
                            if (rem > 0) setStage2Amount(String(rem))
                          }
                        }}
                        className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                      />
                      <span className="text-[11px] font-black uppercase tracking-wider text-slate-700">
                        Tahap 2 — Catat Pelunasan Sekaligus
                      </span>
                    </label>

                    {!enableStage2 && (
                      <span className="text-[10px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 px-2.5 py-0.5 rounded-full">
                        Sisa {formatCurrencyIDR(plannedOutstanding)} masuk Hutang Gaji (201100)
                      </span>
                    )}
                  </div>

                  {enableStage2 && (
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
                      <div>
                        <div className="flex items-center justify-between mb-1">
                          <label className="block text-[9px] font-bold uppercase text-gray-500">
                            Nominal Tahap 2 *
                          </label>
                          <button
                            type="button"
                            onClick={() => {
                              const rem = Math.max(0, netTotal - (parseFloat(stage1Amount) || 0))
                              setStage2Amount(String(rem))
                            }}
                            className="text-[9px] font-bold text-blue-600 hover:underline cursor-pointer"
                          >
                            Isi Sisa
                          </button>
                        </div>
                        <input
                          type="number"
                          min="1"
                          placeholder="0"
                          className="w-full p-2.5 border border-gray-300 rounded-lg text-xs font-semibold text-gray-800 bg-white outline-none font-mono"
                          value={stage2Amount}
                          onChange={e => setStage2Amount(e.target.value)}
                        />
                      </div>
                      <div>
                        <label className="block text-[9px] font-bold uppercase text-gray-500 mb-1">
                          Tanggal Bayar Tahap 2 *
                        </label>
                        <input
                          type="date"
                          className="w-full p-2.5 border border-gray-300 rounded-lg text-xs font-semibold text-gray-800 bg-white outline-none"
                          value={stage2Date}
                          onChange={e => setStage2Date(e.target.value)}
                        />
                      </div>
                      <div>
                        <label className="block text-[9px] font-bold uppercase text-gray-500 mb-1">
                          Rekening Tahap 2 *
                        </label>
                        <select
                          className="w-full p-2.5 border border-gray-300 rounded-lg text-xs font-semibold text-gray-800 bg-white outline-none"
                          value={stage2AccountId}
                          onChange={e => setStage2AccountId(e.target.value)}
                        >
                          <option value="">-- Pilih Rekening --</option>
                          {paymentAccounts.map(acc => (
                            <option key={acc.id} value={acc.id}>
                              🏦 {acc.name} ({acc.code})
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

            <div className="flex justify-end pt-1">
              <button
                type="button"
                onClick={() => setActiveTab('jurnal')}
                className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-lg text-xs font-bold cursor-pointer transition-colors"
              >
                Lihat Pratinjau Jurnal →
              </button>
            </div>
          </div>
        )}

        {/* ═══ TAB 4: PRATINJAU JURNAL DOUBLE-ENTRY ═══ */}
        {activeTab === 'jurnal' && (
          <div className="space-y-4">
            {netTotal <= 0 ? (
              <div className="p-6 border border-dashed border-gray-200 rounded-xl text-center text-xs text-gray-400">
                Isi item rincian gaji terlebih dahulu pada tab <strong>Rincian Item</strong> untuk
                melihat pratinjau jurnal double-entry.
              </div>
            ) : (
              <>
                {/* Transaksi 1: Akrual */}
                <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <div>
                      <div className="text-[10px] font-black uppercase tracking-wider text-slate-600">
                        1. Jurnal Akrual Pengakuan Beban
                      </div>
                      <div className="text-[10px] text-slate-400 font-mono">
                        Tanggal Jurnal: {accrualDateLabel}
                      </div>
                    </div>
                    <span className="text-[10px] font-mono font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded">
                      Balanced ✓
                    </span>
                  </div>

                  <div className="bg-white border border-gray-200 rounded-lg p-3 text-[11px] font-mono space-y-1.5">
                    {journalPreviewAccrual.map((row, i) => (
                      <div key={i} className="flex justify-between gap-2">
                        <span className={row.net > 0 ? 'text-slate-800' : 'text-slate-500 pl-4'}>
                          {row.net > 0 ? 'Dr.' : 'Cr.'} {row.label}
                        </span>
                        <span className="font-bold text-slate-900 shrink-0">
                          {formatCurrencyIDR(Math.abs(row.net))}
                        </span>
                      </div>
                    ))}
                    <div className="flex justify-between gap-2 pl-4 text-amber-800 border-t border-dashed border-gray-100 pt-1.5">
                      <span>Cr. (201100) Hutang Gaji & Upah</span>
                      <span className="font-bold shrink-0">{formatCurrencyIDR(netTotal)}</span>
                    </div>
                  </div>
                </div>

                {/* Transaksi 2+: Pelunasan Kas/Bank */}
                {plannedPayments.length > 0 ? (
                  plannedPayments.map((pay, idx) => (
                    <div
                      key={idx}
                      className="bg-emerald-50/40 border border-emerald-200 rounded-xl p-4 space-y-2.5"
                    >
                      <div className="flex items-center justify-between">
                        <div>
                          <div className="text-[10px] font-black uppercase tracking-wider text-emerald-800">
                            {idx + 2}. Jurnal Pembayaran ({pay.notes})
                          </div>
                          <div className="text-[10px] text-emerald-600 font-mono">
                            Tanggal Bayar: {pay.date || '-'}
                          </div>
                        </div>
                        <span className="text-[10px] font-mono font-bold text-emerald-700 bg-white border border-emerald-200 px-2 py-0.5 rounded">
                          Balanced ✓
                        </span>
                      </div>

                      <div className="bg-white border border-emerald-100 rounded-lg p-3 text-[11px] font-mono space-y-1.5">
                        <div className="flex justify-between gap-2 text-slate-800">
                          <span>Dr. (201100) Hutang Gaji & Upah</span>
                          <span className="font-bold">{formatCurrencyIDR(pay.amount)}</span>
                        </div>
                        <div className="flex justify-between gap-2 pl-4 text-emerald-700">
                          <span>Cr. {getAccountName(pay.payment_method_account_id)}</span>
                          <span className="font-bold">{formatCurrencyIDR(pay.amount)}</span>
                        </div>
                      </div>
                    </div>
                  ))
                ) : (
                  <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 text-xs text-amber-800 font-medium">
                    Belum ada kas keluar — saldo{' '}
                    <span className="font-mono font-bold">{formatCurrencyIDR(netTotal)}</span> tetap
                    tercatat sebagai <strong>Hutang Gaji (201100)</strong> sampai dilunasi.
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </SettingsModal>
  )
}
