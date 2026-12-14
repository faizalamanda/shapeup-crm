"use client"

import { useCallback, useEffect, useMemo, useState } from 'react'
import { supabase } from '@/lib/supabase'
import { useParams, useRouter, useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { useUserContext } from '@/components/UserContext'
import { formatDisplayDate } from '@/lib/timeUtils'
import { resolvePaymentAccountFromCOA } from '@/lib/coa'
import { extractOrderTaxSummary } from '@/lib/taxEngine'
import { CreateRmaModal } from '@/components/rma/CreateRmaModal'
import { findCachedInvoiceById, setCachedInvoiceDetail } from '../lib/invoiceCache'

type Customer = {
  id: string
  name: string
  phone: string
  email: string | null
  address_data?: any
  metadata?: any
}

type InvoiceItem = {
  id: string | number
  name: string
  price: number
  quantity: number
  sku?: string
  description?: string
  subtotal: string
  total: string
  product_id?: string | null
  discount?: number
}

type COAAccount = {
  id: string
  code: string
  name: string
  type: string
  sub_type?: string | null
}

type PaymentRecord = {
  id: string
  amount: number
  payment_method: string
  payment_method_account_id?: string | null
  payment_kind?: 'payment' | 'void' | 'refund'
  voided_payment_id?: string | null
  is_voided?: boolean
  void_entry?: {
    id: string
    date?: string
    created_at?: string
    notes?: string
  } | null
  payment_account?: {
    id: string
    code: string
    name: string
  } | null
  payment_date?: string
  date?: string
  created_at?: string
  notes?: string
}

type Invoice = {
  id: string
  business_id?: string
  order_number: string
  order_date: string
  grand_total: number
  subtotal: number
  discount_amount: number
  shipping_cost: number
  other_fees: number
  tax_total?: number
  status: 'pending' | 'processing' | 'shipped' | 'completed' | 'cancelled'
  payment_status?: 'unpaid' | 'partial' | 'paid'
  amount_paid?: number
  returned_total?: number
  return_status?: string
  source_platform?: string
  payment_method: string | null
  items_json: InvoiceItem[] | null
  raw_source_data: {
    due_date: string | null
    payment_terms: string
    notes: string
    custom_title?: string
    custom_subtitle?: string
    custom_notes?: string
    accent_color?: string
    layout_style?: string
    show_sku?: boolean
    show_description?: boolean
    show_notes?: boolean
    show_address?: boolean
    show_shipping?: boolean
    meta_data?: Array<{ key: string; value: any }>
    source_order?: {
      channel?: string
      reference_no?: string
      utm_source?: string
      utm_campaign?: string
      marketplace_profiles?: Record<string, any>
    }
  } | null
  customers: Customer | null
  user_id?: string | null
  creator?: {
    id: string
    full_name: string
    email: string
  } | null
  payments?: PaymentRecord[]
  payment_history?: PaymentRecord[]
  customer_store_credit_balance?: number
  store_credit_account_id?: string | null
}

type JournalLine = {
  id: string
  debit: number
  credit: number
  accounts: {
    code: string
    name: string
  } | null
}

type Transaction = {
  id: string
  date: string
  description: string
  journal_lines: JournalLine[]
}

const formatIDR = (value: number) => {
  return new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0
  }).format(value)
}


const parseAddressLines = (invoice: Invoice | null) => {
  if (!invoice) return ''
  const lines: string[] = []
  
  if (invoice.customers) {
    lines.push(invoice.customers.name)
  } else {
    lines.push('Customer Umum')
  }

  if (invoice.customers?.address_data) {
    const addr = invoice.customers.address_data
    if (addr.address_line1) lines.push(addr.address_line1)
    if (addr.address_line2) lines.push(addr.address_line2)
    
    const line3Parts = []
    if (addr.subdistrict) line3Parts.push(`Kel. / Kec. ${addr.subdistrict}`)
    if (addr.city) line3Parts.push(addr.city)
    if (line3Parts.length > 0) lines.push(line3Parts.join(', '))

    const line4Parts = []
    if (addr.state) line4Parts.push(addr.state)
    if (addr.postcode) line4Parts.push(addr.postcode)
    if (line4Parts.length > 0) lines.push(line4Parts.join(' '))
  } else {
    const raw = (invoice.raw_source_data || {}) as any
    const s = raw.shipping || raw.billing || {}
    const m = raw.meta_data || []
    const kecamatan = m.find((i: any) => i.key === 'shipping_kecamatan')?.value || 
                      m.find((i: any) => i.key === 'billing_kecamatan')?.value || ""

    if (s.address_1) {
      lines.push(s.address_1)
      if (s.address_2) lines.push(s.address_2)
      
      const line3Parts = []
      if (kecamatan) line3Parts.push(`Kec. ${kecamatan}`)
      if (s.city) line3Parts.push(s.city)
      if (line3Parts.length > 0) lines.push(line3Parts.join(', '))

      const line4Parts = []
      if (s.state) line4Parts.push(s.state)
      if (s.postcode) line4Parts.push(s.postcode)
      if (line4Parts.length > 0) lines.push(line4Parts.join(' '))
    }
  }

  if (invoice.customers?.phone) {
    lines.push(`HP: ${invoice.customers.phone}`)
  } else {
    const raw = (invoice.raw_source_data || {}) as any
    const phone = raw.billing?.phone || raw.shipping?.phone || ''
    if (phone) lines.push(`HP: ${phone}`)
  }

  return lines.join('\n')
}



const formatAddress = (addr: any) => {
  if (!addr) return 'Alamat belum diatur'
  const parts = [
    addr.address_line1,
    addr.address_line2,
    addr.subdistrict,
    addr.city,
    addr.state,
    addr.postcode,
    addr.country
  ].filter(Boolean)
  return parts.join(', ') || 'Alamat belum diatur'
}

export default function InvoiceDetailPage() {
  // Using singleton supabase client from @/lib/supabase
  const params = useParams()
  const router = useRouter()
  const searchParams = useSearchParams()
  const invoiceId = params.id as string
  const { activeBusiness, userProfile: ctxProfile, currentUserRole } = useUserContext()

  // State
  const [invoice, setInvoice] = useState<Invoice | null>(null)
  const [businessName, setBusinessName] = useState<string>('')
  const [businessTimezone, setBusinessTimezone] = useState<string>('Asia/Jakarta')
  const [loading, setLoading] = useState<boolean>(true)
  const [submitting, setSubmitting] = useState<boolean>(false)
  const [errorMessage, setErrorMessage] = useState<string>('')
  const [successMessage, setSuccessMessage] = useState<string>('')
  const [activeTab, setActiveTab] = useState<'actions' | 'design' | 'ledger' | 'stock_ledger'>('actions')
  const [currentUserProfile, setCurrentUserProfile] = useState<{ id: string; role: string } | null>(null)

  const canEdit = useMemo(() => {
    if (!currentUserProfile || !invoice) return false
    if (currentUserProfile.role === 'admin') return true
    if (!invoice.user_id) return true // Legacy invoice has no creator, so anyone can edit/claim it
    return invoice.user_id === currentUserProfile.id
  }, [currentUserProfile, invoice])

  const taxSummary = useMemo(() => extractOrderTaxSummary(invoice), [invoice])

  // Payment Record / Replace / Void Modal
  const [showPaymentModal, setShowPaymentModal] = useState<boolean>(false)
  const [paymentModalMode, setPaymentModalMode] = useState<'record' | 'replace' | 'void'>('record')
  const [targetPaymentForAction, setTargetPaymentForAction] = useState<PaymentRecord | null>(null)
  const [voidReasonInput, setVoidReasonInput] = useState<string>('')
  const [showVoidedHistory, setShowVoidedHistory] = useState<boolean>(false)
  const [paymentAccounts, setPaymentAccounts] = useState<COAAccount[]>([])
  const [paymentAccountId, setPaymentAccountId] = useState<string>('')
  const [paymentMethod, setPaymentMethod] = useState<string>('Bank Transfer')
  const [paymentDate, setPaymentDate] = useState<string>('')
  const [paymentAmountInput, setPaymentAmountInput] = useState<number>(0)
  const [paymentNotesInput, setPaymentNotesInput] = useState<string>('')
  const [isFullSettlement, setIsFullSettlement] = useState<boolean>(true)

  // Customize inputs (starts from invoice details)
  const [customTitle, setCustomTitle] = useState<string>('INVOICE')
  const [customSubtitle, setCustomSubtitle] = useState<string>('')
  const [customNotes, setCustomNotes] = useState<string>('')
  const [accentColor, setAccentColor] = useState<string>('slate')
  const [layoutStyle, setLayoutStyle] = useState<string>('modern')
  const [showSku, setShowSku] = useState<boolean>(true)
  const [showDescription, setShowDescription] = useState<boolean>(true)
  const [showNotes, setShowNotes] = useState<boolean>(true)
  const [showAddress, setShowAddress] = useState<boolean>(true)
  const [showShipping, setShowShipping] = useState<boolean>(true)

  const [courier, setCourier] = useState<string>('')
  const [customCourier, setCustomCourier] = useState<string>('')
  const [trackingNumber, setTrackingNumber] = useState<string>('')

  // Ledger Journal Lines State
  const [ledgerTransactions, setLedgerTransactions] = useState<Transaction[]>([])
  const [loadingLedger, setLoadingLedger] = useState<boolean>(false)

  // Stock Moves State
  const [stockMoves, setStockMoves] = useState<any[]>([])
  const [loadingStockMoves, setLoadingStockMoves] = useState<boolean>(false)
  const [showRmaModal, setShowRmaModal] = useState<boolean>(false)

  // Shipping Label print state
  const [labelShopName, setLabelShopName] = useState<string>('')
  const [labelSenderCity, setLabelSenderCity] = useState<string>('')
  const [labelSenderPhone, setLabelSenderPhone] = useState<string>('')
  const [labelRecipientAddress, setLabelRecipientAddress] = useState<string>('')
  const [labelFooterBody, setLabelFooterBody] = useState<string>('')

  // Sync user & business context from UserContext immediately (0ms)
  useEffect(() => {
    if (activeBusiness) {
      setBusinessName(activeBusiness.name || 'Bisnis Saya')
      setBusinessTimezone((activeBusiness as any).timezone || 'Asia/Jakarta')
    }
    if (ctxProfile?.id) {
      setCurrentUserProfile({ id: ctxProfile.id, role: currentUserRole || ctxProfile.role || 'staff' })
    }
  }, [activeBusiness, ctxProfile, currentUserRole])

  // Check URL searchParams for instant creation/update feedback
  useEffect(() => {
    const saved = searchParams.get('saved')
    const created = searchParams.get('created')
    const pay = searchParams.get('pay')

    if (saved === '1' || created === '1') {
      const actionLabel = created === '1' ? 'Faktur baru berhasil dibuat' : 'Perubahan faktur berhasil disimpan'
      const payLabel =
        pay === 'paid'
          ? ' & pelunasan pembayaran telah dijurnal ke Buku Besar.'
          : pay === 'partial'
          ? ' & pembayaran DP telah dijurnal ke Buku Besar.'
          : '.'
      setSuccessMessage(`${actionLabel}${payLabel}`)
      // Clean URL query params without reloading
      if (typeof window !== 'undefined') {
        window.history.replaceState({}, '', `/orders/invoices/${invoiceId}`)
      }
    }
  }, [searchParams, invoiceId])

  // Auto-trigger print when opened from Zoho Split View PDF/Print dropdown
  useEffect(() => {
    const autoprint = searchParams.get('autoprint')
    if (!autoprint || loading || !invoice) return
    const timer = setTimeout(() => {
      if (autoprint === 'invoice') window.print()
      else if (autoprint === 'label') handlePrintLabelDirectly()
      if (typeof window !== 'undefined') {
        window.history.replaceState({}, '', `/orders/invoices/${invoiceId}`)
      }
    }, 250)
    return () => clearTimeout(timer)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, loading, invoice, invoiceId])

  // Auto-dismiss success message after 6 seconds
  useEffect(() => {
    if (!successMessage) return
    const timer = setTimeout(() => setSuccessMessage(''), 6000)
    return () => clearTimeout(timer)
  }, [successMessage])

  // Fetch Invoice Details (Immediate API fetch without blocking on auth roundtrip)
  const fetchInvoiceDetails = useCallback(async (silent = false) => {
    if (!silent) setLoading(true)
    try {
      const bizParam = activeBusiness?.id ? `?business_id=${encodeURIComponent(activeBusiness.id)}` : ''
      const response = await fetch(`/api/orders/invoices/${invoiceId}${bizParam}`)
      const result = await response.json().catch(() => ({}))

      if (!response.ok) {
        throw new Error(result.error || 'Gagal memuat invoice')
      }

      const invData = result.invoice as Invoice
      setInvoice(invData)
      if (activeBusiness?.id && invData?.id) {
        setCachedInvoiceDetail(activeBusiness.id, invData as any)
      }

      const accList: COAAccount[] = Array.isArray(result.payment_accounts) ? (result.payment_accounts as COAAccount[]) : []
      setPaymentAccounts(accList)
      if (accList.length > 0) {
        const firstPay = Array.isArray(invData.payments) && invData.payments.length > 0 ? invData.payments[0] : null
        const defaultAcc =
          resolvePaymentAccountFromCOA(
            accList,
            firstPay?.payment_method || invData.payment_method,
            firstPay?.payment_method_account_id
          ) || accList[0]
        setPaymentAccountId(defaultAcc.id)
        setPaymentMethod(defaultAcc.name)
      }

      // Initialize Customization State
      const raw = invData.raw_source_data
      setCustomTitle(raw?.custom_title || 'INVOICE')
      setCustomSubtitle(raw?.custom_subtitle || '')
      setCustomNotes(raw?.custom_notes || raw?.notes || '')
      setAccentColor(raw?.accent_color || 'slate')
      setLayoutStyle(raw?.layout_style || 'modern')
      setShowSku(raw?.show_sku !== undefined ? raw.show_sku : true)
      setShowDescription(raw?.show_description !== undefined ? raw.show_description : true)
      setShowNotes(raw?.show_notes !== undefined ? raw.show_notes : true)
      setShowAddress(raw?.show_address !== undefined ? raw.show_address : true)
      setShowShipping(raw?.show_shipping !== undefined ? raw.show_shipping : true)

      const meta = raw?.meta_data || []
      const foundCourier = meta.find((m: any) => m.key === 'shapeup_kurir_awb')?.value || 
                           meta.find((m: any) => m.key === '_kurir_awb')?.value || ''
      const foundTracking = meta.find((m: any) => m.key === 'shapeup_resi_awb')?.value || 
                            meta.find((m: any) => m.key === '_resi_awb')?.value || ''

      const standardCouriers = ['JNE', 'J&T', 'Sicepat', 'POS', 'Tiki', 'Anteraja', 'Wahana', 'SPX']
      if (foundCourier) {
        if (standardCouriers.includes(foundCourier)) {
          setCourier(foundCourier)
          setCustomCourier('')
        } else {
          setCourier('Lainnya')
          setCustomCourier(foundCourier)
        }
      } else {
        setCourier('')
        setCustomCourier('')
      }
      setTrackingNumber(foundTracking)

    } catch (err: any) {
      setErrorMessage(err.message || 'Gagal memuat detail invoice')
    } finally {
      setLoading(false)
    }
  }, [invoiceId, activeBusiness?.id])

  // Fetch Ledger Transactions
  const fetchLedger = useCallback(async () => {
    setLoadingLedger(true)
    try {
      const { data, error } = await supabase
        .from('transactions')
        .select(`
          id,
          date,
          description,
          journal_lines (
            id,
            debit,
            credit,
            accounts (
              code,
              name
            )
          )
        `)
        .eq('order_id', invoiceId)
        .order('date', { ascending: true })

      if (error) throw error
      setLedgerTransactions((data || []) as unknown as Transaction[])
    } catch (e) {
      console.error('Error fetching ledger journals:', e)
    } finally {
      setLoadingLedger(false)
    }
  }, [invoiceId, supabase])

  // Fetch Stock Moves (Includes both Invoice outbound moves & linked RMA return moves!)
  const fetchStockMoves = useCallback(async () => {
    setLoadingStockMoves(true)
    try {
      const selectCols = `
        id,
        created_at,
        type,
        qty,
        bucket,
        system_stock,
        reference,
        variant_id,
        products (
          name,
          sku,
          product_variants (
            id,
            name,
            sku
          )
        ),
        origin_location_id
      `

      const activeBizId = activeBusiness?.id
      let rmaQuery = supabase
        .from('rma_requests')
        .select('rma_number')
        .eq('order_id', invoiceId)
      if (activeBizId) {
        rmaQuery = rmaQuery.eq('business_id', activeBizId)
      }

      const [directRes, rmaListRes] = await Promise.all([
        supabase
          .from('v_stock_moves_ledger')
          .select(selectCols)
          .eq('source_id', invoiceId)
          .order('created_at', { ascending: false }),
        Promise.resolve(rmaQuery).catch(() => ({ data: null }))
      ])

      if (directRes.error) throw directRes.error
      let combinedMoves: any[] = directRes.data || []

      const rmaNumbers = (rmaListRes.data || [])
        .map((r: any) => String(r.rma_number || '').trim())
        .filter(Boolean)

      if (rmaNumbers.length > 0) {
        const orClauses = rmaNumbers.map((num: string) => `reference.ilike.${num}%`).join(',')
        let rmaMovesQuery = supabase
          .from('v_stock_moves_ledger')
          .select(selectCols)
          .or(orClauses)
          .order('created_at', { ascending: false })
        if (activeBizId) {
          rmaMovesQuery = rmaMovesQuery.eq('business_id', activeBizId)
        }
        const { data: rmaMoves } = await rmaMovesQuery

        if (Array.isArray(rmaMoves) && rmaMoves.length > 0) {
          const seen = new Set(combinedMoves.map((m) => m.id))
          for (const rm of rmaMoves) {
            if (!seen.has(rm.id)) {
              combinedMoves.push(rm)
              seen.add(rm.id)
            }
          }
          combinedMoves.sort(
            (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
          )
        }
      }

      setStockMoves(combinedMoves)
    } catch (e) {
      console.error('Error fetching stock moves:', e)
    } finally {
      setLoadingStockMoves(false)
    }
  }, [invoiceId, supabase, activeBusiness?.id])

  // Parallel initial fetch on mount (0ms cache hydration + SWR)
  useEffect(() => {
    const cached = activeBusiness?.id ? findCachedInvoiceById(activeBusiness.id, invoiceId) : null
    if (cached) {
      setInvoice(cached as any)
      setLoading(false)
      fetchInvoiceDetails(true)
    } else {
      fetchInvoiceDetails(false)
    }
    fetchLedger()
    fetchStockMoves()
  }, [activeBusiness?.id, invoiceId, fetchInvoiceDetails, fetchLedger, fetchStockMoves])

  // Refresh ledger or stock moves when switching tabs if empty
  useEffect(() => {
    if (activeTab === 'ledger' && ledgerTransactions.length === 0) {
      fetchLedger()
    } else if (activeTab === 'stock_ledger' && stockMoves.length === 0) {
      fetchStockMoves()
    }
  }, [activeTab, ledgerTransactions.length, stockMoves.length, fetchLedger, fetchStockMoves])

  // Helper to open Record / Replace / Void Payment Modal
  const openRecordPaymentModal = (useStoreCredit = false) => {
    if (!invoice) return
    const today = new Date().toISOString().split('T')[0]
    const remaining = Math.max(0, Number(invoice.grand_total || 0) - Number(invoice.amount_paid || 0))
    const scBal = Math.max(0, Number(invoice.customer_store_credit_balance || 0))
    const scAccId = invoice.store_credit_account_id || ''

    setPaymentModalMode('record')
    setTargetPaymentForAction(null)
    setVoidReasonInput('')
    setPaymentDate(today)

    if (useStoreCredit && scBal > 0) {
      const allocAmt = Math.min(remaining, scBal)
      setPaymentAccountId(scAccId || 'store_credit')
      setPaymentMethod('Saldo Kredit Pelanggan')
      setIsFullSettlement(allocAmt >= remaining - 0.01)
      setPaymentAmountInput(allocAmt)
      setPaymentNotesInput('Potong Piutang dari Saldo Kredit Pelanggan')
    } else {
      if (paymentAccounts.length > 0 && (paymentMethod === 'Saldo Kredit Pelanggan' || !paymentAccountId)) {
        setPaymentAccountId(paymentAccounts[0].id)
        setPaymentMethod(paymentAccounts[0].name)
      }
      setPaymentAmountInput(remaining)
      setIsFullSettlement(true)
      setPaymentNotesInput('')
    }
    setShowPaymentModal(true)
  }

  const openReplacePaymentModal = (pay: PaymentRecord | null) => {
    if (!invoice) return
    const rawDate = pay?.date || pay?.payment_date || pay?.created_at || invoice.order_date
    const formattedDate = rawDate ? new Date(rawDate).toISOString().split('T')[0] : new Date().toISOString().split('T')[0]
    const targetAmt = Number(pay?.amount || invoice.amount_paid || invoice.grand_total || 0)

    setPaymentModalMode('replace')
    setTargetPaymentForAction(pay)
    setVoidReasonInput('Salah pilih akun / metode pembayaran')
    setPaymentDate(formattedDate)
    setPaymentAmountInput(targetAmt)
    setIsFullSettlement(targetAmt >= Number(invoice.grand_total || 0) - 0.01)
    setPaymentNotesInput('')

    if (paymentAccounts.length > 0) {
      const currentAcc = resolvePaymentAccountFromCOA(
        paymentAccounts,
        pay?.payment_method || invoice.payment_method,
        pay?.payment_method_account_id
      )
      // Pre-select a different account if possible, or keep current so user can pick
      const matched = currentAcc || paymentAccounts[0]
      setPaymentAccountId(matched.id)
      setPaymentMethod(matched.name)
    }
    setShowPaymentModal(true)
  }

  const openVoidPaymentModal = (pay: PaymentRecord | null) => {
    if (!invoice) return
    setPaymentModalMode('void')
    setTargetPaymentForAction(pay)
    setVoidReasonInput('')
    setShowPaymentModal(true)
  }

  // Load persistent fields from localStorage on mount/when invoice changes
  useEffect(() => {
    if (typeof window !== 'undefined') {
      const storedShop = localStorage.getItem('shapeup_label_shop_name')
      const storedCity = localStorage.getItem('shapeup_label_sender_city')
      const storedPhone = localStorage.getItem('shapeup_label_sender_phone')
      const storedFooterBody = localStorage.getItem('shapeup_label_footer_body')
      
      setLabelShopName(storedShop || businessName || "Tan'eem")
      setLabelSenderCity(storedCity || 'Kudus')
      setLabelSenderPhone(storedPhone || '0812-2500-1717')
      setLabelFooterBody(storedFooterBody || `@taneem_official  •  taneem_id\ntaneemlive  •  taneem_official\n0821-1545-4543 / 0812-3755-7090`)
    }
  }, [businessName])

  // Update recipient address automatically when invoice loads
  useEffect(() => {
    if (invoice) {
      const parsedAddr = parseAddressLines(invoice)
      setLabelRecipientAddress(parsedAddr)
    }
  }, [invoice])

  const handleLabelShopNameChange = (val: string) => {
    setLabelShopName(val)
    localStorage.setItem('shapeup_label_shop_name', val)
  }
  const handleLabelSenderCityChange = (val: string) => {
    setLabelSenderCity(val)
    localStorage.setItem('shapeup_label_sender_city', val)
  }
  const handleLabelSenderPhoneChange = (val: string) => {
    setLabelSenderPhone(val)
    localStorage.setItem('shapeup_label_sender_phone', val)
  }
  const handleLabelFooterBodyChange = (val: string) => {
    setLabelFooterBody(val)
    localStorage.setItem('shapeup_label_footer_body', val)
  }

  const handlePrintLabelDirectly = () => {
    if (!invoice) return

    const iframe = document.getElementById('print-label-iframe') as HTMLIFrameElement
    if (!iframe) return

    const iframeDoc = iframe.contentDocument || iframe.contentWindow?.document
    if (!iframeDoc) return

    const courierResiInfo = getLabelShippingInfo()
    const itemsHtml = (invoice.items_json || []).map((item: any) => `
      <tr style="border-top: 0.2mm dashed rgba(0,0,0,0.3);">
        <td style="padding: 1mm 1mm 1mm 0; text-align: left; vertical-align: top;">
          <div style="font-weight: bold; font-size: 8pt; color: black; font-family: monospace;">${item.name || '-'}</div>
          ${showDescription && item.description ? `<div style="font-size: 6.5pt; color: #4b5563; margin-top: 0.5mm; line-height: 1.2; font-family: monospace; text-transform: none;">${item.description}</div>` : ''}
        </td>
        ${showSku ? `<td style="padding: 1mm 0; font-family: monospace; font-size: 7pt; color: #374151; vertical-align: top;">${item.sku || '-'}</td>` : ''}
        <td style="padding: 1mm 0; text-align: center; font-weight: bold; font-family: monospace; font-size: 8pt; vertical-align: top; width: 18mm;">${item.quantity}</td>
      </tr>
    `).join('')

    const notesHtml = showNotes && customNotes ? `
      <div style="margin: 2mm 0; font-size: 6.5pt; font-family: monospace; color: black; line-height: 1.2; text-align: left;">
        <div style="font-weight: bold; text-transform: uppercase; margin-bottom: 0.5mm;">Catatan Pembayaran & Informasi Tambahan:</div>
        <div style="white-space: pre-wrap; padding: 1mm; border: 0.2mm dashed rgba(0,0,0,0.3); border-radius: 2px; text-transform: none;">${customNotes}</div>
      </div>
    ` : ''

    const courierHtml = courierResiInfo ? `
      <div style="font-size: 11pt; font-weight: 900; font-family: monospace; margin-top: 3mm; border-top: 0.3mm dashed rgba(0,0,0,0.4); padding-top: 2mm; text-transform: uppercase; text-align: left;">
        ${courierResiInfo}
      </div>
    ` : ''

    const recipientLines = labelRecipientAddress.split('\n').map(line => line.trim())
    const recipientName = recipientLines[0] || ''
    const recipientAddressDetails = recipientLines.slice(1).join('\n')

    const htmlContent = `
      <html>
        <head>
          <title>Cetak Label Pengiriman - ${invoice.order_number}</title>
          <style>
            @page {
              size: 100mm 150mm;
              margin: 0 !important;
            }
            html, body {
              background-color: white !important;
              color: black !important;
              margin: 0 !important;
              padding: 0 !important;
              font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
              width: 100mm;
              height: 150mm;
              box-sizing: border-box;
            }
            * {
              box-sizing: border-box;
              -webkit-print-color-adjust: exact !important;
              print-color-adjust: exact !important;
            }
            .wrapper {
              width: 100%;
              padding-top: 20pt;
              padding-left: 4mm;
              padding-right: 4mm;
            }
            .text-center { text-align: center; }
            .font-bold { font-weight: bold; }
            .font-mono { font-family: monospace; }
            .uppercase { text-transform: uppercase; }
            .w-full { width: 100%; }
            .flex { display: flex; }
            .justify-between { justify-content: space-between; }
            .items-center { align-items: center; }
          </style>
        </head>
        <body>
          <div class="wrapper">
            <!-- Header (Shop Name & Sender) -->
            <div class="text-center">
              <div style="font-size: 18pt; font-weight: 900; text-transform: uppercase; margin: 0; padding: 0; line-height: 1;">
                ${labelShopName}
              </div>
              <div style="border-top: 0.6mm solid black; width: 100%; margin-top: 1mm; margin-bottom: 1.5mm;"></div>
              <div style="font-size: 8.5pt; font-weight: bold; font-family: monospace; text-transform: uppercase; letter-spacing: -0.2px;">
                PENGIRIM: ${labelShopName}, ${labelSenderCity} • ${labelSenderPhone}
              </div>
              <div style="border-bottom: 0.4mm solid black; width: 100%; margin-top: 1.5mm; margin-bottom: 2mm;"></div>
            </div>

            <!-- Tanggal & No Invoice -->
            <div class="flex justify-between items-center" style="font-size: 8pt; font-family: monospace; border-bottom: 0.2mm dashed rgba(0,0,0,0.4); padding-bottom: 1.5mm; margin-bottom: 2mm;">
              <div>${formatDisplayDate(invoice.order_date, 'medium', businessTimezone)}</div>
              <div class="font-bold">#${invoice.order_number}</div>
            </div>

            <!-- Recipient details -->
            <div class="font-mono" style="line-height: 1.4; margin: 1.5mm 0; text-align: left;">
              <div style="font-weight: bold; font-size: 7.5pt; letter-spacing: 1px; color: #70706e; margin-bottom: 1mm; text-transform: uppercase;">
                KEPADA:
              </div>
              <div>
                <!-- Name -->
                <div style="font-weight: 900; font-size: 8pt; color: black;">${recipientName}</div>
                <!-- Address details -->
                <div style="white-space: pre-wrap; font-weight: normal; font-size: 6.5pt; color: black; margin-top: 0.5mm;">${recipientAddressDetails}</div>
              </div>
              ${courierHtml}
            </div>

            <!-- Product Table -->
            <div style="margin: 2mm 0; font-size: 8pt; font-family: monospace;">
              <div style="border-top: 0.3mm solid black; margin-bottom: 1mm;"></div>
              <table class="w-full" style="text-align: left; border-collapse: collapse; text-transform: uppercase;">
                <thead>
                  <tr style="font-weight: bold; font-size: 7.5pt; border-bottom: 0.3mm solid black;">
                    <th style="padding-bottom: 1mm; padding-top: 0.5mm; text-align: left;">Item / Deskripsi</th>
                    ${showSku ? `<th style="padding-bottom: 1mm; padding-top: 0.5mm; width: 25mm; text-align: left;">SKU</th>` : ''}
                    <th style="padding-bottom: 1mm; padding-top: 0.5mm; width: 18mm; text-align: center;">Kuantitas</th>
                  </tr>
                </thead>
                <tbody>
                  ${itemsHtml}
                </tbody>
              </table>
              <div style="border-bottom: 0.3mm solid black; margin-top: 1mm;"></div>
            </div>

            <!-- Payment Notes & Additional Info -->
            ${notesHtml}

            <!-- Footer -->
            <div style="margin-top: 8mm; font-size: 8pt; font-family: monospace; line-height: 1.4; white-space: pre-wrap; text-align: center;">${labelFooterBody.replace(/\n/g, '<br>')}</div>
          </div>
        </body>
      </html>
    `

    iframeDoc.open()
    iframeDoc.write(htmlContent)
    iframeDoc.close()

    setTimeout(() => {
      if (iframe.contentWindow) {
        iframe.contentWindow.focus()
        iframe.contentWindow.print()
      }
    }, 100)
  }

  // Save customization changes to server
  const handleSaveCustomization = async () => {
    setSubmitting(true)
    setErrorMessage('')
    setSuccessMessage('')
    try {
      const response = await fetch(`/api/orders/invoices/${invoiceId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          custom_title: customTitle,
          custom_subtitle: customSubtitle,
          custom_notes: customNotes,
          accent_color: accentColor,
          layout_style: layoutStyle,
          show_sku: showSku,
          show_description: showDescription,
          show_notes: showNotes,
          show_address: showAddress,
          show_shipping: showShipping
        })
      })

      const resJson = await response.json().catch(() => ({}))
      if (!response.ok) {
        throw new Error(resJson.error || 'Gagal menyimpan kustomisasi')
      }

      if (typeof window !== 'undefined') {
        localStorage.removeItem('shapeup_invoices_cache')
      }
      setSuccessMessage('Kustomisasi desain faktur berhasil disimpan.')
      fetchInvoiceDetails(true)
    } catch (err: any) {
      setErrorMessage(err.message)
    } finally {
      setSubmitting(false)
    }
  }

  // Record / Replace / Void Payment Handler
  const handleRecordPayment = async () => {
    if (!invoice) return

    if (paymentModalMode === 'void') {
      const cleanReason = voidReasonInput.trim()
      if (cleanReason.length < 5) {
        setErrorMessage('Alasan pembatalan (void) wajib diisi minimal 5 karakter untuk jejak audit akuntansi.')
        return
      }

      setSubmitting(true)
      setErrorMessage('')
      setSuccessMessage('')
      try {
        const response = await fetch(`/api/orders/invoices/${invoiceId}/payment`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'void',
            payment_id: targetPaymentForAction?.id || null,
            void_reason: cleanReason
          })
        })

        const resJson = await response.json().catch(() => ({}))
        if (!response.ok) {
          throw new Error(resJson.error || 'Gagal membatalkan (void) pembayaran')
        }

        if (typeof window !== 'undefined') {
          localStorage.removeItem('shapeup_invoices_cache')
        }
        setShowPaymentModal(false)
        setSuccessMessage(
          resJson.message || 'Pembayaran berhasil dibatalkan (void) dan jurnal pembalik telah diposting ke Buku Besar.'
        )
        await Promise.all([fetchInvoiceDetails(true), fetchLedger(), fetchStockMoves()])
      } catch (err: any) {
        setErrorMessage(err.message)
      } finally {
        setSubmitting(false)
      }
      return
    }

    if (paymentModalMode === 'replace') {
      const cleanReason = voidReasonInput.trim()
      if (cleanReason.length < 5) {
        setErrorMessage('Alasan penggantian pembayaran wajib diisi minimal 5 karakter untuk jejak audit akuntansi.')
        return
      }

      const oldAmt = Number(targetPaymentForAction?.amount || invoice.amount_paid || 0)
      const currentRemaining = Math.max(0, Number(invoice.grand_total || 0) - Number(invoice.amount_paid || 0))
      const maxReplaceable = Math.min(Number(invoice.grand_total || 0), currentRemaining + oldAmt)
      const amountToPay = isFullSettlement ? maxReplaceable : Math.min(maxReplaceable, Math.max(1, Number(paymentAmountInput)))

      if (amountToPay <= 0) {
        setErrorMessage('Nominal pembayaran pengganti harus lebih besar dari 0.')
        return
      }

      setSubmitting(true)
      setErrorMessage('')
      setSuccessMessage('')
      try {
        const response = await fetch(`/api/orders/invoices/${invoiceId}/payment`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'replace',
            payment_id: targetPaymentForAction?.id || null,
            void_reason: cleanReason,
            amount: amountToPay,
            payment_method: paymentMethod,
            payment_method_account_id: paymentAccountId || null,
            payment_date: paymentDate ? new Date(paymentDate).toISOString() : new Date().toISOString(),
            notes: paymentNotesInput.trim() || undefined
          })
        })

        const resJson = await response.json().catch(() => ({}))
        if (!response.ok) {
          throw new Error(resJson.error || 'Gagal mengganti pembayaran')
        }

        if (typeof window !== 'undefined') {
          localStorage.removeItem('shapeup_invoices_cache')
        }
        setShowPaymentModal(false)
        setSuccessMessage(
          resJson.message ||
            `Pembayaran lama berhasil di-void dan diganti ke ${paymentMethod} (${formatIDR(amountToPay)}).`
        )
        await Promise.all([fetchInvoiceDetails(true), fetchLedger(), fetchStockMoves()])
      } catch (err: any) {
        setErrorMessage(err.message)
      } finally {
        setSubmitting(false)
      }
      return
    }

    const remaining = Math.max(0, Number(invoice.grand_total || 0) - Number(invoice.amount_paid || 0))
    const isUsingStoreCredit =
      paymentMethod === 'Saldo Kredit Pelanggan' ||
      paymentAccountId === (invoice.store_credit_account_id || 'store_credit')
    const maxPayable = isUsingStoreCredit
      ? Math.min(remaining, Math.max(0, Number(invoice.customer_store_credit_balance || 0)))
      : remaining
    const amountToPay = isFullSettlement
      ? maxPayable
      : Math.min(maxPayable, Math.max(1, Number(paymentAmountInput)))

    if (amountToPay <= 0) {
      setErrorMessage('Nominal pembayaran harus lebih besar dari 0.')
      return
    }

    setSubmitting(true)
    setErrorMessage('')
    setSuccessMessage('')
    try {
      const response = await fetch(`/api/orders/invoices/${invoiceId}/payment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'record',
          amount: amountToPay,
          payment_method: paymentMethod,
          payment_method_account_id: paymentAccountId || null,
          payment_date: paymentDate ? new Date(paymentDate).toISOString() : new Date().toISOString(),
          notes: paymentNotesInput.trim() || undefined
        })
      })

      const resJson = await response.json().catch(() => ({}))
      if (!response.ok) {
        throw new Error(resJson.error || 'Gagal mencatat pembayaran')
      }

      if (typeof window !== 'undefined') {
        localStorage.removeItem('shapeup_invoices_cache')
      }
      setShowPaymentModal(false)
      setSuccessMessage(
        resJson.message ||
          `Pembayaran sebesar ${formatIDR(amountToPay)} berhasil dicatat dan dijurnal ke Buku Besar.`
      )
      await Promise.all([fetchInvoiceDetails(true), fetchLedger(), fetchStockMoves()])
    } catch (err: any) {
      setErrorMessage(err.message)
    } finally {
      setSubmitting(false)
    }
  }

  // Update Invoice Document Status (processing / shipped / completed)
  const handleUpdateDocStatus = async (nextStatus: 'processing' | 'shipped' | 'completed') => {
    setSubmitting(true)
    setErrorMessage('')
    setSuccessMessage('')
    try {
      const response = await fetch(`/api/orders/invoices/${invoiceId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: nextStatus })
      })

      const resJson = await response.json().catch(() => ({}))
      if (!response.ok) {
        throw new Error(resJson.error || 'Gagal memperbarui status invoice')
      }

      if (typeof window !== 'undefined') {
        localStorage.removeItem('shapeup_invoices_cache')
      }
      const statusLabel =
        nextStatus === 'processing'
          ? 'Diterbitkan'
          : nextStatus === 'shipped'
          ? 'Dikirim'
          : 'Selesai'
      setSuccessMessage(`Status dokumen berhasil diperbarui menjadi "${statusLabel}" dan disinkronkan ke Buku Besar.`)
      await Promise.all([fetchInvoiceDetails(true), fetchLedger(), fetchStockMoves()])
    } catch (err: any) {
      setErrorMessage(err.message)
    } finally {
      setSubmitting(false)
    }
  }

  // Approve & Publish Invoice (Draft -> Processing)
  const handleApproveInvoice = () => handleUpdateDocStatus('processing')

  // Cancel Invoice
  const handleCancelInvoice = async () => {
    if (!confirm('Apakah Anda yakin ingin membatalkan invoice ini? Status pembatalan bersifat permanen dan jurnal pembalikan akan otomatis dibuat.')) {
      return
    }

    setSubmitting(true)
    setErrorMessage('')
    setSuccessMessage('')
    try {
      const response = await fetch(`/api/orders/invoices/${invoiceId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'cancelled' })
      })

      const resJson = await response.json().catch(() => ({}))
      if (!response.ok) {
        throw new Error(resJson.error || 'Gagal membatalkan invoice')
      }

      if (typeof window !== 'undefined') {
        localStorage.removeItem('shapeup_invoices_cache')
      }
      setSuccessMessage('Invoice berhasil dibatalkan dan jurnal pembalikan telah diposting ke Buku Besar.')
      await Promise.all([fetchInvoiceDetails(true), fetchLedger(), fetchStockMoves()])
    } catch (err: any) {
      setErrorMessage(err.message)
    } finally {
      setSubmitting(false)
    }
  }

  // Audit Stock Movement
  const handleAuditStock = async () => {
    setSubmitting(true)
    setErrorMessage('')
    try {
      const response = await fetch(`/api/orders/invoices/${invoiceId}/audit-stock`, {
        method: 'POST'
      })

      if (!response.ok) {
        const resJson = await response.json()
        throw new Error(resJson.error || 'Gagal melakukan audit stok')
      }

      alert('Audit stok selesai! Jika ada penyesuaian yang belum masuk, sistem sudah memprosesnya.')
      fetchStockMoves() // refresh
    } catch (err: any) {
      setErrorMessage(err.message)
    } finally {
      setSubmitting(false)
    }
  }

  // Delete Invoice (Draft only)
  const handleDeleteInvoice = async () => {
    if (!confirm('Apakah Anda yakin ingin menghapus invoice Draft ini secara permanen dari database?')) {
      return
    }

    setSubmitting(true)
    setErrorMessage('')
    try {
      const response = await fetch(`/api/orders/invoices/${invoiceId}`, {
        method: 'DELETE'
      })

      if (!response.ok) {
        const resJson = await response.json()
        throw new Error(resJson.error || 'Gagal menghapus invoice')
      }

      router.push('/orders/invoices')
      router.refresh()
    } catch (err: any) {
      setErrorMessage(err.message)
      setSubmitting(false)
    }
  }

  // Accent Colors Mapping
  const colorThemes: Record<string, { primary: string; text: string; bg: string; border: string }> = {
    slate: { primary: 'bg-slate-700', text: 'text-slate-800', bg: 'bg-slate-50', border: 'border-slate-300' },
    blue: { primary: 'bg-blue-600', text: 'text-blue-700', bg: 'bg-blue-50', border: 'border-blue-300' },
    emerald: { primary: 'bg-emerald-600', text: 'text-emerald-700', bg: 'bg-emerald-50', border: 'border-emerald-300' },
    amber: { primary: 'bg-amber-600', text: 'text-amber-700', bg: 'bg-amber-50', border: 'border-amber-300' },
    indigo: { primary: 'bg-indigo-600', text: 'text-indigo-700', bg: 'bg-indigo-50', border: 'border-indigo-300' },
    rose: { primary: 'bg-rose-600', text: 'text-rose-700', bg: 'bg-rose-50', border: 'border-rose-300' }
  }

  const activeTheme = colorThemes[accentColor] || colorThemes.slate

  // Layout-based Table style
  const getTableStyle = () => {
    switch (layoutStyle) {
      case 'classic':
        return 'w-full text-left border-collapse border border-gray-300'
      case 'minimal':
        return 'w-full text-left border-collapse'
      case 'modern':
      default:
        return 'w-full text-left border-collapse border-b border-gray-200'
    }
  }

  const getThStyle = () => {
    switch (layoutStyle) {
      case 'classic':
        return 'p-3 text-xs font-bold uppercase tracking-wider text-slate-800 border border-gray-300 bg-gray-50'
      case 'minimal':
        return 'py-3 text-xs font-bold uppercase tracking-wider text-[#70706E] border-b border-gray-100'
      case 'modern':
      default:
        return `p-3.5 text-xs font-black uppercase tracking-wider text-white ${activeTheme.primary} rounded-t-sm`
    }
  }

  const getTdStyle = () => {
    switch (layoutStyle) {
      case 'classic':
        return 'p-3 text-sm text-slate-800 border border-gray-300'
      case 'minimal':
        return 'py-3 text-sm text-[#1C1C1A] border-b border-gray-100'
      case 'modern':
      default:
        return 'p-3 text-sm text-[#1C1C1A] border-b border-gray-100'
    }
  }

  const getInvoiceAddress = () => {
    if (invoice?.customers?.address_data) {
      return formatAddress(invoice.customers.address_data)
    }
    
    const raw = (invoice?.raw_source_data || {}) as any
    const s = raw.shipping || raw.billing || {}
    const m = raw.meta_data || []

    const kecamatan = m.find((i: any) => i.key === 'shipping_kecamatan')?.value || 
                      m.find((i: any) => i.key === 'billing_kecamatan')?.value || ""

    if (s.address_1) {
      const parts = [
        s.address_1,
        s.address_2,
        kecamatan,
        s.city,
        s.state,
        s.postcode
      ].filter(Boolean)
      return parts.join(', ')
    }
    
    return null
  }

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center py-40 gap-3">
        <div className="w-10 h-10 border-4 border-blue-600/20 border-t-blue-600 rounded-full animate-spin"></div>
        <p className="text-sm font-bold text-[#70706E]">Memuat data invoice...</p>
      </div>
    )
  }

  if (!invoice) {
    return (
      <div className="text-center py-20">
        <p className="text-5xl mb-4">⚠️</p>
        <p className="text-base font-bold text-[#1C1C1A]">Invoice Tidak Ditemukan</p>
        <p className="text-xs text-[#70706E] mt-1">Invoice tidak tersedia atau Anda tidak memiliki izin akses.</p>
        <Link href="/orders/invoices" className="inline-block mt-4 text-xs font-bold text-[#1E40AF] hover:underline"> Kembali ke daftar </Link>
      </div>
    )
  }

  const getLabelShippingInfo = () => {
    if (!invoice) return ''
    const raw = (invoice.raw_source_data || {}) as any
    const meta = raw.meta_data || []
    
    // Courier
    let activeCourier = courier === 'Lainnya' ? customCourier : courier
    if (!activeCourier) {
      activeCourier = meta.find((m: any) => m.key === 'shapeup_kurir_awb')?.value || 
                      meta.find((m: any) => m.key === '_kurir_awb')?.value || ''
    }
    if (!activeCourier && Array.isArray(raw.shipping_lines) && raw.shipping_lines.length > 0) {
      activeCourier = raw.shipping_lines[0].method_title || ''
    }

    // Resi / Tracking
    let activeResi = trackingNumber
    if (!activeResi) {
      activeResi = meta.find((m: any) => m.key === 'shapeup_resi_awb')?.value || 
                   meta.find((m: any) => m.key === '_resi_awb')?.value || ''
    }

    if (activeCourier && activeResi) {
      return `${activeCourier} - ${activeResi}`
    }
    return activeCourier || activeResi || ''
  }

  const invItems = invoice.items_json || []

  return (
    <div className="space-y-6 text-[#1C1C1A] px-2 py-4">
      {/* Print Specific Styles */}
      <style dangerouslySetInnerHTML={{ __html: `
        @media print {
          body * {
            visibility: hidden;
          }
          #print-invoice-area, #print-invoice-area * {
            visibility: visible;
          }
          #print-invoice-area {
            position: absolute;
            left: 0;
            top: 0;
            width: 100%;
            margin: 0;
            padding: 0;
            border: none;
            box-shadow: none;
          }
          .no-print {
            display: none !important;
          }
        }
      `}} />

      {/* Breadcrumb & Navigation */}
      <div className="flex items-center justify-between no-print">
        <div className="flex items-center gap-2 text-xs font-bold text-[#70706E]">
          <Link href="/orders/invoices" className="hover:text-[#1C1C1A]">Tagihan</Link>
          <span>/</span>
          <span className="text-[#1C1C1A]">{invoice.order_number}</span>
        </div>

        <Link
          href="/orders/invoices"
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-200 rounded-xl transition-all"
        >
          ⬅️ Kembali ke Daftar
        </Link>
      </div>

      {errorMessage && (
        <div className="flex items-center justify-between p-3 text-xs font-bold text-rose-700 bg-rose-50 border border-rose-200 rounded-xl no-print">
          <span>⚠️ {errorMessage}</span>
          <button onClick={() => setErrorMessage('')} className="text-rose-500 hover:text-rose-800 px-2">✕</button>
        </div>
      )}

      {successMessage && (
        <div className="flex items-center justify-between p-3 text-xs font-bold text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-xl no-print">
          <span>✅ {successMessage}</span>
          <button onClick={() => setSuccessMessage('')} className="text-emerald-600 hover:text-emerald-900 px-2">✕</button>
        </div>
      )}

      {/* Grid: Preview (Left) & Controls (Right) */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-start">
        {/* INVOICE PREVIEW (Left Side) */}
        <div className="lg:col-span-2 space-y-6">
          {/* Invoice Document Box */}
          <div
            id="print-invoice-area"
            className="relative p-8 sm:p-12 bg-white rounded-2xl border border-[#EBEBEA] shadow-md space-y-8 min-h-[842px] transition-all overflow-hidden"
          >
            {/* Watermark / Stamp */}
            {invoice.payment_status === 'paid' && (
              <div className="absolute top-28 right-8 pointer-events-none opacity-25 transform rotate-[-12deg] border-4 border-emerald-600 text-emerald-700 font-black text-4xl px-6 py-2 rounded-2xl tracking-widest uppercase select-none">
                LUNAS
              </div>
            )}
            {invoice.payment_status === 'partial' && (
              <div className="absolute top-28 right-8 pointer-events-none opacity-25 transform rotate-[-12deg] border-4 border-amber-600 text-amber-700 font-black text-3xl px-6 py-2 rounded-2xl tracking-widest uppercase select-none">
                DP DITERIMA
              </div>
            )}
            {invoice.status === 'cancelled' && (
              <div className="absolute top-28 right-8 pointer-events-none opacity-25 transform rotate-[-12deg] border-4 border-rose-600 text-rose-700 font-black text-4xl px-6 py-2 rounded-2xl tracking-widest uppercase select-none">
                BATAL
              </div>
            )}
            {invoice.status === 'pending' && (
              <div className="absolute top-28 right-8 pointer-events-none opacity-25 transform rotate-[-12deg] border-4 border-slate-400 text-slate-500 font-black text-4xl px-6 py-2 rounded-2xl tracking-widest uppercase select-none">
                DRAFT
              </div>
            )}

            {/* Top Bar: Company Name & Logo, Invoice Title */}
            <div className="flex flex-col sm:flex-row justify-between items-start gap-4 pb-6 border-b border-gray-100">
              <div className="space-y-1">
                <div className="text-xl font-black text-[#1C1C1A] tracking-tight">{businessName}</div>
                <div className="text-xs text-[#70706E]">Penerbit Faktur Resmi</div>
                {invoice.creator && (
                  <div className="text-[10px] text-[#70706E]">
                    Dibuat oleh: <span className="font-bold text-slate-800">{invoice.creator.full_name}</span>
                  </div>
                )}
              </div>

              <div className="text-right sm:text-right space-y-1">
                <h1 className={`text-2xl font-black tracking-wider uppercase ${activeTheme.text}`}>
                  {customTitle}
                </h1>
                {customSubtitle && (
                  <p className="text-xs text-[#70706E] font-medium max-w-xs">{customSubtitle}</p>
                )}
                <div className="text-xs text-[#70706E] mt-2 font-mono">
                  # {invoice.order_number}
                </div>
                {invoice.raw_source_data?.source_order?.reference_no && (
                  <div className="text-[11px] text-[#70706E] font-mono">
                    Ref / PO: <span className="font-bold text-[#1C1C1A]">{invoice.raw_source_data.source_order.reference_no}</span>
                  </div>
                )}
                {invoice.source_platform && invoice.source_platform !== 'Invoice' && (
                  <div className="text-[11px] text-[#70706E]">
                    Sumber: <span className="font-bold text-[#1C1C1A]">{invoice.source_platform}</span>
                  </div>
                )}
              </div>
            </div>

            {/* Billing Details: Bill From & Bill To */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-8 text-xs">
              <div className="space-y-2">
                <div className="font-bold text-[#70706E] uppercase tracking-wider">Penerima Tagihan (Bill To)</div>
                {invoice.customers ? (
                  <div className="space-y-1 text-sm">
                    <p className="font-black text-[#1C1C1A]">{invoice.customers.name}</p>
                    {invoice.customers.phone ? (
                      <p className="text-xs text-[#70706E] font-mono">📱 {invoice.customers.phone}</p>
                    ) : null}
                    {invoice.customers.email && (
                      <p className="text-xs text-[#70706E]">✉️ {invoice.customers.email}</p>
                    )}
                    {(() => {
                      const mk = invoice.customers?.metadata?.marketplace_profiles || invoice.raw_source_data?.source_order?.marketplace_profiles
                      if (!mk || typeof mk !== 'object') return null
                      const list = Object.entries(mk).filter(([k, v]) => Boolean(v) && k !== 'other_platform')
                      if (list.length === 0) return null
                      return (
                        <div className="flex flex-wrap gap-1.5 pt-1">
                          {list.map(([platform, handle]) => {
                            const displayPlatform =
                              platform === 'other_handle'
                                ? (mk.other_platform ? String(mk.other_platform).trim() : 'Marketplace')
                                : platform
                            return (
                              <span
                                key={platform}
                                className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-md bg-slate-100 text-slate-700 border border-slate-200/80"
                              >
                                <span>{platform === 'shopee' ? '🛍️' : platform === 'tiktok' ? '🎵' : platform === 'tokopedia' ? '🟢' : '🏷️'}</span>
                                <span className="capitalize">{displayPlatform}:</span>
                                <span className="font-mono text-slate-900 font-bold">{String(handle).replace(/^@/, '')}</span>
                              </span>
                            )
                          })}
                        </div>
                      )
                    })()}
                    {showAddress && getInvoiceAddress() && (
                      <p className="text-xs text-[#70706E] pt-1 border-t border-dashed border-gray-100">
                        📍 {getInvoiceAddress()}
                      </p>
                    )}
                    {showShipping && (courier || trackingNumber) && (
                      <div className="text-xs text-slate-700 bg-slate-50 border border-slate-100 p-2.5 rounded-xl space-y-1 mt-2.5">
                        {courier && (
                          <div>
                            <span className="text-[#70706E] font-bold">Kurir:</span>{' '}
                            <span className="font-black text-[#1C1C1A]">{courier === 'Lainnya' ? customCourier : courier}</span>
                          </div>
                        )}
                        {trackingNumber && (
                          <div>
                            <span className="text-[#70706E] font-bold">No. Resi:</span>{' '}
                            <span className="font-mono font-black text-[#1C1C1A]">{trackingNumber}</span>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="space-y-1 text-sm">
                    <p className="text-slate-500 font-semibold italic">Customer Umum</p>
                    {showAddress && getInvoiceAddress() && (
                      <p className="text-xs text-[#70706E] pt-1 border-t border-dashed border-gray-100">
                        📍 {getInvoiceAddress()}
                      </p>
                    )}
                  </div>
                )}
              </div>

              <div className="space-y-1.5 sm:text-right font-medium">
                <div className="flex justify-between sm:justify-end gap-4 text-[#70706E]">
                  <span>Tanggal Faktur:</span>
                  <span className="text-[#1C1C1A] font-bold">
                    {formatDisplayDate(invoice.order_date, 'medium', businessTimezone)}
                  </span>
                </div>
                {invoice.raw_source_data?.due_date && (
                  <div className="flex justify-between sm:justify-end gap-4 text-[#70706E]">
                    <span>Tanggal Jatuh Tempo:</span>
                    <span className="text-[#1C1C1A] font-bold">
                      {formatDisplayDate(invoice.raw_source_data.due_date, 'medium', businessTimezone)}
                    </span>
                  </div>
                )}
                <div className="flex justify-between sm:justify-end gap-4 text-[#70706E]">
                  <span>Status Dokumen:</span>
                  <span className="font-bold uppercase text-[#1C1C1A]">
                    {invoice.status === 'pending' ? 'Draft' : invoice.status === 'processing' ? 'Diterbitkan' : invoice.status === 'shipped' ? 'Dikirim' : invoice.status === 'completed' ? 'Selesai' : 'Batal'}
                  </span>
                </div>
                <div className="flex justify-between sm:justify-end gap-4 text-[#70706E]">
                  <span>Status Bayar:</span>
                  <span className={`font-black uppercase ${invoice.payment_status === 'paid' ? 'text-emerald-700' : invoice.payment_status === 'partial' ? 'text-amber-700' : 'text-rose-700'}`}>
                    {invoice.payment_status === 'paid' ? 'Lunas' : invoice.payment_status === 'partial' ? 'Bayar Sebagian (DP)' : 'Belum Bayar'}
                  </span>
                </div>
                {(invoice.payment_status === 'paid' || invoice.payment_status === 'partial') && invoice.payment_method && (
                  <div className="flex justify-between sm:justify-end gap-4 text-emerald-700">
                    <span>Metode:</span>
                    <span className="font-extrabold">{invoice.payment_method}</span>
                  </div>
                )}
              </div>
            </div>

            {/* Line Items Table */}
            <div className="overflow-x-auto pt-4">
              <table className={getTableStyle()}>
                <thead>
                  <tr>
                    <th className={getThStyle()}>Item / Deskripsi</th>
                    {showSku && <th className={getThStyle()}>SKU</th>}
                    <th className={`${getThStyle()} text-center`}>Kuantitas</th>
                    <th className={`${getThStyle()} text-right`}>Harga Satuan</th>
                    <th className={`${getThStyle()} text-right rounded-tr-sm`}>Total</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {invItems.map((item, idx) => {
                    const price = Number(item.price || 0)
                    const qty = Number(item.quantity || 1)
                    const discount = Number(item.discount || 0)
                    const hasDiscount = discount > 0
                    const discountedPrice = Math.max(0, price - discount)
                    const lineOriginalTotal = price * qty
                    const lineFinalTotal = discountedPrice * qty

                    return (
                      <tr key={idx}>
                        <td className={getTdStyle()}>
                          <div className="font-bold text-[#1C1C1A]">{item.name}</div>
                          {showDescription && item.description && (
                            <div className="text-xs text-[#70706E] mt-0.5 whitespace-pre-wrap">{item.description}</div>
                          )}
                        </td>
                        {showSku && (
                          <td className={`${getTdStyle()} font-mono text-xs text-[#70706E]`}>
                            {item.sku || '-'}
                          </td>
                        )}
                        <td className={`${getTdStyle()} text-center font-bold text-slate-700`}>
                          {qty}
                        </td>
                        <td className={`${getTdStyle()} text-right text-slate-600`}>
                          {hasDiscount && (
                            <div className="text-[10px] text-gray-400 line-through">
                              {formatIDR(price)}
                            </div>
                          )}
                          <div>
                            {formatIDR(discountedPrice)}
                          </div>
                          {hasDiscount && (
                            <div className="text-[9px] text-rose-600 font-bold">
                              (Potongan {formatIDR(discount)})
                            </div>
                          )}
                        </td>
                        <td className={`${getTdStyle()} text-right font-black text-slate-800`}>
                          {hasDiscount && (
                            <div className="text-[10px] text-gray-400 line-through">
                              {formatIDR(lineOriginalTotal)}
                            </div>
                          )}
                          <div className={hasDiscount ? 'text-rose-700' : ''}>
                            {formatIDR(lineFinalTotal)}
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>

            {/* Totals Summary */}
            <div className="flex justify-end pt-4">
              <div className="w-full sm:w-80 text-xs font-semibold text-[#70706E] divide-y divide-gray-100">
                <div className="py-2.5 flex justify-between">
                  <span>Subtotal</span>
                  <span className="text-[#1C1C1A] font-bold">{formatIDR(invoice.subtotal)}</span>
                </div>

                {Number(invoice.discount_amount) > 0 && (
                  <div className="py-2.5 flex justify-between text-rose-600">
                    <span>Diskon</span>
                    <span className="font-bold">-{formatIDR(invoice.discount_amount)}</span>
                  </div>
                )}

                {Number(invoice.shipping_cost) > 0 && (
                  <div className="py-2.5 flex justify-between">
                    <span>Biaya Pengiriman</span>
                    <span className="text-[#1C1C1A] font-bold">+{formatIDR(invoice.shipping_cost)}</span>
                  </div>
                )}

                {Number(invoice.other_fees) > 0 && (
                  <div className="py-2.5 flex justify-between">
                    <span>Biaya Lainnya</span>
                    <span className="text-[#1C1C1A] font-bold">+{formatIDR(invoice.other_fees)}</span>
                  </div>
                )}

                {taxSummary.hasTax && (() => {
                  const customRatioLine = taxSummary.taxLines.find(
                    l => typeof l.dpp_ratio === 'number' && l.dpp_ratio > 0 && l.dpp_ratio < 0.9999
                  )
                  const showDppRow =
                    (taxSummary.isInclusive && taxSummary.salesTaxTotal > 0) || Boolean(customRatioLine)
                  const primaryDpp = customRatioLine
                    ? customRatioLine.taxable_amount
                    : Number(
                        (invoice.raw_source_data as any)?.net_revenue_subtotal ??
                          Math.max(
                            0,
                            Number(invoice.subtotal || 0) -
                              Number(invoice.discount_amount || 0) -
                              taxSummary.salesTaxTotal
                          )
                      )
                  const dppLabelSuffix = customRatioLine
                    ? Math.abs((customRatioLine.dpp_ratio ?? 1) - 11 / 12) < 0.001
                      ? ' (11/12)'
                      : ` (${Math.round((customRatioLine.dpp_ratio ?? 1) * 1000) / 10}%)`
                    : ''

                  return (
                    <>
                      {showDppRow && primaryDpp > 0 && (
                        <div className="py-2.5 flex justify-between">
                          <span>DPP (Dasar Pengenaan Pajak){dppLabelSuffix}</span>
                          <span className="text-[#1C1C1A] font-bold">{formatIDR(primaryDpp)}</span>
                        </div>
                      )}

                    {taxSummary.taxLines.length > 0 ? (
                      taxSummary.taxLines.map((line, idx) => {
                        const isWithholding = line.tax_type === 'withholding_tax'
                        return (
                          <div
                            key={`${line.tax_id || line.name}-${idx}`}
                            className={`py-2.5 flex justify-between ${isWithholding ? 'text-amber-700' : ''}`}
                          >
                            <span>
                              {isWithholding ? `${line.name} (Potong)` : line.name}
                              {!isWithholding && line.is_inclusive ? ' (Inklusif)' : ''}
                            </span>
                            <span className={`font-bold ${isWithholding ? 'text-amber-700' : 'text-[#1C1C1A]'}`}>
                              {isWithholding
                                ? `-${formatIDR(line.tax_amount)}`
                                : line.is_inclusive
                                ? formatIDR(line.tax_amount)
                                : `+${formatIDR(line.tax_amount)}`}
                            </span>
                          </div>
                        )
                      })
                    ) : (
                      taxSummary.salesTaxTotal > 0 && (
                        <div className="py-2.5 flex justify-between">
                          <span>Pajak</span>
                          <span className="text-[#1C1C1A] font-bold">
                            {taxSummary.isInclusive
                              ? formatIDR(taxSummary.salesTaxTotal)
                              : `+${formatIDR(taxSummary.salesTaxTotal)}`}
                          </span>
                        </div>
                      )
                    )}
                    </>
                  )
                })()}

                {Number(invoice.returned_total) > 0 && (() => {
                  const baseBeforeReturn =
                    Number(invoice.subtotal || 0) -
                    Number(invoice.discount_amount || 0) +
                    Number(invoice.shipping_cost || 0) +
                    Number(invoice.other_fees || 0) +
                    (taxSummary.isInclusive ? 0 : taxSummary.salesTaxTotal) -
                    taxSummary.withholdingTaxTotal
                  const exactDeduction = Math.max(
                    0,
                    baseBeforeReturn > Number(invoice.grand_total || 0)
                      ? baseBeforeReturn - Number(invoice.grand_total || 0)
                      : Number(invoice.returned_total || 0)
                  )
                  return (
                    <div className="py-2.5 flex justify-between text-rose-700 font-bold">
                      <span>Dikurangi Retur / Nota Kredit</span>
                      <span>-{formatIDR(exactDeduction)}</span>
                    </div>
                  )
                })()}

                <div className="py-3 flex justify-between text-base font-black text-[#1C1C1A] border-t-2 border-slate-800">
                  <span>{Number(invoice.returned_total) > 0 ? 'Total Tagihan Bersih' : 'Total Tagihan'}</span>
                  <span className={`${activeTheme.text}`}>{formatIDR(invoice.grand_total)}</span>
                </div>

                {Number(invoice.amount_paid) > 0 && (
                  <div className="py-2 flex justify-between text-xs font-bold text-emerald-700">
                    <span>Telah Dibayar</span>
                    <span>+{formatIDR(Number(invoice.amount_paid))}</span>
                  </div>
                )}

                {invoice.payment_status !== 'paid' && invoice.status !== 'cancelled' && (
                  <div className="py-2.5 flex justify-between text-sm font-black text-rose-700 border-t border-dashed border-gray-200">
                    <span>Sisa Tagihan</span>
                    <span>{formatIDR(Math.max(0, invoice.grand_total - Number(invoice.amount_paid || 0)))}</span>
                  </div>
                )}
              </div>
            </div>

            {/* Notes / Footer */}
            {showNotes && customNotes && (
              <div className="pt-8 border-t border-gray-100 text-xs space-y-2">
                <div className="font-bold text-[#70706E] uppercase tracking-wider">Catatan Pembayaran & Informasi Tambahan</div>
                <p className="text-[#1C1C1A] whitespace-pre-wrap leading-relaxed bg-gray-50 p-4 rounded-xl border border-gray-100">
                  {customNotes}
                </p>
              </div>
            )}
          </div>
        </div>

        {/* SIDE ACTIONS PANEL (Right Side) */}
        <div className="space-y-6 no-print">
          {/* Status Badge header */}
          <div className="p-5 bg-white rounded-2xl border border-[#EBEBEA] shadow-sm space-y-4">
            {/* Dual Status: Dokumen & Pembayaran */}
            <div className="space-y-3 pb-3 border-b border-gray-100">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-[#70706E] uppercase tracking-wider">Status Dokumen</span>
                {invoice.status === 'pending' && (
                  <span className="px-3 py-1 text-xs font-black rounded-xl bg-amber-50 text-amber-700 border border-amber-200 shadow-sm">📝 DRAFT</span>
                )}
                {invoice.status === 'processing' && (
                  <span className="px-3 py-1 text-xs font-black rounded-xl bg-blue-50 text-blue-700 border border-blue-200 shadow-sm">🚀 DITERBITKAN</span>
                )}
                {invoice.status === 'shipped' && (
                  <span className="px-3 py-1 text-xs font-black rounded-xl bg-indigo-50 text-indigo-700 border border-indigo-200 shadow-sm">📦 DIKIRIM</span>
                )}
                {invoice.status === 'completed' && (
                  <span className="px-3 py-1 text-xs font-black rounded-xl bg-slate-100 text-slate-800 border border-slate-200 shadow-sm">✅ SELESAI</span>
                )}
                {invoice.status === 'cancelled' && (
                  <span className="px-3 py-1 text-xs font-black rounded-xl bg-rose-50 text-rose-700 border border-rose-200 shadow-sm">❌ BATAL</span>
                )}
              </div>

              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-[#70706E] uppercase tracking-wider">Status Bayar</span>
                {invoice.payment_status === 'paid' && (
                  <span className="px-3 py-1 text-xs font-black rounded-xl bg-emerald-50 text-emerald-700 border border-emerald-200 shadow-sm">🟢 LUNAS</span>
                )}
                {invoice.payment_status === 'partial' && (
                  <span className="px-3 py-1 text-xs font-black rounded-xl bg-amber-50 text-amber-700 border border-amber-200 shadow-sm">🟡 SEBAGIAN (DP)</span>
                )}
                {(!invoice.payment_status || invoice.payment_status === 'unpaid') && (
                  <span className="px-3 py-1 text-xs font-black rounded-xl bg-rose-50 text-rose-700 border border-rose-200 shadow-sm">🔴 BELUM BAYAR</span>
                )}
              </div>

              {/* Financial Balance Summary */}
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-1.5 text-xs">
                {Number(invoice.returned_total) > 0 && (
                  <div className="flex justify-between font-bold text-rose-600">
                    <span>Potongan Nota Kredit / RMA:</span>
                    <span>-{formatIDR(Number(invoice.returned_total))}</span>
                  </div>
                )}
                <div className="flex justify-between font-bold text-slate-600">
                  <span>{Number(invoice.returned_total) > 0 ? 'Tagihan Bersih:' : 'Grand Total:'}</span>
                  <span className="text-slate-900 font-extrabold">{formatIDR(invoice.grand_total)}</span>
                </div>
                <div className="flex justify-between font-bold text-emerald-700">
                  <span>Telah Dibayar:</span>
                  <span>{formatIDR(Number(invoice.amount_paid || 0))}</span>
                </div>
                {invoice.payment_status !== 'paid' && invoice.status !== 'cancelled' && (
                  <div className="flex justify-between font-extrabold text-rose-700 pt-1 border-t border-slate-200">
                    <span>Sisa Tagihan:</span>
                    <span>{formatIDR(Math.max(0, invoice.grand_total - Number(invoice.amount_paid || 0)))}</span>
                  </div>
                )}
              </div>

              {/* Source Order Attribution Card */}
              <div className="p-3 bg-blue-50/50 border border-blue-100 rounded-xl space-y-1 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-[#70706E] font-bold">Kanal Sumber:</span>
                  <span className="font-extrabold text-blue-900">
                    {invoice.raw_source_data?.source_order?.channel || invoice.source_platform || 'Invoice'}
                  </span>
                </div>
                {invoice.raw_source_data?.source_order?.reference_no && (
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-[#70706E]">No. Ref / PO:</span>
                    <span className="font-mono font-bold text-slate-800">
                      {invoice.raw_source_data.source_order.reference_no}
                    </span>
                  </div>
                )}
                {(invoice.raw_source_data?.source_order?.utm_source || invoice.raw_source_data?.source_order?.utm_campaign) && (
                  <div className="text-[10px] text-slate-500 pt-1 border-t border-blue-100/60">
                    Attribution: {invoice.raw_source_data.source_order.utm_source && `utm_source=${invoice.raw_source_data.source_order.utm_source}`}
                    {invoice.raw_source_data.source_order.utm_campaign && ` • utm_campaign=${invoice.raw_source_data.source_order.utm_campaign}`}
                  </div>
                )}
              </div>
            </div>

            <div className="flex border-b border-[#EBEBEA] text-xs font-bold">
              <button
                type="button"
                onClick={() => setActiveTab('actions')}
                className={`flex-1 pb-2 border-b-2 text-center transition-all ${
                  activeTab === 'actions' ? 'border-[#1E40AF] text-[#1E40AF]' : 'border-transparent text-[#70706E]'
                }`}
              >
                Aksi & Status
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('design')}
                className={`flex-1 pb-2 border-b-2 text-center transition-all ${
                  activeTab === 'design' ? 'border-[#1E40AF] text-[#1E40AF]' : 'border-transparent text-[#70706E]'
                }`}
              >
                Desain
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('ledger')}
                className={`flex-1 pb-2 border-b-2 text-center transition-all ${
                  activeTab === 'ledger' ? 'border-[#1E40AF] text-[#1E40AF]' : 'border-transparent text-[#70706E]'
                }`}
              >
                Jurnal Ledger
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('stock_ledger')}
                className={`flex-1 pb-2 border-b-2 text-center transition-all ${
                  activeTab === 'stock_ledger' ? 'border-[#1E40AF] text-[#1E40AF]' : 'border-transparent text-[#70706E]'
                }`}
              >
                History Stok
              </button>
            </div>

            {/* TAB CONTENT: ACTIONS */}
            {activeTab === 'actions' && (
              <div className="space-y-3 pt-2">
                <button
                  type="button"
                  onClick={() => window.print()}
                  className="w-full py-2.5 text-xs font-bold text-slate-800 bg-white hover:bg-slate-100 border border-slate-200 rounded-xl shadow-sm transition-all"
                >
                  🖨️ Cetak / Simpan PDF
                </button>

                <button
                  type="button"
                  onClick={handlePrintLabelDirectly}
                  className="w-full py-2.5 text-xs font-bold text-[#1E40AF] bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-xl shadow-sm transition-all"
                >
                  📦 Cetak Label Pengiriman (A6)
                </button>

                {!canEdit && (
                  <div className="p-3 bg-amber-50 border border-amber-250 rounded-xl text-[11px] text-amber-800 font-semibold leading-relaxed">
                    ℹ️ Anda memiliki hak akses baca-saja. Tombol edit, terbitkan, batalkan, dan hapus dinonaktifkan karena Anda bukan pembuat invoice ini atau Admin.
                  </div>
                )}

                {/* Odoo-Style Customer Store Credit Banner if unpaid/partial & customer has active Store Credit */}
                {canEdit &&
                  invoice.payment_status !== 'paid' &&
                  invoice.status !== 'cancelled' &&
                  Number(invoice.customer_store_credit_balance || 0) > 0 && (
                    <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl space-y-2 text-xs">
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="font-extrabold text-emerald-950 flex items-center gap-1">
                            <span>🪙 Saldo Kredit Pelanggan Tersedia</span>
                          </div>
                          <p className="text-[11px] text-emerald-800 mt-0.5 leading-snug">
                            <strong>{invoice.customers?.name || 'Pelanggan'}</strong> memiliki deposit kredit retur sebesar{' '}
                            <strong className="tabular-nums">
                              {formatIDR(Number(invoice.customer_store_credit_balance || 0))}
                            </strong>
                            .
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => openRecordPaymentModal(true)}
                        className="w-full py-2 px-3 text-xs font-extrabold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg shadow-2xs transition-all cursor-pointer"
                      >
                        ⚡ Gunakan Saldo Kredit (Potong Tagihan Ini)
                      </button>
                    </div>
                  )}

                {/* Record Payment button if not paid and not cancelled */}
                {invoice.payment_status !== 'paid' && invoice.status !== 'cancelled' && (
                  <button
                    type="button"
                    onClick={() => openRecordPaymentModal(false)}
                    className="w-full py-2.5 text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 rounded-xl shadow-sm transition-all cursor-pointer"
                  >
                    💰 Catat Pembayaran / DP / Pelunasan
                  </button>
                )}

                {/* RMA / Credit Memo Action for published active invoices */}
                {canEdit && ['processing', 'shipped', 'completed'].includes(invoice.status) && (
                  <button
                    type="button"
                    onClick={() => setShowRmaModal(true)}
                    className="w-full py-2.5 text-xs font-bold text-amber-900 bg-amber-50 hover:bg-amber-100 border border-amber-300 rounded-xl shadow-2xs transition-all cursor-pointer"
                  >
                    🔄 Ajukan Retur / Nota Kredit (RMA)
                  </button>
                )}

                {invoice.status === 'pending' && (
                  <>
                    {canEdit && (
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={handleApproveInvoice}
                        className="w-full py-2.5 text-xs font-bold text-white bg-slate-800 hover:bg-slate-900 rounded-xl transition-all"
                      >
                        🚀 Kirim & Terbitkan (Outstanding)
                      </button>
                    )}

                    {canEdit && (
                      <Link
                        href={`/orders/invoices/${invoiceId}/edit`}
                        className="block w-full py-2.5 text-xs text-center font-bold text-slate-700 bg-white hover:bg-slate-50 border border-slate-200 rounded-xl transition-all"
                      >
                        ✏️ Edit Invoice
                      </Link>
                    )}

                    {canEdit && (
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={handleDeleteInvoice}
                        className="w-full py-2 text-xs font-bold text-rose-600 hover:bg-rose-50 rounded-xl transition-all"
                      >
                        🗑️ Hapus Invoice Draft
                      </button>
                    )}
                  </>
                )}

                {invoice.status === 'processing' && (
                  <>
                    {canEdit && (
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={() => handleUpdateDocStatus('shipped')}
                        className="w-full py-2.5 text-xs font-bold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 rounded-xl shadow-sm transition-all cursor-pointer"
                      >
                        📦 Tandai Dikirim (Potong Stok)
                      </button>
                    )}

                    {canEdit && (
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={() => handleUpdateDocStatus('completed')}
                        className="w-full py-2 text-xs font-bold text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 rounded-xl transition-all cursor-pointer"
                      >
                        ✅ Tandai Selesai
                      </button>
                    )}

                    {canEdit && (
                      <Link
                        href={`/orders/invoices/${invoiceId}/edit`}
                        className="block w-full py-2.5 text-xs text-center font-bold text-slate-700 bg-white hover:bg-slate-50 border border-slate-200 rounded-xl transition-all"
                      >
                        ✏️ Edit Invoice
                      </Link>
                    )}

                    {canEdit && (
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={handleCancelInvoice}
                        className="w-full py-2 text-xs font-bold text-rose-600 hover:bg-rose-50 rounded-xl transition-all"
                      >
                        🚫 Batalkan / Void Invoice
                      </button>
                    )}
                  </>
                )}

                {invoice.status === 'shipped' && (
                  <>
                    <div className="p-3 bg-indigo-50 border border-indigo-100 rounded-xl text-[11px] text-indigo-800 font-semibold leading-relaxed">
                      📦 Barang dalam pengiriman. Stok fisik gudang dan jurnal HPP telah disesuaikan sesuai pengaturan pemicu.
                    </div>

                    {canEdit && (
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={() => handleUpdateDocStatus('completed')}
                        className="w-full py-2.5 text-xs font-bold text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 rounded-xl shadow-sm transition-all cursor-pointer"
                      >
                        ✅ Tandai Selesai (Pesanan Tuntas)
                      </button>
                    )}

                    {canEdit && (
                      <Link
                        href={`/orders/invoices/${invoiceId}/edit`}
                        className="block w-full py-2.5 text-xs text-center font-bold text-slate-700 bg-white hover:bg-slate-50 border border-slate-200 rounded-xl transition-all"
                      >
                        ✏️ Edit Invoice
                      </Link>
                    )}

                    {canEdit && (
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={handleCancelInvoice}
                        className="w-full py-2 text-xs font-bold text-rose-600 hover:bg-rose-50 rounded-xl transition-all"
                      >
                        🚫 Batalkan / Void Invoice
                      </button>
                    )}
                  </>
                )}

                {invoice.status === 'completed' && (
                  <>
                    <div className="p-3 bg-emerald-50 border border-emerald-100 rounded-xl text-[11px] text-emerald-800 font-semibold leading-relaxed">
                      {invoice.payment_status === 'paid'
                        ? '✅ Pesanan Selesai & Lunas: Pembayaran telah dicatat dan kas/bank serta piutang telah disesuaikan secara otomatis di ledger akuntansi.'
                        : `✅ Pesanan Selesai: Barang/pekerjaan telah tuntas diserahkan. Tagihan saat ini berstatus ${invoice.payment_status === 'partial' ? 'Sebagian / DP' : 'Belum Lunas'} di buku piutang.`}
                    </div>

                    {canEdit && (
                      <Link
                        href={`/orders/invoices/${invoiceId}/edit`}
                        className="block w-full py-2.5 text-xs text-center font-bold text-slate-700 bg-white hover:bg-slate-50 border border-slate-200 rounded-xl transition-all"
                      >
                        ✏️ Edit Invoice / Desain
                      </Link>
                    )}

                    {canEdit && (
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={handleCancelInvoice}
                        className="w-full py-2 text-xs font-bold text-rose-600 hover:bg-rose-50 rounded-xl transition-all"
                      >
                        🚫 Batalkan & Balik Jurnal (Refund)
                      </button>
                    )}
                  </>
                )}

                {invoice.status === 'cancelled' && (
                  <div className="p-3 bg-rose-50 border border-rose-100 rounded-xl text-[11px] text-rose-800 font-semibold leading-relaxed">
                    Invoice ini dibatalkan secara resmi. Jurnal penyesuaian/pembalikan telah dicatat untuk meniadakan piutang & pendapatan.
                  </div>
                )}

                {/* Payment History List & Audit Trail (Append-Only Ledger) */}
                {((invoice.payments && invoice.payments.length > 0) ||
                  (invoice.payment_history && invoice.payment_history.length > 0) ||
                  Number(invoice.amount_paid || 0) > 0) && (() => {
                  const activePayments = invoice.payments || []
                  const allHistory = invoice.payment_history || []
                  const voidedOriginals = allHistory.filter(p => p.payment_kind === 'payment' && p.is_voided)

                  return (
                    <div className="pt-3 border-t border-slate-200/80 space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] font-bold text-[#70706E] uppercase tracking-wider">
                          Riwayat Pembayaran ({activePayments.length > 0 ? activePayments.length : (Number(invoice.amount_paid || 0) > 0 ? 1 : 0)} Aktif):
                        </span>
                        {voidedOriginals.length > 0 && (
                          <button
                            type="button"
                            onClick={() => setShowVoidedHistory(prev => !prev)}
                            className="text-[10px] font-bold text-slate-600 hover:text-slate-900 underline cursor-pointer"
                          >
                            {showVoidedHistory ? 'Sembunyikan Void' : `Lihat ${voidedOriginals.length} Void`}
                          </button>
                        )}
                      </div>

                      <div className="space-y-2 max-h-64 overflow-y-auto pr-0.5">
                        {activePayments.length > 0 ? (
                          activePayments.map((p, pIdx) => {
                            const rawDate = p.payment_date || p.date || p.created_at
                            const accountLabel = p.payment_account
                              ? `[${p.payment_account.code}] ${p.payment_account.name}`
                              : (p.payment_method || 'Pembayaran')
                            return (
                              <div key={p.id || pIdx} className="p-2.5 bg-slate-50 border border-slate-200 rounded-xl space-y-2 text-xs">
                                <div className="flex justify-between items-start gap-2">
                                  <div>
                                    <div className="flex items-center gap-1.5 flex-wrap">
                                      <span className="font-bold text-slate-800">{accountLabel}</span>
                                      <span className="px-1.5 py-0.5 text-[9px] font-extrabold uppercase rounded bg-emerald-100 text-emerald-800">
                                        Diterima
                                      </span>
                                    </div>
                                    <div className="text-[10px] text-slate-500 font-mono mt-0.5">
                                      {rawDate ? new Date(rawDate).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' }) : '-'}
                                      {p.notes ? ` • ${p.notes}` : ''}
                                    </div>
                                  </div>
                                  <div className="font-extrabold text-emerald-700 shrink-0">
                                    {formatIDR(Number(p.amount || 0))}
                                  </div>
                                </div>

                                {canEdit && invoice.status !== 'cancelled' && (
                                  <div className="flex items-center justify-end gap-1.5 pt-1.5 border-t border-slate-200/70">
                                    <button
                                      type="button"
                                      disabled={submitting}
                                      onClick={() => openReplacePaymentModal(p)}
                                      title="Void pembayaran ini dan langsung ganti ke akun Kas/Bank atau metode bayar lain"
                                      className="px-2.5 py-1 bg-white hover:bg-blue-50 text-blue-700 border border-blue-200 rounded-lg text-[10px] font-bold transition-all cursor-pointer"
                                    >
                                      🔄 Ganti Pembayaran
                                    </button>
                                    <button
                                      type="button"
                                      disabled={submitting}
                                      onClick={() => openVoidPaymentModal(p)}
                                      title="Batalkan (Void) pembayaran ini dan buka kembali saldo piutang invoice"
                                      className="px-2.5 py-1 bg-white hover:bg-rose-50 text-rose-600 border border-rose-200 rounded-lg text-[10px] font-bold transition-all cursor-pointer"
                                    >
                                      🚫 Void
                                    </button>
                                  </div>
                                )}
                              </div>
                            )
                          })
                        ) : Number(invoice.amount_paid || 0) > 0 ? (
                          <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-xl space-y-2 text-xs">
                            <div className="flex justify-between items-start gap-2">
                              <div>
                                <div className="flex items-center gap-1.5">
                                  <span className="font-bold text-slate-800">{invoice.payment_method || 'Pembayaran Tercatat'}</span>
                                  <span className="px-1.5 py-0.5 text-[9px] font-extrabold uppercase rounded bg-emerald-100 text-emerald-800">
                                    Diterima
                                  </span>
                                </div>
                                <div className="text-[10px] text-slate-500 font-mono mt-0.5">
                                  {invoice.order_date ? new Date(invoice.order_date).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' }) : '-'}
                                  {' • Data Historis'}
                                </div>
                              </div>
                              <div className="font-extrabold text-emerald-700 shrink-0">
                                {formatIDR(Number(invoice.amount_paid || 0))}
                              </div>
                            </div>

                            {canEdit && invoice.status !== 'cancelled' && (
                              <div className="flex items-center justify-end gap-1.5 pt-1.5 border-t border-slate-200/70">
                                <button
                                  type="button"
                                  disabled={submitting}
                                  onClick={() => openReplacePaymentModal(null)}
                                  className="px-2.5 py-1 bg-white hover:bg-blue-50 text-blue-700 border border-blue-200 rounded-lg text-[10px] font-bold transition-all cursor-pointer"
                                >
                                  🔄 Ganti Pembayaran
                                </button>
                                <button
                                  type="button"
                                  disabled={submitting}
                                  onClick={() => openVoidPaymentModal(null)}
                                  className="px-2.5 py-1 bg-white hover:bg-rose-50 text-rose-600 border border-rose-200 rounded-lg text-[10px] font-bold transition-all cursor-pointer"
                                >
                                  🚫 Void
                                </button>
                              </div>
                            )}
                          </div>
                        ) : (
                          <div className="p-2.5 bg-amber-50/70 border border-amber-200 rounded-xl text-[11px] text-amber-800 font-medium">
                            Seluruh pembayaran sebelumnya telah di-void. Tagihan saat ini berstatus Belum Bayar.
                          </div>
                        )}

                        {/* Voided Payments Audit Trail */}
                        {(showVoidedHistory || (activePayments.length === 0 && Number(invoice.amount_paid || 0) === 0)) &&
                          voidedOriginals.map((vp, vIdx) => {
                            const rawDate = vp.payment_date || vp.date || vp.created_at
                            const accountLabel = vp.payment_account
                              ? `[${vp.payment_account.code}] ${vp.payment_account.name}`
                              : (vp.payment_method || 'Pembayaran')
                            return (
                              <div
                                key={vp.id || `void-${vIdx}`}
                                className="p-2.5 bg-rose-50/40 border border-rose-200/70 rounded-xl flex justify-between items-start gap-2 text-xs opacity-80"
                              >
                                <div className="space-y-0.5">
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span className="font-bold text-slate-600 line-through">{accountLabel}</span>
                                    <span className="px-1.5 py-0.5 text-[9px] font-extrabold uppercase rounded bg-rose-100 text-rose-800 border border-rose-200">
                                      Dibatalkan (Void)
                                    </span>
                                  </div>
                                  <div className="text-[10px] text-slate-500 font-mono">
                                    Tgl Bayar: {rawDate ? new Date(rawDate).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' }) : '-'}
                                  </div>
                                  {vp.void_entry?.notes && (
                                    <div className="text-[10px] text-rose-700 font-semibold italic">
                                      {vp.void_entry.notes}
                                    </div>
                                  )}
                                </div>
                                <div className="font-extrabold text-slate-400 line-through shrink-0">
                                  {formatIDR(Number(vp.amount || 0))}
                                </div>
                              </div>
                            )
                          })}
                      </div>
                    </div>
                  )
                })()}
              </div>
            )}

            {/* TAB CONTENT: DESIGN */}
            {activeTab === 'design' && (
              <div className="space-y-4 pt-2 text-xs">
                {!canEdit ? (
                  <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-[11px] text-amber-800 font-semibold leading-relaxed">
                    Hanya Pembuat Invoice atau Admin yang dapat mengubah kustomisasi tampilan invoice.
                  </div>
                ) : (
                  <>
                    {/* Custom Title */}
                    <div className="space-y-1">
                      <label className="font-bold text-[#70706E]">Judul Dokumen</label>
                      <input
                        type="text"
                        value={customTitle}
                        onChange={e => setCustomTitle(e.target.value)}
                        placeholder="INVOICE"
                        className="w-full p-2 text-xs rounded-xl border border-[#EBEBEA] focus:outline-none focus:ring-1 focus:ring-blue-400"
                      />
                    </div>

                    {/* Custom Subtitle */}
                    <div className="space-y-1">
                      <label className="font-bold text-[#70706E]">Subjudul Dokumen</label>
                      <input
                        type="text"
                        value={customSubtitle}
                        onChange={e => setCustomSubtitle(e.target.value)}
                        placeholder="Keterangan tambahan"
                        className="w-full p-2 text-xs rounded-xl border border-[#EBEBEA] focus:outline-none focus:ring-1 focus:ring-blue-400"
                      />
                    </div>

                    {/* Custom Footer Notes */}
                    <div className="space-y-1">
                      <label className="font-bold text-[#70706E]">Teks Catatan Kaki</label>
                      <textarea
                        rows={4}
                        value={customNotes}
                        onChange={e => setCustomNotes(e.target.value)}
                        placeholder="Detail bank transfer..."
                        className="w-full p-2 text-xs rounded-xl border border-[#EBEBEA] focus:outline-none focus:ring-1 focus:ring-blue-400"
                      />
                    </div>

                    {/* Accent Color picker */}
                    <div className="space-y-1.5">
                      <label className="font-bold text-[#70706E]">Warna Aksen</label>
                      <div className="flex gap-2">
                        {[
                          { id: 'slate', bg: 'bg-slate-500' },
                          { id: 'blue', bg: 'bg-blue-600' },
                          { id: 'emerald', bg: 'bg-emerald-600' },
                          { id: 'amber', bg: 'bg-amber-500' },
                          { id: 'indigo', bg: 'bg-indigo-600' },
                          { id: 'rose', bg: 'bg-rose-500' }
                        ].map(color => (
                          <button
                            key={color.id}
                            type="button"
                            onClick={() => setAccentColor(color.id)}
                            className={`w-6 h-6 rounded-full ${color.bg} border-2 transition-all ${
                              accentColor === color.id ? 'border-[#1C1C1A] scale-110' : 'border-transparent'
                            }`}
                          />
                        ))}
                      </div>
                    </div>

                    {/* Layout templates */}
                    <div className="space-y-1">
                      <label className="font-bold text-[#70706E]">Gaya Template Layout</label>
                      <select
                        value={layoutStyle}
                        onChange={e => setLayoutStyle(e.target.value)}
                        className="w-full p-2 text-xs rounded-xl border border-[#EBEBEA] bg-white focus:outline-none"
                      >
                        <option value="modern">Modern (Bold Accent)</option>
                        <option value="classic">Classic (Grid Bordered)</option>
                        <option value="minimal">Minimal (Clean Spacing)</option>
                      </select>
                    </div>


                    {/* Toggles */}
                    <div className="pt-2 space-y-2 border-t border-gray-100">
                      <label className="flex items-center gap-2 font-semibold text-[#1C1C1A]">
                        <input
                          type="checkbox"
                          checked={showSku}
                          onChange={e => setShowSku(e.target.checked)}
                          className="rounded border-[#EBEBEA] text-[#1E40AF]"
                        />
                        <span>Tampilkan SKU</span>
                      </label>

                      <label className="flex items-center gap-2 font-semibold text-[#1C1C1A]">
                        <input
                          type="checkbox"
                          checked={showDescription}
                          onChange={e => setShowDescription(e.target.checked)}
                          className="rounded border-[#EBEBEA] text-[#1E40AF]"
                        />
                        <span>Tampilkan Detail Item</span>
                      </label>

                      <label className="flex items-center gap-2 font-semibold text-[#1C1C1A]">
                        <input
                          type="checkbox"
                          checked={showNotes}
                          onChange={e => setShowNotes(e.target.checked)}
                          className="rounded border-[#EBEBEA] text-[#1E40AF]"
                        />
                        <span>Tampilkan Catatan Kaki</span>
                      </label>

                      <label className="flex items-center gap-2 font-semibold text-[#1C1C1A]">
                        <input
                          type="checkbox"
                          checked={showAddress}
                          onChange={e => setShowAddress(e.target.checked)}
                          className="rounded border-[#EBEBEA] text-[#1E40AF]"
                        />
                        <span>Tampilkan Alamat Customer</span>
                      </label>

                      <label className="flex items-center gap-2 font-semibold text-[#1C1C1A]">
                        <input
                          type="checkbox"
                          checked={showShipping}
                          onChange={e => setShowShipping(e.target.checked)}
                          className="rounded border-[#EBEBEA] text-[#1E40AF]"
                        />
                        <span>Tampilkan Kurir & Resi</span>
                      </label>
                    </div>

                    <button
                      type="button"
                      disabled={submitting}
                      onClick={handleSaveCustomization}
                      className="w-full py-2 text-xs font-black text-white bg-blue-600 hover:bg-blue-700 rounded-xl transition-all"
                    >
                      {submitting ? 'Menyimpan...' : '💾 Simpan Kustomisasi'}
                    </button>

                    {/* Pengaturan Label Pengiriman */}
                    <div className="pt-4 mt-2 border-t border-[#EBEBEA] space-y-3">
                      <span className="font-black text-[#1C1C1A] text-xs block">📦 PENGATURAN LABEL PENGIRIMAN (A6)</span>
                      
                      <div className="space-y-1">
                        <label className="font-bold text-[#70706E]">Nama Toko/Pengirim</label>
                        <input
                          type="text"
                          value={labelShopName}
                          onChange={e => handleLabelShopNameChange(e.target.value)}
                          placeholder="Contoh: Tan'eem"
                          className="w-full p-2 text-xs rounded-xl border border-[#EBEBEA] bg-white focus:outline-none focus:ring-1 focus:ring-blue-400"
                        />
                      </div>

                      <div className="grid grid-cols-2 gap-2">
                        <div className="space-y-1">
                          <label className="font-bold text-[#70706E]">Kota Asal</label>
                          <input
                            type="text"
                            value={labelSenderCity}
                            onChange={e => handleLabelSenderCityChange(e.target.value)}
                            placeholder="Contoh: Kudus"
                            className="w-full p-2 text-xs rounded-xl border border-[#EBEBEA] bg-white focus:outline-none"
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="font-bold text-[#70706E]">No. HP Pengirim</label>
                          <input
                            type="text"
                            value={labelSenderPhone}
                            onChange={e => handleLabelSenderPhoneChange(e.target.value)}
                            placeholder="Contoh: 0812-2500-1717"
                            className="w-full p-2 text-xs rounded-xl border border-[#EBEBEA] bg-white focus:outline-none"
                          />
                        </div>
                      </div>

                      <div className="space-y-1">
                        <label className="font-bold text-[#70706E]">Footer Label (Bisa Ganti Baris)</label>
                        <textarea
                          rows={4}
                          value={labelFooterBody}
                          onChange={e => handleLabelFooterBodyChange(e.target.value)}
                          placeholder="Detail IG / TikTok / WA..."
                          className="w-full p-2 text-xs font-mono rounded-xl border border-[#EBEBEA] focus:outline-none focus:ring-1 focus:ring-blue-400"
                        />
                        <p className="text-[10px] text-[#70706E] italic leading-tight">Catatan: Baris pertama (Kurir & Tanggal) diisi otomatis ketika mencetak.</p>
                      </div>
                    </div>
                  </>
                )}
              </div>
            )}

            {/* TAB CONTENT: LEDGER JOURNALS */}
            {activeTab === 'ledger' && (
              <div className="space-y-4 pt-2 text-xs">
                <h3 className="font-bold text-[#1C1C1A]">Catatan Jurnal Ledger</h3>
                {loadingLedger ? (
                  <p className="text-slate-500 font-medium italic animate-pulse">Memuat jurnal akuntansi...</p>
                ) : ledgerTransactions.length === 0 ? (
                  <p className="text-slate-400 font-semibold italic text-[11px]">Belum ada jurnal ledger untuk transaksi ini (Invoice Draft).</p>
                ) : (
                  <div className="space-y-4 max-h-[300px] overflow-y-auto pr-1">
                    {ledgerTransactions.map((tx) => (
                      <div key={tx.id} className="p-3 bg-gray-50 border border-gray-150 rounded-xl space-y-2">
                        <div className="flex justify-between items-start">
                          <span className="font-black text-[#1C1C1A] text-[11px]">{tx.description}</span>
                          <span className="text-[10px] text-gray-400 font-mono">
                            {formatDisplayDate(tx.date, 'short', businessTimezone)}
                          </span>
                        </div>

                        <table className="w-full text-left font-medium text-[10px]">
                          <thead>
                            <tr className="border-b border-gray-200 text-gray-400 uppercase">
                              <th className="pb-1 font-bold">Akun</th>
                              <th className="pb-1 text-right font-bold">Debit</th>
                              <th className="pb-1 text-right font-bold">Kredit</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-gray-100">
                            {tx.journal_lines?.map(jl => (
                              <tr key={jl.id} className="text-slate-700">
                                <td className="py-1">
                                  <div className="font-bold">{jl.accounts?.code}</div>
                                  <div className="text-[9px] text-gray-400 font-semibold">{jl.accounts?.name}</div>
                                  {(jl.accounts?.code === '501000' || jl.accounts?.code === '102000') && invoice?.items_json && Array.isArray(invoice.items_json) && (
                                    <div className="text-[9px] text-purple-700 font-mono mt-0.5 leading-tight">
                                      {invoice.items_json.map((it: any) => `${it.sku ? `[${it.sku}] ` : ''}${it.name || 'Produk'} - ${it.quantity || 1} Pcs`).join(', ')}
                                    </div>
                                  )}
                                </td>
                                <td className="py-1 text-right font-semibold text-emerald-700">
                                  {jl.debit > 0 ? formatIDR(jl.debit) : '-'}
                                </td>
                                <td className="py-1 text-right font-semibold text-rose-700">
                                  {jl.credit > 0 ? formatIDR(jl.credit) : '-'}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* TAB CONTENT: STOCK LEDGER */}
            {activeTab === 'stock_ledger' && (
              <div className="space-y-4 pt-2 text-xs">
                <div className="flex justify-between items-center">
                  <h3 className="font-bold text-[#1C1C1A]">History Perpindahan Stok</h3>
                  <button
                    type="button"
                    onClick={handleAuditStock}
                    disabled={submitting}
                    className="px-3 py-1.5 bg-blue-50 text-blue-700 font-bold border border-blue-200 rounded-lg hover:bg-blue-100 transition-all text-[10px]"
                  >
                    {submitting ? 'Memproses...' : '🔄 Audit Movement Stok'}
                  </button>
                </div>
                {loadingStockMoves ? (
                  <p className="text-slate-500 font-medium italic animate-pulse">Memuat riwayat stok...</p>
                ) : stockMoves.length === 0 ? (
                  <p className="text-slate-400 font-semibold italic text-[11px]">Belum ada perpindahan stok dari invoice ini (Belum dikirim/diproses).</p>
                ) : (
                  <div className="space-y-3 max-h-[400px] overflow-y-auto pr-1">
                    {stockMoves.map((m) => {
                      const isPositive = m.type === 'receipt' || m.type === 'refund' || (m.type === 'adjustment' && !m.origin_location_id)
                      const matchedVar = m.variant_id && Array.isArray(m.products?.product_variants)
                        ? m.products.product_variants.find((v: any) => v.id === m.variant_id)
                        : null
                      const displayMoveName = matchedVar
                        ? `${m.products?.name || 'Produk'} - ${matchedVar.name}`
                        : (m.products?.name || 'Produk Tidak Ditemukan')
                      const displayMoveSku = matchedVar?.sku || m.products?.sku || null
                      return (
                        <div key={m.id} className="p-3 bg-gray-50 border border-gray-150 rounded-xl space-y-1">
                          <div className="flex justify-between items-start">
                            <div>
                              <div className="font-black text-[#1C1C1A] text-[11px]">{displayMoveName}</div>
                              {displayMoveSku && <div className="text-[10px] text-gray-500 font-mono">SKU: {displayMoveSku}</div>}
                            </div>
                            <div className="text-right">
                              <div className={`font-black text-xs ${isPositive ? 'text-emerald-600' : 'text-rose-600'}`}>
                                {isPositive ? '+' : '-'}{m.qty}
                              </div>
                              <div className="text-[9px] font-bold text-gray-500 mt-0.5 uppercase">{m.type}</div>
                            </div>
                          </div>
                          
                          <div className="pt-2 mt-2 border-t border-gray-200 flex justify-between items-center">
                            <span className="text-[10px] text-gray-400 font-mono">
                              {formatDisplayDate(m.created_at, 'datetime', businessTimezone)}
                            </span>
                            <span className="text-[10px] font-bold text-slate-700">
                              Saldo Sistem: <span className="font-black">{m.system_stock}</span>
                            </span>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Record / Replace / Void Payment popup */}
      {showPaymentModal && (() => {
        const oldPayAmount = Number(targetPaymentForAction?.amount || invoice.amount_paid || 0)
        const currentRemaining = Math.max(0, Number(invoice.grand_total || 0) - Number(invoice.amount_paid || 0))
        const remainingBalance =
          paymentModalMode === 'replace'
            ? Math.min(Number(invoice.grand_total || 0), currentRemaining + oldPayAmount)
            : currentRemaining

        const isUsingStoreCreditModal =
          paymentMethod === 'Saldo Kredit Pelanggan' ||
          paymentAccountId === (invoice.store_credit_account_id || 'store_credit')
        const maxModalPayable = isUsingStoreCreditModal
          ? Math.min(remainingBalance, Math.max(0, Number(invoice.customer_store_credit_balance || 0)))
          : remainingBalance

        const effectiveAmount = isFullSettlement
          ? maxModalPayable
          : Math.min(maxModalPayable, Math.max(1, Number(paymentAmountInput || 0)))
        const nextRemaining = Math.max(0, remainingBalance - effectiveAmount)

        const oldAccountLabel = targetPaymentForAction?.payment_account
          ? `[${targetPaymentForAction.payment_account.code}] ${targetPaymentForAction.payment_account.name}`
          : (targetPaymentForAction?.payment_method || invoice.payment_method || 'Pembayaran')

        return (
          <div className="fixed inset-0 bg-[#1C1C1A]/40 backdrop-blur-sm z-50 flex items-center justify-center p-4">
            <div className="bg-white rounded-2xl border border-[#EBEBEA] shadow-xl p-6 max-w-md w-full space-y-4 animate-in fade-in zoom-in-95 duration-200">
              <div>
                <h3 className="text-sm font-black text-[#1C1C1A]">
                  {paymentModalMode === 'void'
                    ? '🚫 Batalkan (Void) Pembayaran Invoice'
                    : paymentModalMode === 'replace'
                    ? '🔄 Void & Ganti Pembayaran Invoice'
                    : '💰 Catat Pembayaran Invoice'}
                </h3>
                {paymentModalMode === 'void' ? (
                  <p className="text-xs text-[#70706E] mt-1 leading-relaxed">
                    Sesuai standar akuntansi (<span className="font-bold text-slate-700">PSAK 225 & PSAK 109</span>), pembatalan pembayaran akan memposting <span className="font-bold text-slate-800">Jurnal Pembalik (Debit Piutang Usaha, Kredit Kas/Bank)</span> pada tanggal pembayaran asal dan membuka kembali piutang tagihan tanpa menghapus jejak audit.
                  </p>
                ) : paymentModalMode === 'replace' ? (
                  <p className="text-xs text-[#70706E] mt-1 leading-relaxed">
                    Pembayaran lama (<span className="font-bold text-slate-800">{oldAccountLabel} • {formatIDR(oldPayAmount)}</span>) akan di-void secara otomatis dan langsung digantikan dengan pencatatan pembayaran baru di bawah ini.
                  </p>
                ) : (
                  <p className="text-xs text-[#70706E] mt-1">
                    Sisa tagihan saat ini: <span className="font-bold text-rose-700">{formatIDR(remainingBalance)}</span>
                  </p>
                )}
              </div>

              {paymentModalMode === 'void' ? (
                <div className="space-y-3">
                  <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs space-y-1">
                    <div className="flex justify-between">
                      <span className="text-rose-700 font-semibold">Akun / Metode Asal:</span>
                      <span className="font-bold text-slate-900">{oldAccountLabel}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-rose-700 font-semibold">Nominal Di-Void:</span>
                      <span className="font-black text-rose-700">{formatIDR(oldPayAmount)}</span>
                    </div>
                  </div>

                  <div className="space-y-1">
                    <label className="text-xs font-bold text-slate-800">
                      Alasan Pembatalan / Void <span className="text-rose-600">*</span>
                    </label>
                    <input
                      type="text"
                      value={voidReasonInput}
                      onChange={e => setVoidReasonInput(e.target.value)}
                      placeholder="Contoh: Salah pilih rekening bank / cek ditolak..."
                      className="w-full p-2.5 text-xs rounded-xl border border-slate-300 focus:outline-none focus:ring-2 focus:ring-rose-200"
                    />
                    <p className="text-[10px] text-slate-500">
                      Wajib diisi minimal 5 karakter untuk tercatat di Jurnal Buku Besar & Audit Trail.
                    </p>
                  </div>
                </div>
              ) : (
                <div className="space-y-3">
                  {paymentModalMode === 'replace' && (
                    <div className="space-y-1">
                      <label className="text-xs font-bold text-slate-800">
                        Alasan Penggantian Pembayaran <span className="text-rose-600">*</span>
                      </label>
                      <input
                        type="text"
                        value={voidReasonInput}
                        onChange={e => setVoidReasonInput(e.target.value)}
                        placeholder="Contoh: Salah pilih rekening BCA, seharusnya Mandiri..."
                        className="w-full p-2.5 text-xs rounded-xl border border-amber-300 bg-amber-50/30 focus:outline-none focus:ring-2 focus:ring-amber-200"
                      />
                    </div>
                  )}

                  {/* Settlement Type Toggle */}
                  <div className="space-y-1.5">
                    <label className="text-xs font-bold text-[#70706E]">Jenis Pembayaran</label>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setIsFullSettlement(true)
                          setPaymentAmountInput(remainingBalance)
                        }}
                        className={`py-2 px-3 text-xs font-bold rounded-xl border transition-all ${
                          isFullSettlement
                            ? 'bg-blue-50 text-[#1E40AF] border-blue-200 shadow-sm'
                            : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                        }`}
                      >
                        Pelunasan Penuh
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setIsFullSettlement(false)
                          if (paymentAmountInput >= remainingBalance) {
                            setPaymentAmountInput(Math.round(remainingBalance / 2))
                          }
                        }}
                        className={`py-2 px-3 text-xs font-bold rounded-xl border transition-all ${
                          !isFullSettlement
                            ? 'bg-blue-50 text-[#1E40AF] border-blue-200 shadow-sm'
                            : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                        }`}
                      >
                        Sebagian / DP
                      </button>
                    </div>
                  </div>

                  {/* Custom Amount if partial */}
                  {!isFullSettlement && (
                    <div className="space-y-1">
                      <label className="text-xs font-bold text-slate-700">Nominal Pembayaran (Rp)</label>
                      <input
                        type="number"
                        min={1}
                        max={remainingBalance}
                        value={paymentAmountInput || ''}
                        onChange={e => setPaymentAmountInput(Math.min(remainingBalance, Math.max(0, Number(e.target.value))))}
                        placeholder="Masukkan nominal..."
                        className="w-full p-2.5 text-xs font-bold rounded-xl border border-blue-300 bg-white focus:outline-none focus:ring-2 focus:ring-blue-200"
                      />
                      <p className="text-[10px] text-blue-700 font-bold">
                        Sisa tagihan setelah ini: {formatIDR(nextRemaining)}
                      </p>
                    </div>
                  )}

                  <div className="space-y-1">
                    <label className="text-xs font-bold text-[#70706E]">
                      {paymentModalMode === 'replace'
                        ? 'Akun Kas/Bank COA Pengganti (Baru)'
                        : 'Metode Pembayaran (Akun Kas/Bank / Saldo Kredit COA)'}
                    </label>
                    <select
                      value={paymentAccountId}
                      onChange={e => {
                        const accId = e.target.value
                        setPaymentAccountId(accId)
                        const scAccId = invoice.store_credit_account_id || 'store_credit'
                        if (accId === scAccId || accId === 'store_credit') {
                          setPaymentMethod('Saldo Kredit Pelanggan')
                          const scBal = Math.max(0, Number(invoice.customer_store_credit_balance || 0))
                          if (scBal > 0 && scBal < remainingBalance) {
                            setIsFullSettlement(false)
                            setPaymentAmountInput(scBal)
                          }
                        } else {
                          const matched = paymentAccounts.find(a => a.id === accId)
                          if (matched) setPaymentMethod(matched.name)
                        }
                      }}
                      className="w-full p-2.5 text-xs font-bold rounded-xl border border-[#EBEBEA] bg-white focus:outline-none"
                    >
                      {Number(invoice.customer_store_credit_balance || 0) > 0 && (
                        <option value={invoice.store_credit_account_id || 'store_credit'}>
                          🪙 [202000] Saldo Kredit Pelanggan (Tersedia: {formatIDR(Number(invoice.customer_store_credit_balance || 0))})
                        </option>
                      )}
                      {paymentAccounts.length > 0 ? (
                        paymentAccounts.map(acc => (
                          <option key={acc.id} value={acc.id}>
                            [{acc.code}] {acc.name}
                          </option>
                        ))
                      ) : (
                        <option value="">Bank Transfer (Default)</option>
                      )}
                    </select>
                  </div>

                  <div className="space-y-1">
                    <label className="text-xs font-bold text-[#70706E]">Tanggal Pembayaran</label>
                    <input
                      type="date"
                      value={paymentDate}
                      onChange={e => setPaymentDate(e.target.value)}
                      className="w-full p-2.5 text-xs rounded-xl border border-[#EBEBEA] focus:outline-none focus:ring-1 focus:ring-blue-400"
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="text-xs font-bold text-[#70706E]">Catatan / Keterangan (Opsional)</label>
                    <input
                      type="text"
                      placeholder="Misal: DP 50%, Transfer via Mandiri..."
                      value={paymentNotesInput}
                      onChange={e => setPaymentNotesInput(e.target.value)}
                      className="w-full p-2.5 text-xs rounded-xl border border-[#EBEBEA] focus:outline-none focus:ring-1 focus:ring-blue-400"
                    />
                  </div>

                  <div className="pt-2 flex justify-between text-xs font-bold border-t border-gray-150">
                    <span className="text-[#70706E]">Nominal Dicatat</span>
                    <span className="text-blue-700 font-extrabold">{formatIDR(effectiveAmount)}</span>
                  </div>
                </div>
              )}

              <div className="flex gap-2 pt-2 text-xs">
                <button
                  type="button"
                  onClick={() => setShowPaymentModal(false)}
                  className="flex-1 py-2 font-bold text-[#70706E] hover:text-[#1C1C1A] transition-colors cursor-pointer"
                >
                  Batal
                </button>
                <button
                  type="button"
                  onClick={handleRecordPayment}
                  disabled={
                    submitting ||
                    (paymentModalMode === 'void' && voidReasonInput.trim().length < 5) ||
                    (paymentModalMode === 'replace' && (voidReasonInput.trim().length < 5 || effectiveAmount <= 0)) ||
                    (paymentModalMode === 'record' && effectiveAmount <= 0)
                  }
                  className={`flex-1 py-2 font-bold text-white rounded-xl transition-colors disabled:opacity-50 cursor-pointer ${
                    paymentModalMode === 'void'
                      ? 'bg-rose-600 hover:bg-rose-700'
                      : 'bg-blue-600 hover:bg-blue-700'
                  }`}
                >
                  {submitting
                    ? 'Memproses...'
                    : paymentModalMode === 'void'
                    ? 'Konfirmasi Void'
                    : paymentModalMode === 'replace'
                    ? 'Void & Simpan Pengganti'
                    : isFullSettlement || effectiveAmount >= remainingBalance
                    ? 'Catat Pelunasan'
                    : 'Catat DP'}
                </button>
              </div>
            </div>
          </div>
        )
      })()}

      {/* Hidden iframe for shipping label printing context */}
      <iframe
        id="print-label-iframe"
        style={{ display: 'none', width: 0, height: 0, border: 'none' }}
      />

      {/* RMA & Credit Memo Modal */}
      <CreateRmaModal
        isOpen={showRmaModal}
        onClose={() => setShowRmaModal(false)}
        order={invoice}
        defaultExpressMode={true}
        onSuccess={async (res) => {
          if (typeof window !== 'undefined') {
            localStorage.removeItem('shapeup_invoices_cache')
          }
          setSuccessMessage(
            res?.message || 'Retur / Nota Kredit berhasil diproses dan saldo faktur telah diperbarui.'
          )
          await Promise.all([fetchInvoiceDetails(true), fetchLedger(), fetchStockMoves()])
        }}
      />
    </div>
  )
}
