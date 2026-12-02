"use client"

import { useState, useEffect, useMemo, useRef } from 'react'
import { createPortal } from 'react-dom'
import { formatCurrencyIDR } from '@/app/accounting/utils'
import {
  type Employee,
  type Account,
  type SalaryPayment,
  type SalaryRecord,
  type PayrollType,
  type PayFrequency,
  PAYROLL_TYPE_META,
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

function getActivePaymentsList(sal: SalaryRecord | null): SalaryPayment[] {
  if (!sal?.salary_payments) return []
  return sal.salary_payments.filter(p => (p.status || 'active') === 'active')
}

function getDefaultUnitForTypeAndFreq(type: PayrollType, freq: PayFrequency): string {
  if (type === 'piece_rate') return 'pcs'
  if (type === 'meal_transport') return 'hari'
  if (type === 'bonus') return 'paket'
  switch (freq) {
    case 'daily':
      return 'hari'
    case 'weekly':
    case 'biweekly':
      return 'minggu'
    case 'adhoc':
      return 'kali'
    default:
      return 'bulan'
  }
}

export default function SalaryFormModal({
  isOpen,
  onClose,
  editingSalary,
  employees,
  paymentAccounts,
  getAccountName,
  onOpenVoidPayment,
  onSaved
}: SalaryFormModalProps) {
  const [mounted, setMounted] = useState(false)
  const prevIsOpenRef = useRef(false)

  // Form states
  const [salEmployeeId, setSalEmployeeId] = useState('')
  const [salPayrollType, setSalPayrollType] = useState<PayrollType>('regular')
  const [salPayFrequency, setSalPayFrequency] = useState<PayFrequency>('monthly')
  const [salMonthPeriod, setSalMonthPeriod] = useState(getCurrentMonthStr)
  const [salPeriodStart, setSalPeriodStart] = useState(() => getWeekBounds(0).start)
  const [salPeriodEnd, setSalPeriodEnd] = useState(() => getWeekBounds(0).end)

  // Calculator breakdown states
  const [salWorkUnits, setSalWorkUnits] = useState('1')
  const [salUnitLabel, setSalUnitLabel] = useState('bulan')
  const [salRatePerUnit, setSalRatePerUnit] = useState('')
  const [salAllowances, setSalAllowances] = useState('0')
  const [salDeductions, setSalDeductions] = useState('0')
  const [salAmount, setSalAmount] = useState('')
  const [salNotes, setSalNotes] = useState('')

  // Payment states
  const [salStatus, setSalStatus] = useState<'paid' | 'pending' | 'partial' | 'cancelled'>('paid')
  const [salAmountPaid, setSalAmountPaid] = useState('')
  const [salAccountId, setSalAccountId] = useState('')
  const [salPaymentDate, setSalPaymentDate] = useState(getTodayStr)
  const [salEditReason, setSalEditReason] = useState('')
  const [salForceResetPayments, setSalForceResetPayments] = useState(false)

  const [salSubmitting, setSalSubmitting] = useState(false)
  const [salModalError, setSalModalError] = useState<string | null>(null)

  useEffect(() => {
    setMounted(true)
  }, [])

  const applyEmployeeDefaults = (
    emp: Employee | undefined,
    nextType: PayrollType,
    overrideFreq?: PayFrequency
  ) => {
    if (!emp) return
    const empFreq = emp.pay_frequency || 'monthly'
    let targetFreq: PayFrequency = overrideFreq || 'monthly'

    if (!overrideFreq) {
      if (nextType === 'piece_rate') {
        targetFreq = 'adhoc'
      } else if (nextType === 'bonus') {
        targetFreq = 'adhoc'
      } else if (nextType === 'meal_transport') {
        targetFreq = empFreq === 'daily' ? 'daily' : 'weekly'
      } else {
        targetFreq = empFreq === 'piece_rate' ? 'weekly' : (empFreq as PayFrequency)
      }
    }

    setSalPayFrequency(targetFreq)

    if (targetFreq === 'daily') {
      const today = getTodayStr()
      setSalPeriodStart(today)
      setSalPeriodEnd(today)
    } else if (targetFreq === 'weekly' || targetFreq === 'biweekly' || targetFreq === 'adhoc') {
      const bounds = getWeekBounds(0)
      setSalPeriodStart(bounds.start)
      setSalPeriodEnd(targetFreq === 'adhoc' ? getTodayStr() : bounds.end)
      if (targetFreq === 'adhoc') setSalPeriodStart(getTodayStr())
    } else {
      setSalMonthPeriod(getCurrentMonthStr())
    }

    if (nextType === 'meal_transport') {
      const dailyMeal = Number(emp.daily_allowance_rate || 0)
      const defaultDays = targetFreq === 'daily' ? 1 : 6
      setSalWorkUnits(String(defaultDays))
      setSalUnitLabel('hari')
      setSalAllowances('0')
      setSalDeductions('0')
      if (dailyMeal > 0) {
        setSalRatePerUnit(String(dailyMeal))
        setSalAmount(String(Math.round(defaultDays * dailyMeal)))
      } else {
        setSalRatePerUnit('')
        setSalAmount('')
      }
      return
    }

    if (nextType === 'piece_rate') {
      const pRate = Number(emp.piece_rate_default || 0)
      setSalWorkUnits('1')
      setSalUnitLabel(emp.default_unit_label && empFreq === 'piece_rate' ? emp.default_unit_label : 'pcs')
      setSalAllowances('0')
      setSalDeductions('0')
      if (pRate > 0) {
        setSalRatePerUnit(String(pRate))
        setSalAmount(String(Math.round(pRate)))
      } else {
        setSalRatePerUnit('')
        setSalAmount('')
      }
      return
    }

    if (nextType === 'bonus') {
      setSalWorkUnits('1')
      setSalUnitLabel('paket')
      setSalRatePerUnit('')
      setSalAllowances('0')
      setSalDeductions('0')
      setSalAmount('')
      return
    }

    // regular
    const baseRate = Number(emp.base_rate || 0)
    const defaultUnits = targetFreq === 'weekly' && empFreq === 'daily' ? 6 : 1
    const unitLabel =
      emp.default_unit_label || getDefaultUnitForTypeAndFreq('regular', targetFreq)
    setSalWorkUnits(String(defaultUnits))
    setSalUnitLabel(unitLabel)
    setSalAllowances('0')
    setSalDeductions('0')
    if (baseRate > 0) {
      setSalRatePerUnit(String(baseRate))
      setSalAmount(String(Math.round(defaultUnits * baseRate)))
    } else {
      setSalRatePerUnit('')
      setSalAmount('')
    }
  }

  // One-Time Transition Guard (AGENTS.md Rule #18): reset inputs ONLY when modal opens
  useEffect(() => {
    const justOpened = isOpen && !prevIsOpenRef.current
    prevIsOpenRef.current = isOpen
    if (!justOpened) return

    setSalModalError(null)
    setSalForceResetPayments(false)

    if (editingSalary) {
      const activePays = getActivePaymentsList(editingSalary)
      const lastActivePay = activePays.length > 0 ? activePays[activePays.length - 1] : null
      const pType: PayrollType = editingSalary.payroll_type || 'regular'
      const pFreq: PayFrequency = editingSalary.pay_frequency || 'monthly'

      setSalEmployeeId(editingSalary.employee_id)
      setSalPayrollType(pType)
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

      const units = Number(editingSalary.work_units) > 0 ? Number(editingSalary.work_units) : 1
      const allow = Number(editingSalary.allowances) || 0
      const deduct = Number(editingSalary.deductions) || 0
      const rate =
        Number(editingSalary.rate_per_unit) > 0
          ? Number(editingSalary.rate_per_unit)
          : Math.max(0, Math.round((Number(editingSalary.amount) - allow + deduct) / units))

      setSalWorkUnits(String(units))
      setSalUnitLabel(editingSalary.unit_label || getDefaultUnitForTypeAndFreq(pType, pFreq))
      setSalRatePerUnit(rate > 0 ? String(rate) : '')
      setSalAllowances(String(allow))
      setSalDeductions(String(deduct))
      setSalAmount(String(editingSalary.amount))
      setSalNotes(editingSalary.notes || '')

      setSalStatus(editingSalary.payment_status)
      setSalAmountPaid(String(editingSalary.amount_paid || ''))
      setSalAccountId(
        lastActivePay?.payment_method_account_id ||
          editingSalary.payment_account_id ||
          paymentAccounts[0]?.id ||
          ''
      )
      setSalPaymentDate(
        lastActivePay?.date ||
          (editingSalary.paid_at ? editingSalary.paid_at.split('T')[0] : getTodayStr())
      )
      setSalEditReason('Koreksi data gaji / pembayaran')
    } else {
      const defaultEmp = employees.find(e => e.status === 'active') || employees[0]
      setSalEmployeeId(defaultEmp?.id || '')
      setSalPayrollType('regular')
      setSalNotes('')
      setSalStatus('paid')
      setSalAmountPaid('')
      setSalAccountId(paymentAccounts[0]?.id || '')
      setSalPaymentDate(getTodayStr())
      setSalEditReason('')

      if (defaultEmp) {
        applyEmployeeDefaults(defaultEmp, 'regular')
      } else {
        setSalPayFrequency('monthly')
        setSalMonthPeriod(getCurrentMonthStr())
        setSalWorkUnits('1')
        setSalUnitLabel('bulan')
        setSalRatePerUnit('')
        setSalAllowances('0')
        setSalDeductions('0')
        setSalAmount('')
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, editingSalary])

  // Async metadata fill without wiping user-entered values
  useEffect(() => {
    if (isOpen && paymentAccounts.length > 0 && !salAccountId) {
      setSalAccountId(paymentAccounts[0].id)
    }
  }, [isOpen, paymentAccounts, salAccountId])

  // Sync payment status if a payment is voided while this modal is open
  const prevVoidSigRef = useRef<string>('')
  useEffect(() => {
    if (!isOpen || !editingSalary) {
      prevVoidSigRef.current = ''
      return
    }
    const sig = `${editingSalary.id}:${editingSalary.payment_status}:${editingSalary.amount_paid}`
    if (prevVoidSigRef.current && prevVoidSigRef.current !== sig) {
      setSalStatus(editingSalary.payment_status)
      setSalAmountPaid(String(editingSalary.amount_paid || 0))
      setSalForceResetPayments(false)
    }
    prevVoidSigRef.current = sig
  }, [isOpen, editingSalary])

  // Live analysis of what happens when editing an existing salary
  const editImpactAnalysis = useMemo(() => {
    if (!editingSalary) return null
    const activePays = getActivePaymentsList(editingSalary)
    const currentPaid = activePays.reduce((s, p) => s + Number(p.amount || 0), 0)
    if (currentPaid <= 0) {
      return {
        hasActivePayments: false,
        requiresPaymentReset: false,
        currentPaid: 0,
        newAmount: parseFloat(salAmount) || 0,
        newRequestedPaid: 0,
        newOutstanding: parseFloat(salAmount) || 0
      }
    }

    const parsedNewAmount = parseFloat(salAmount) || 0
    const parsedRequestedPaid =
      salStatus === 'paid'
        ? parsedNewAmount
        : salStatus === 'pending'
        ? 0
        : parseFloat(salAmountPaid) || 0

    const singlePay = activePays.length === 1 ? activePays[0] : null
    const accountChanged =
      singlePay && salAccountId && singlePay.payment_method_account_id !== salAccountId
    const dateChanged = singlePay && salPaymentDate && singlePay.date !== salPaymentDate

    const requiresPaymentReset =
      salForceResetPayments ||
      salStatus === 'pending' ||
      parsedNewAmount < currentPaid - 0.01 ||
      salEmployeeId !== editingSalary.employee_id ||
      Math.abs(parsedRequestedPaid - currentPaid) > 0.01 ||
      Boolean(accountChanged) ||
      Boolean(dateChanged)

    return {
      hasActivePayments: true,
      activePaymentsCount: activePays.length,
      currentPaid,
      requiresPaymentReset,
      newAmount: parsedNewAmount,
      newRequestedPaid: parsedRequestedPaid,
      newOutstanding: Math.max(
        0,
        parsedNewAmount - (requiresPaymentReset ? parsedRequestedPaid : currentPaid)
      )
    }
  }, [
    editingSalary,
    salAmount,
    salStatus,
    salAmountPaid,
    salAccountId,
    salPaymentDate,
    salEmployeeId,
    salForceResetPayments
  ])

  const syncTotalFromBreakdown = (
    nextUnits: string,
    nextRate: string,
    nextAllow: string,
    nextDeduct: string
  ) => {
    const u = parseFloat(nextUnits) || 0
    const r = parseFloat(nextRate) || 0
    const a = parseFloat(nextAllow) || 0
    const d = parseFloat(nextDeduct) || 0
    const total = Math.max(0, Math.round(u * r + a - d))
    if (r > 0 || a > 0) {
      const nextStr = total > 0 ? String(total) : ''
      setSalAmount(nextStr)
      if (
        editingSalary &&
        editImpactAnalysis?.hasActivePayments &&
        !salForceResetPayments
      ) {
        if (total > editImpactAnalysis.currentPaid) {
          setSalStatus('partial')
          setSalAmountPaid(String(editImpactAnalysis.currentPaid))
        } else if (Math.abs(total - editImpactAnalysis.currentPaid) <= 0.01) {
          setSalStatus('paid')
          setSalAmountPaid(String(total))
        }
      }
    }
  }

  const handleEmployeeChange = (newEmpId: string) => {
    setSalEmployeeId(newEmpId)
    if (!editingSalary) {
      const emp = employees.find(e => e.id === newEmpId)
      applyEmployeeDefaults(emp, salPayrollType)
    }
  }

  const handlePayrollTypeChange = (nextType: PayrollType) => {
    setSalPayrollType(nextType)
    if (!editingSalary) {
      const emp = employees.find(e => e.id === salEmployeeId)
      applyEmployeeDefaults(emp, nextType)
    } else {
      setSalUnitLabel(getDefaultUnitForTypeAndFreq(nextType, salPayFrequency))
    }
  }

  const handleFrequencyChange = (nextFreq: PayFrequency) => {
    setSalPayFrequency(nextFreq)
    if (nextFreq === 'daily') {
      const target = salPeriodStart || getTodayStr()
      setSalPeriodStart(target)
      setSalPeriodEnd(target)
      if (!editingSalary) {
        setSalUnitLabel(salPayrollType === 'piece_rate' ? 'pcs' : 'hari')
        if (salPayrollType !== 'piece_rate') {
          setSalWorkUnits('1')
          syncTotalFromBreakdown('1', salRatePerUnit, salAllowances, salDeductions)
        }
      }
    } else if (nextFreq === 'weekly' || nextFreq === 'biweekly') {
      const bounds = getWeekBounds(0)
      setSalPeriodStart(bounds.start)
      setSalPeriodEnd(bounds.end)
      if (!editingSalary && salPayrollType === 'regular') {
        setSalUnitLabel(getDefaultUnitForTypeAndFreq(salPayrollType, nextFreq))
      }
    } else if (nextFreq === 'monthly') {
      setSalMonthPeriod(getCurrentMonthStr())
      if (!editingSalary && salPayrollType === 'regular') {
        setSalWorkUnits('1')
        setSalUnitLabel('bulan')
      }
    } else {
      const today = getTodayStr()
      setSalPeriodStart(today)
      setSalPeriodEnd(today)
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setSalModalError(null)

    if (!salEmployeeId) {
      setSalModalError('Silakan pilih karyawan penerima terlebih dahulu.')
      return
    }

    if (salPayFrequency === 'monthly' && !salMonthPeriod) {
      setSalModalError('Periode bulan/tahun wajib diisi.')
      return
    }
    if (salPayFrequency === 'daily' && !salPeriodStart) {
      setSalModalError('Tanggal kerja harian wajib diisi.')
      return
    }
    if (
      (salPayFrequency === 'weekly' || salPayFrequency === 'biweekly' || salPayFrequency === 'adhoc') &&
      (!salPeriodStart || !salPeriodEnd || salPeriodEnd < salPeriodStart)
    ) {
      setSalModalError('Rentang tanggal periode tidak valid (tanggal selesai harus >= tanggal mulai).')
      return
    }

    const numAmount = parseFloat(salAmount)
    if (!Number.isFinite(numAmount) || numAmount <= 0) {
      setSalModalError('Total nominal gaji harus valid dan lebih dari Rp 0.')
      return
    }

    const numWorkUnits = parseFloat(salWorkUnits) || 1
    const numAllowances = parseFloat(salAllowances) || 0
    const numDeductions = parseFloat(salDeductions) || 0
    const numRatePerUnit =
      parseFloat(salRatePerUnit) > 0
        ? parseFloat(salRatePerUnit)
        : Math.max(0, Math.round((numAmount - numAllowances + numDeductions) / numWorkUnits))

    const numAmountPaid =
      salStatus === 'paid'
        ? numAmount
        : salStatus === 'pending'
        ? 0
        : parseFloat(salAmountPaid)

    if (salStatus === 'partial') {
      if (!Number.isFinite(numAmountPaid) || numAmountPaid <= 0 || numAmountPaid >= numAmount) {
        setSalModalError(
          'Untuk status Dibayar Sebagian, nominal terbayar harus lebih dari Rp 0 dan kurang dari total gaji.'
        )
        return
      }
    }

    if ((salStatus === 'paid' || salStatus === 'partial') && !salAccountId) {
      setSalModalError('Silakan pilih akun Sumber Dana (Kas/Bank) untuk pembayaran.')
      return
    }

    const periodLabel =
      salPayFrequency === 'monthly'
        ? salMonthPeriod
        : salPayFrequency === 'daily' || salPeriodStart === salPeriodEnd
        ? salPeriodStart
        : `${salPeriodStart} s/d ${salPeriodEnd}`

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
          payroll_type: salPayrollType,
          pay_frequency: salPayFrequency,
          period: periodLabel,
          period_start: salPayFrequency === 'monthly' ? null : salPeriodStart,
          period_end:
            salPayFrequency === 'monthly'
              ? null
              : salPayFrequency === 'daily'
              ? salPeriodStart
              : salPeriodEnd,
          work_units: numWorkUnits,
          unit_label: salUnitLabel.trim() || getDefaultUnitForTypeAndFreq(salPayrollType, salPayFrequency),
          rate_per_unit: numRatePerUnit,
          allowances: numAllowances,
          deductions: numDeductions,
          notes: salNotes.trim() || null,
          amount: Math.round(numAmount),
          payment_status: salStatus,
          payment_account_id:
            salStatus === 'paid' || salStatus === 'partial' ? salAccountId || null : null,
          amount_paid: numAmountPaid,
          payment_date:
            salStatus === 'paid' || salStatus === 'partial' ? salPaymentDate || null : null,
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
        numAmount: Math.round(numAmount),
        numAmountPaid
      })
    } catch (err: any) {
      setSalModalError(err.message)
    } finally {
      setSalSubmitting(false)
    }
  }

  if (!isOpen || !mounted) return null

  const typeMeta = PAYROLL_TYPE_META[salPayrollType]

  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm">
      <div className="w-full max-w-xl bg-white border border-gray-200 rounded-2xl shadow-xl overflow-hidden flex flex-col max-h-[92vh] animate-in fade-in zoom-in-95 duration-150">
        <div className="bg-gray-50 border-b border-gray-150 px-6 py-4 flex justify-between items-center shrink-0">
          <div>
            <h3 className="font-extrabold text-sm uppercase text-gray-900 tracking-tight">
              {editingSalary ? 'Edit & Koreksi Catatan Payroll' : 'Catat Payroll / Upah Karyawan'}
            </h3>
            <p className="text-[10px] font-semibold text-slate-400 mt-0.5">
              {editingSalary
                ? 'Sistem otomatis menyinkronkan Jurnal Akrual & Jurnal Pembalik Kas'
                : 'Mendukung Gaji Bulanan, Mingguan, Harian, Uang Makan Terpisah & Borongan'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-gray-400 hover:text-gray-600 font-bold text-xs cursor-pointer"
          >
            ✕
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-4 overflow-y-auto">
          {salModalError && (
            <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold flex items-start gap-2.5">
              <span className="text-base leading-none">⚠️</span>
              <div className="space-y-1">
                <div className="font-extrabold uppercase text-[10px] tracking-wider text-rose-800">
                  Validasi Gagal
                </div>
                <div>{salModalError}</div>
              </div>
            </div>
          )}

          {/* SMART ACCOUNTING STATUS BANNER WHEN EDITING PAID/PARTIAL SALARY */}
          {editingSalary && editImpactAnalysis?.hasActivePayments && (
            <div
              className={`p-4 rounded-xl border space-y-2.5 transition-all ${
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
                      : `Memiliki Pembayaran Aktif: ${formatCurrencyIDR(editImpactAnalysis.currentPaid)}`}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => onOpenVoidPayment(editingSalary, null)}
                  className="px-2.5 py-1 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg text-[10px] font-extrabold text-slate-700 uppercase shadow-2xs shrink-0 cursor-pointer"
                >
                  ↩️ Batal Bayar Saja
                </button>
              </div>

              {editImpactAnalysis.requiresPaymentReset ? (
                <div className="text-[11px] font-medium leading-relaxed space-y-1.5">
                  <p>
                    Perubahan yang Anda pilih akan <strong>membatalkan otomatis</strong>{' '}
                    pembayaran lama sebesar{' '}
                    <span className="font-mono font-bold underline">
                      {formatCurrencyIDR(editImpactAnalysis.currentPaid)}
                    </span>{' '}
                    dengan menerbitkan <strong>Jurnal Pembalik Kas/Bank</strong>, lalu
                    menerapkan konfigurasi gaji & pembayaran yang baru.
                  </p>
                  <div className="pt-1">
                    <label className="block text-[9px] font-extrabold uppercase tracking-wider text-amber-800 mb-1">
                      Catatan Audit Koreksi
                    </label>
                    <input
                      type="text"
                      placeholder="Contoh: Koreksi rekening bank & nominal gaji"
                      className="w-full p-2 border border-amber-300 rounded-lg text-xs font-semibold text-slate-800 bg-white outline-none"
                      value={salEditReason}
                      onChange={e => setSalEditReason(e.target.value)}
                    />
                  </div>
                </div>
              ) : (
                <p className="text-[11px] font-medium leading-relaxed">
                  Pembayaran yang sudah masuk sebesar{' '}
                  <span className="font-mono font-bold">
                    {formatCurrencyIDR(editImpactAnalysis.currentPaid)}
                  </span>{' '}
                  tetap dipertahankan. Jurnal Beban Gaji akan diperbarui menjadi{' '}
                  <span className="font-mono font-bold">
                    {formatCurrencyIDR(editImpactAnalysis.newAmount)}
                  </span>{' '}
                  (Sisa Hutang Gaji:{' '}
                  <span className="font-mono font-bold">
                    {formatCurrencyIDR(editImpactAnalysis.newOutstanding)}
                  </span>
                  ).
                </p>
              )}
            </div>
          )}

          {/* Karyawan */}
          <div className="space-y-1.5">
            <label className="block text-[10px] font-extrabold uppercase tracking-wider text-gray-400">
              Karyawan Penerima *
            </label>
            <select
              required
              className="w-full p-2.5 border border-gray-300 rounded-lg text-xs font-semibold text-gray-700 focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 bg-white outline-none"
              value={salEmployeeId}
              onChange={e => handleEmployeeChange(e.target.value)}
            >
              <option value="">-- Pilih Karyawan --</option>
              {employees
                .filter(e => e.status === 'active' || e.id === salEmployeeId)
                .map(e => (
                  <option key={e.id} value={e.id}>
                    {e.name} ({e.position || 'Staf'}) — {PAY_FREQUENCY_LABELS[e.pay_frequency || 'monthly']}
                  </option>
                ))}
            </select>
          </div>

          {/* Jenis Slip */}
          <div className="space-y-1.5">
            <label className="block text-[10px] font-extrabold uppercase tracking-wider text-gray-400">
              Jenis Slip Pembayaran *
            </label>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {(['regular', 'meal_transport', 'piece_rate', 'bonus'] as PayrollType[]).map(typeKey => {
                const meta = PAYROLL_TYPE_META[typeKey]
                const active = salPayrollType === typeKey
                return (
                  <button
                    key={typeKey}
                    type="button"
                    onClick={() => handlePayrollTypeChange(typeKey)}
                    className={`px-2.5 py-2 rounded-lg border text-[11px] font-bold transition-all cursor-pointer flex items-center justify-center gap-1.5 ${
                      active
                        ? 'bg-slate-900 border-slate-900 text-white shadow-xs'
                        : 'bg-white border-gray-200 text-gray-600 hover:bg-gray-50'
                    }`}
                  >
                    <span>{meta.icon}</span>
                    <span>{meta.shortLabel}</span>
                  </button>
                )
              })}
            </div>
          </div>

          {/* Siklus & Periode */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <div className="space-y-1.5">
              <label className="block text-[10px] font-extrabold uppercase tracking-wider text-gray-400">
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
                <option value="adhoc">Insidental / Batch Bebas</option>
              </select>
            </div>

            {salPayFrequency === 'monthly' && (
              <div className="space-y-1.5">
                <label className="block text-[10px] font-extrabold uppercase tracking-wider text-gray-400">
                  Bulan & Tahun *
                </label>
                <input
                  type="month"
                  required
                  className="w-full p-2.5 border border-gray-300 rounded-lg text-xs font-semibold text-gray-700 focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 bg-white outline-none"
                  value={salMonthPeriod}
                  onChange={e => setSalMonthPeriod(e.target.value)}
                />
              </div>
            )}

            {salPayFrequency === 'daily' && (
              <div className="space-y-1.5">
                <label className="block text-[10px] font-extrabold uppercase tracking-wider text-gray-400">
                  Tanggal Kerja *
                </label>
                <input
                  type="date"
                  required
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

          {/* Date Range Picker for Weekly / Biweekly / Adhoc */}
          {(salPayFrequency === 'weekly' ||
            salPayFrequency === 'biweekly' ||
            salPayFrequency === 'adhoc') && (
            <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 space-y-2.5">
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
                    className="px-2 py-1 bg-white hover:bg-blue-50 border border-slate-200 rounded text-[10px] font-bold text-slate-600 cursor-pointer"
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
                    className="px-2 py-1 bg-white hover:bg-blue-50 border border-slate-200 rounded text-[10px] font-bold text-slate-600 cursor-pointer"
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
                    className="px-2 py-1 bg-white hover:bg-blue-50 border border-slate-200 rounded text-[10px] font-bold text-slate-600 cursor-pointer"
                  >
                    Hari Ini
                  </button>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[9px] font-bold uppercase text-gray-400 mb-1">
                    Dari Tanggal
                  </label>
                  <input
                    type="date"
                    required
                    className="w-full p-2 border border-gray-300 rounded-lg text-xs font-semibold text-gray-700 bg-white outline-none"
                    value={salPeriodStart}
                    onChange={e => setSalPeriodStart(e.target.value)}
                  />
                </div>
                <div>
                  <label className="block text-[9px] font-bold uppercase text-gray-400 mb-1">
                    Sampai Tanggal (Tgl Akrual)
                  </label>
                  <input
                    type="date"
                    required
                    className="w-full p-2 border border-gray-300 rounded-lg text-xs font-semibold text-gray-700 bg-white outline-none"
                    value={salPeriodEnd}
                    onChange={e => setSalPeriodEnd(e.target.value)}
                  />
                </div>
              </div>
            </div>
          )}

          {/* Kalkulator Unit / Borongan / Harian */}
          <div className="bg-blue-50/40 border border-blue-100 rounded-xl p-3.5 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-extrabold uppercase tracking-wider text-blue-800">
                {typeMeta.icon} Rincian Hitung ({typeMeta.shortLabel})
              </span>
              <span className="text-[10px] font-semibold text-blue-600">
                (Qty × Tarif) + Tambahan − Potongan
              </span>
            </div>

            <div className="grid grid-cols-3 gap-2.5">
              <div>
                <label className="block text-[9px] font-bold uppercase text-gray-500 mb-1">
                  Jumlah / Qty *
                </label>
                <input
                  type="number"
                  step="any"
                  min="0.01"
                  className="w-full p-2 border border-gray-300 rounded-lg text-xs font-semibold text-gray-800 bg-white outline-none font-mono"
                  value={salWorkUnits}
                  onChange={e => {
                    const nextU = e.target.value
                    setSalWorkUnits(nextU)
                    syncTotalFromBreakdown(nextU, salRatePerUnit, salAllowances, salDeductions)
                  }}
                />
              </div>
              <div>
                <label className="block text-[9px] font-bold uppercase text-gray-500 mb-1">
                  Satuan
                </label>
                <input
                  type="text"
                  placeholder="hari / pcs / bulan"
                  className="w-full p-2 border border-gray-300 rounded-lg text-xs font-semibold text-gray-800 bg-white outline-none"
                  value={salUnitLabel}
                  onChange={e => setSalUnitLabel(e.target.value)}
                />
              </div>
              <div>
                <label className="block text-[9px] font-bold uppercase text-gray-500 mb-1">
                  Tarif / {salUnitLabel || 'Unit'}
                </label>
                <input
                  type="number"
                  min="0"
                  placeholder="Contoh: 25000"
                  className="w-full p-2 border border-gray-300 rounded-lg text-xs font-semibold text-gray-800 bg-white outline-none font-mono"
                  value={salRatePerUnit}
                  onChange={e => {
                    const nextR = e.target.value
                    setSalRatePerUnit(nextR)
                    syncTotalFromBreakdown(salWorkUnits, nextR, salAllowances, salDeductions)
                  }}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div>
                <label className="block text-[9px] font-bold uppercase text-gray-500 mb-1">
                  Tambahan / Lembur (+)
                </label>
                <input
                  type="number"
                  min="0"
                  className="w-full p-2 border border-gray-300 rounded-lg text-xs font-semibold text-gray-800 bg-white outline-none font-mono"
                  value={salAllowances}
                  onChange={e => {
                    const nextA = e.target.value
                    setSalAllowances(nextA)
                    syncTotalFromBreakdown(salWorkUnits, salRatePerUnit, nextA, salDeductions)
                  }}
                />
              </div>
              <div>
                <label className="block text-[9px] font-bold uppercase text-gray-500 mb-1">
                  Potongan (−)
                </label>
                <input
                  type="number"
                  min="0"
                  className="w-full p-2 border border-gray-300 rounded-lg text-xs font-semibold text-gray-800 bg-white outline-none font-mono"
                  value={salDeductions}
                  onChange={e => {
                    const nextD = e.target.value
                    setSalDeductions(nextD)
                    syncTotalFromBreakdown(salWorkUnits, salRatePerUnit, salAllowances, nextD)
                  }}
                />
              </div>
              <div>
                <label className="block text-[9px] font-extrabold uppercase text-blue-700 mb-1">
                  Total Nominal Bersih *
                </label>
                <input
                  type="number"
                  required
                  min="1"
                  placeholder="3500000"
                  className="w-full p-2 border-2 border-blue-400 rounded-lg text-xs font-black text-gray-900 bg-white outline-none font-mono"
                  value={salAmount}
                  onChange={e => {
                    const nextVal = e.target.value
                    setSalAmount(nextVal)
                    const parsed = parseFloat(nextVal) || 0
                    const u = parseFloat(salWorkUnits) || 1
                    const a = parseFloat(salAllowances) || 0
                    const d = parseFloat(salDeductions) || 0
                    if (parsed > 0 && u > 0) {
                      const derivedRate = Math.max(0, Math.round((parsed - a + d) / u))
                      setSalRatePerUnit(String(derivedRate))
                    }
                    if (
                      editingSalary &&
                      editImpactAnalysis?.hasActivePayments &&
                      !salForceResetPayments
                    ) {
                      if (parsed > editImpactAnalysis.currentPaid) {
                        setSalStatus('partial')
                        setSalAmountPaid(String(editImpactAnalysis.currentPaid))
                      } else if (Math.abs(parsed - editImpactAnalysis.currentPaid) <= 0.01) {
                        setSalStatus('paid')
                        setSalAmountPaid(String(parsed))
                      }
                    }
                  }}
                />
              </div>
            </div>
          </div>

          {/* Catatan */}
          <div className="space-y-1.5">
            <label className="block text-[10px] font-extrabold uppercase tracking-wider text-gray-400">
              Catatan / Keterangan Slip (Opsional)
            </label>
            <input
              type="text"
              placeholder="Contoh: Uang makan 6 hari kerja / Borongan jahit 120 pcs"
              className="w-full p-2.5 border border-gray-300 rounded-lg text-xs font-semibold text-gray-700 focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 bg-white outline-none"
              value={salNotes}
              onChange={e => setSalNotes(e.target.value)}
            />
          </div>

          {/* Status Pembayaran */}
          <div className="space-y-1.5">
            <label className="block text-[10px] font-extrabold uppercase tracking-wider text-gray-400">
              Status Pembayaran
            </label>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  setSalStatus('paid')
                  if (salAmount) setSalAmountPaid(salAmount)
                }}
                className={`flex-1 py-2 text-xs font-bold rounded-lg border transition-all cursor-pointer ${
                  salStatus === 'paid'
                    ? 'bg-emerald-600 border-emerald-600 text-white shadow-xs'
                    : 'bg-white border-gray-200 text-gray-600 hover:bg-gray-50'
                }`}
              >
                🟢 Lunas
              </button>
              <button
                type="button"
                onClick={() => setSalStatus('partial')}
                className={`flex-1 py-2 text-xs font-bold rounded-lg border transition-all cursor-pointer ${
                  salStatus === 'partial'
                    ? 'bg-indigo-600 border-indigo-600 text-white shadow-xs'
                    : 'bg-white border-gray-200 text-gray-600 hover:bg-gray-50'
                }`}
              >
                🔵 Sebagian
              </button>
              <button
                type="button"
                onClick={() => {
                  setSalStatus('pending')
                  setSalAmountPaid('0')
                }}
                className={`flex-1 py-2 text-xs font-bold rounded-lg border transition-all cursor-pointer ${
                  salStatus === 'pending'
                    ? 'bg-amber-600 border-amber-600 text-white shadow-xs'
                    : 'bg-white border-gray-200 text-gray-600 hover:bg-gray-50'
                }`}
              >
                🟡 Belum Dibayar
              </button>
            </div>
          </div>

          {salStatus === 'partial' && (
            <div className="space-y-1.5 animate-in slide-in-from-top-2 duration-150">
              <label className="block text-[10px] font-extrabold uppercase tracking-wider text-gray-400">
                Nominal yang Sudah Dibayar *
              </label>
              <input
                type="number"
                required
                min="1"
                placeholder="Contoh: 150000"
                className="w-full p-2.5 border border-gray-300 rounded-lg text-xs font-semibold text-gray-700 focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 bg-white outline-none font-mono"
                value={salAmountPaid}
                onChange={e => setSalAmountPaid(e.target.value)}
              />
              {salAmount && salAmountPaid && (
                <div className="text-[10px] text-indigo-600 font-bold">
                  Sisa Hutang Gaji (201100):{' '}
                  {formatCurrencyIDR(
                    Math.max(0, parseFloat(salAmount) - parseFloat(salAmountPaid))
                  )}
                </div>
              )}
            </div>
          )}

          {(salStatus === 'paid' || salStatus === 'partial') && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5 animate-in slide-in-from-top-2 duration-150">
              <div className="space-y-1.5">
                <label className="block text-[10px] font-extrabold uppercase tracking-wider text-gray-400">
                  Tanggal Pembayaran Kas *
                </label>
                <input
                  type="date"
                  required
                  className="w-full p-2.5 border border-gray-300 rounded-lg text-xs font-semibold text-gray-700 focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 bg-white outline-none"
                  value={salPaymentDate}
                  onChange={e => setSalPaymentDate(e.target.value)}
                />
              </div>

              <div className="space-y-1.5">
                <label className="block text-[10px] font-extrabold uppercase tracking-wider text-gray-400">
                  Sumber Dana (Kas/Bank) *
                </label>
                <select
                  required
                  className="w-full p-2.5 border border-gray-300 rounded-lg text-xs font-semibold text-gray-700 focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 bg-white outline-none"
                  value={salAccountId}
                  onChange={e => setSalAccountId(e.target.value)}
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

          {/* LIVE DOUBLE-ENTRY JOURNAL PREVIEW */}
          {parseFloat(salAmount) > 0 && (
            <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 space-y-2">
              <div className="text-[9px] font-black uppercase tracking-wider text-slate-400 flex items-center justify-between">
                <span>
                  Pratinjau Dampak Buku Besar (Tgl Akrual:{' '}
                  {salPayFrequency === 'monthly'
                    ? `Akhir ${salMonthPeriod}`
                    : salPayFrequency === 'daily'
                    ? salPeriodStart
                    : salPeriodEnd}
                  )
                </span>
                <span className="text-emerald-600 font-mono">Balanced ✓</span>
              </div>
              <div className="text-[11px] font-mono space-y-1 text-slate-700">
                <div className="flex justify-between">
                  <span>Dr. (503300) Beban Gaji, Tunjangan & Upah</span>
                  <span className="font-bold text-slate-900">
                    {formatCurrencyIDR(parseFloat(salAmount) || 0)}
                  </span>
                </div>
                {salStatus === 'paid' && (
                  <div className="flex justify-between pl-4 text-slate-500">
                    <span>Cr. {getAccountName(salAccountId)}</span>
                    <span className="font-bold text-emerald-700">
                      {formatCurrencyIDR(parseFloat(salAmount) || 0)}
                    </span>
                  </div>
                )}
                {salStatus === 'partial' && (
                  <>
                    <div className="flex justify-between pl-4 text-slate-500">
                      <span>Cr. {getAccountName(salAccountId)}</span>
                      <span className="font-bold text-emerald-700">
                        {formatCurrencyIDR(parseFloat(salAmountPaid) || 0)}
                      </span>
                    </div>
                    <div className="flex justify-between pl-4 text-slate-500">
                      <span>Cr. (201100) Hutang Gaji & Upah</span>
                      <span className="font-bold text-amber-700">
                        {formatCurrencyIDR(
                          Math.max(
                            0,
                            (parseFloat(salAmount) || 0) - (parseFloat(salAmountPaid) || 0)
                          )
                        )}
                      </span>
                    </div>
                  </>
                )}
                {salStatus === 'pending' && (
                  <div className="flex justify-between pl-4 text-slate-500">
                    <span>Cr. (201100) Hutang Gaji & Upah</span>
                    <span className="font-bold text-amber-700">
                      {formatCurrencyIDR(parseFloat(salAmount) || 0)}
                    </span>
                  </div>
                )}
              </div>
            </div>
          )}

          <div className="flex gap-2 pt-4 border-t border-gray-150 mt-4 justify-end">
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
                : 'Simpan'}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body
  )
}
