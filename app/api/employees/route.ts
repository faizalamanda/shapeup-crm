import { NextResponse } from 'next/server'
import {
  verifyPayrollAccess,
  VALID_EMPLOYEE_PAY_FREQUENCIES,
  type EmployeePayFrequency
} from '@/lib/payrollLedger'
import { isUuid } from '@/lib/utils'

function parseNonNegativeRate(val: unknown, fallback = 0): number | null {
  if (val === undefined || val === null || val === '') return fallback
  const num = Number(val)
  if (!Number.isFinite(num) || num < 0) return null
  return Math.round(num)
}

export async function GET(req: Request) {
  const access = await verifyPayrollAccess(req)
  if (access.error) return access.error

  const { businessId, supabaseAdmin } = access

  try {
    const { data: employees, error: fetchErr } = await supabaseAdmin
      .from('employees')
      .select('*')
      .eq('business_id', businessId)
      .order('name', { ascending: true })

    if (fetchErr) throw fetchErr

    return NextResponse.json(employees || [])
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 })
  }
}

export async function POST(req: Request) {
  const access = await verifyPayrollAccess(req)
  if (access.error) return access.error

  const { businessId, supabaseAdmin } = access

  let body: any
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Payload JSON tidak valid atau kosong.' }, { status: 400 })
  }

  const {
    name,
    position,
    email,
    phone,
    status,
    pay_frequency,
    base_rate,
    default_unit_label,
    daily_allowance_rate,
    piece_rate_default
  } = body

  if (!name || !String(name).trim()) {
    return NextResponse.json({ error: 'Nama karyawan wajib diisi.' }, { status: 400 })
  }

  const cleanPayFreq: EmployeePayFrequency = VALID_EMPLOYEE_PAY_FREQUENCIES.includes(
    pay_frequency as EmployeePayFrequency
  )
    ? (pay_frequency as EmployeePayFrequency)
    : 'monthly'

  const cleanBaseRate = parseNonNegativeRate(base_rate, 0)
  const cleanDailyAllowance = parseNonNegativeRate(daily_allowance_rate, 0)
  const cleanPieceRate = parseNonNegativeRate(piece_rate_default, 0)

  if (cleanBaseRate === null || cleanDailyAllowance === null || cleanPieceRate === null) {
    return NextResponse.json(
      { error: 'Tarif gaji, uang makan, atau borongan harus berupa angka >= 0.' },
      { status: 400 }
    )
  }

  const cleanUnitLabel =
    typeof default_unit_label === 'string' && default_unit_label.trim()
      ? default_unit_label.trim().slice(0, 30)
      : cleanPayFreq === 'daily'
      ? 'hari'
      : cleanPayFreq === 'weekly' || cleanPayFreq === 'biweekly'
      ? 'minggu'
      : cleanPayFreq === 'piece_rate'
      ? 'pcs'
      : 'bulan'

  try {
    const { data: employee, error: insertErr } = await supabaseAdmin
      .from('employees')
      .insert({
        business_id: businessId,
        name: String(name).trim(),
        position: position ? String(position).trim() : null,
        email: email ? String(email).trim() : null,
        phone: phone ? String(phone).trim() : null,
        status: status || 'active',
        pay_frequency: cleanPayFreq,
        base_rate: cleanBaseRate,
        default_unit_label: cleanUnitLabel,
        daily_allowance_rate: cleanDailyAllowance,
        piece_rate_default: cleanPieceRate
      })
      .select('*')
      .single()

    if (insertErr) throw insertErr

    return NextResponse.json(employee)
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 })
  }
}

export async function PUT(req: Request) {
  const access = await verifyPayrollAccess(req)
  if (access.error) return access.error

  const { businessId, supabaseAdmin } = access
  const url = new URL(req.url)
  const id = url.searchParams.get('id')

  if (!isUuid(id)) {
    return NextResponse.json({ error: 'ID karyawan tidak valid atau kosong.' }, { status: 400 })
  }

  let body: any
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Payload JSON tidak valid atau kosong.' }, { status: 400 })
  }

  const {
    name,
    position,
    email,
    phone,
    status,
    pay_frequency,
    base_rate,
    default_unit_label,
    daily_allowance_rate,
    piece_rate_default
  } = body

  if (!name || !String(name).trim()) {
    return NextResponse.json({ error: 'Nama karyawan wajib diisi.' }, { status: 400 })
  }

  const cleanPayFreq: EmployeePayFrequency = VALID_EMPLOYEE_PAY_FREQUENCIES.includes(
    pay_frequency as EmployeePayFrequency
  )
    ? (pay_frequency as EmployeePayFrequency)
    : 'monthly'

  const cleanBaseRate = parseNonNegativeRate(base_rate, 0)
  const cleanDailyAllowance = parseNonNegativeRate(daily_allowance_rate, 0)
  const cleanPieceRate = parseNonNegativeRate(piece_rate_default, 0)

  if (cleanBaseRate === null || cleanDailyAllowance === null || cleanPieceRate === null) {
    return NextResponse.json(
      { error: 'Tarif gaji, uang makan, atau borongan harus berupa angka >= 0.' },
      { status: 400 }
    )
  }

  const cleanUnitLabel =
    typeof default_unit_label === 'string' && default_unit_label.trim()
      ? default_unit_label.trim().slice(0, 30)
      : cleanPayFreq === 'daily'
      ? 'hari'
      : cleanPayFreq === 'weekly' || cleanPayFreq === 'biweekly'
      ? 'minggu'
      : cleanPayFreq === 'piece_rate'
      ? 'pcs'
      : 'bulan'

  try {
    const { data: employee, error: updateErr } = await supabaseAdmin
      .from('employees')
      .update({
        name: String(name).trim(),
        position: position ? String(position).trim() : null,
        email: email ? String(email).trim() : null,
        phone: phone ? String(phone).trim() : null,
        status: status || 'active',
        pay_frequency: cleanPayFreq,
        base_rate: cleanBaseRate,
        default_unit_label: cleanUnitLabel,
        daily_allowance_rate: cleanDailyAllowance,
        piece_rate_default: cleanPieceRate
      })
      .eq('id', id)
      .eq('business_id', businessId)
      .select('*')
      .single()

    if (updateErr) throw updateErr

    return NextResponse.json(employee)
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 })
  }
}

export async function DELETE(req: Request) {
  const access = await verifyPayrollAccess(req)
  if (access.error) return access.error

  const { businessId, supabaseAdmin } = access
  const url = new URL(req.url)
  const id = url.searchParams.get('id')

  if (!isUuid(id)) {
    return NextResponse.json({ error: 'ID karyawan tidak valid atau kosong.' }, { status: 400 })
  }

  try {
    const { error: deleteErr } = await supabaseAdmin
      .from('employees')
      .delete()
      .eq('id', id)
      .eq('business_id', businessId)

    if (deleteErr) throw deleteErr

    return NextResponse.json({ success: true })
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 })
  }
}
