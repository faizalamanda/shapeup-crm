export type TenderCategory = 'cash' | 'qris' | 'bank' | 'edc'

export interface KeypadTenderLine {
  id: string
  tenderId?: string
  accountId: string
  accountCode?: string
  accountName?: string
  tenderName: string
  category: TenderCategory
  amount: number
  cashReceived: number
  referenceNumber: string
}

export interface KeypadCalculationResult {
  totalAllocated: number
  totalCashReceived: number
  totalChange: number
  remainingBill: number
  isFullyCovered: boolean
  isOverpaid: boolean
  statusLabel: 'LUNAS' | 'BELUM LUNAS' | 'LEBIH'
}

/**
 * Calculates two-way balance (Sisa Tagihan vs Kembalian) for multi-tender lines.
 * Strictly respects non-cash ceiling: non-cash cannot produce change.
 */
export function calculatePaymentBalance(
  lines: KeypadTenderLine[],
  targetBill: number
): KeypadCalculationResult {
  let totalAllocated = 0
  let totalCashReceived = 0
  let totalChange = 0

  for (const line of lines) {
    const amt = Math.max(0, Number(line.amount) || 0)
    totalAllocated += amt

    if (line.category === 'cash') {
      const rec = Math.max(0, Number(line.cashReceived) || 0)
      totalCashReceived += rec
      if (rec > amt) {
        totalChange += (rec - amt)
      }
    } else {
      totalCashReceived += amt
    }
  }

  const remainingBill = Math.max(0, targetBill - totalAllocated)
  const isFullyCovered = totalAllocated >= targetBill
  const isOverpaid = totalAllocated > targetBill

  let statusLabel: 'LUNAS' | 'BELUM LUNAS' | 'LEBIH' = 'BELUM LUNAS'
  if (totalAllocated === targetBill) statusLabel = 'LUNAS'
  else if (totalAllocated > targetBill) statusLabel = 'LEBIH'

  return {
    totalAllocated,
    totalCashReceived,
    totalChange,
    remainingBill,
    isFullyCovered,
    isOverpaid,
    statusLabel
  }
}

/**
 * Processes numpad actions with Auto-Replace (First Touch) behavior.
 */
export function processNumpadAction(params: {
  currentValue: number
  action: string
  isFirstTouch: boolean
  maxLimit?: number
}): { nextValue: number; nextFirstTouch: boolean } {
  const { currentValue, action, isFirstTouch, maxLimit = 2_000_000_000 } = params

  if (action === 'CLEAR') {
    return { nextValue: 0, nextFirstTouch: false }
  }

  if (action === 'BACKSPACE') {
    if (isFirstTouch) {
      return { nextValue: 0, nextFirstTouch: false }
    }
    const s = String(currentValue)
    const nextVal = s.length > 1 ? Number(s.slice(0, -1)) : 0
    return { nextValue: nextVal, nextFirstTouch: false }
  }

  if (action === '+10000') {
    const nextVal = Math.min(maxLimit, currentValue + 10000)
    return { nextValue: nextVal, nextFirstTouch: false }
  }

  if (action === '+20000') {
    const nextVal = Math.min(maxLimit, currentValue + 20000)
    return { nextValue: nextVal, nextFirstTouch: false }
  }

  if (action === '+50000') {
    const nextVal = Math.min(maxLimit, currentValue + 50000)
    return { nextValue: nextVal, nextFirstTouch: false }
  }

  // Handle digit inputs: '0'..'9', '000', '00'
  let nextVal = currentValue

  if (isFirstTouch) {
    // First touch replaces the prefilled value
    if (action === '000' || action === '00' || action === '0') {
      nextVal = 0
    } else {
      nextVal = Number(action) || 0
    }
  } else {
    // Subsequent touches append to existing value
    if (action === '000') {
      if (currentValue > 0) nextVal = Number(String(currentValue) + '000')
    } else if (action === '00') {
      if (currentValue > 0) nextVal = Number(String(currentValue) + '00')
    } else {
      const s = currentValue === 0 ? action : String(currentValue) + action
      nextVal = Number(s) || 0
    }
  }

  if (nextVal > maxLimit) {
    nextVal = maxLimit
  }

  return { nextValue: nextVal, nextFirstTouch: false }
}

/**
 * Generates dynamic quick cash chips based on remaining or target bill.
 */
export function generateQuickCashChips(target: number): number[] {
  if (target <= 0) return [0]

  const chips: number[] = [target]
  const round10 = Math.ceil(target / 10000) * 10000
  const round20 = Math.ceil(target / 20000) * 20000
  const round50 = Math.ceil(target / 50000) * 50000
  const round100 = Math.ceil(target / 100000) * 100000

  if (round10 > target && !chips.includes(round10)) chips.push(round10)
  if (round20 > target && !chips.includes(round20)) chips.push(round20)
  if (round50 > target && !chips.includes(round50)) chips.push(round50)
  if (round100 > target && !chips.includes(round100)) chips.push(round100)

  const commonBills = [50000, 100000, 200000, 500000]
  for (const bill of commonBills) {
    if (bill > target && !chips.includes(bill)) {
      chips.push(bill)
    }
  }

  return chips.slice(0, 4)
}

export interface PriorDebtInput {
  id: string
  order_number: string
  order_date?: string
  remaining_balance: number
}

export interface TenderSliceInput {
  account_id?: string
  payment_method_account_id?: string
  account_code?: string
  account_name?: string
  method: 'cash' | 'bank' | 'qris'
  is_cash?: boolean
  amount: number
  cash_received?: number
  change_amount?: number
  reference_number?: string
  notes?: string
}

export interface AllocatedPriorOrderResult<T extends TenderSliceInput = TenderSliceInput> {
  order_id: string
  order_number: string
  order_date?: string
  previous_balance: number
  allocated_amount: number
  remaining_after: number
  payments: T[]
}

/**
 * Allocates multi-tender payment lines across prior unpaid orders (FIFO: oldest first)
 * and assigns any leftover funds to the current new POS order.
 */
export function allocatePaymentFifoWaterfall<T extends TenderSliceInput>(params: {
  priorOrders: PriorDebtInput[]
  newOrderTotal: number
  tenderPayments: T[]
}): {
  priorAllocations: AllocatedPriorOrderResult<T>[]
  totalPriorAllocated: number
  newOrderAmountPaid: number
  newOrderPayments: T[]
} {
  const { priorOrders, newOrderTotal, tenderPayments } = params

  // Mutable remaining pool per tender line
  const pools = tenderPayments
    .map((p) => ({
      template: p,
      remaining: Math.max(0, Math.round(Number(p.amount) || 0))
    }))
    .filter((p) => p.remaining > 0)

  const consumeFromPools = (needed: number): { taken: number; slices: T[] } => {
    let left = Math.max(0, Math.round(needed))
    let taken = 0
    const slices: T[] = []

    for (const pool of pools) {
      if (left <= 0) break
      if (pool.remaining <= 0) continue

      const take = Math.min(left, pool.remaining)
      pool.remaining -= take
      left -= take
      taken += take

      slices.push({
        ...pool.template,
        amount: take,
        cash_received: take,
        change_amount: 0
      })
    }

    return { taken, slices }
  }

  const priorAllocations: AllocatedPriorOrderResult<T>[] = []
  let totalPriorAllocated = 0

  for (const po of priorOrders) {
    const prevBal = Math.max(0, Math.round(Number(po.remaining_balance) || 0))
    if (prevBal <= 0) continue

    const { taken, slices } = consumeFromPools(prevBal)
    totalPriorAllocated += taken

    priorAllocations.push({
      order_id: po.id,
      order_number: po.order_number,
      order_date: po.order_date,
      previous_balance: prevBal,
      allocated_amount: taken,
      remaining_after: Math.max(0, prevBal - taken),
      payments: slices
    })
  }

  // Remaining tender pools go toward the new order (up to newOrderTotal)
  const { taken: newOrderAmountPaid, slices: newOrderPayments } = consumeFromPools(
    Math.max(0, Math.round(newOrderTotal))
  )

  return {
    priorAllocations,
    totalPriorAllocated,
    newOrderAmountPaid,
    newOrderPayments
  }
}
