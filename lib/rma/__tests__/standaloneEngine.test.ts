import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildStandaloneImpactPreview,
  buildStandaloneReturnJournals,
  calculateStandaloneReturnTotals,
  isGuestCustomerName,
  resolveEffectiveUnitCost,
  type StandaloneReturnItemInput
} from '../standaloneEngine'
import type { StandaloneDisposition, StandaloneSettlementInput } from '../types'

const MOCK_ACCOUNTS = {
  salesReturns: 'acc-401100',
  otherIncome: 'acc-403000',
  storeCredit: 'acc-202000',
  receivable: 'acc-103000',
  inventory: 'acc-102000',
  quarantineInventory: 'acc-102100',
  returnLoss: 'acc-502100',
  payable: 'acc-201000',
  cogs: 'acc-501000'
}

function sumLines(lines: Array<{ debit: number; credit: number }>) {
  return lines.reduce(
    (acc, l) => ({ debit: acc.debit + l.debit, credit: acc.credit + l.credit }),
    { debit: 0, credit: 0 }
  )
}

test('Invariant 1: SUM(debit) === SUM(credit) across all disposition x settlement x fee combinations', () => {
  const dispositions: StandaloneDisposition[] = ['restock', 'quarantine', 'writeoff', 'no_return']
  const settlements: StandaloneSettlementInput[] = [
    { method: 'store_credit', customerId: 'cust-1', isGuest: false },
    {
      method: 'apply_other_invoice',
      customerId: 'cust-1',
      isGuest: false,
      targetOrderId: 'ord-2',
      targetOrderNumber: 'INV-2027-001',
      targetOrderOutstanding: 120_000
    },
    {
      method: 'refund',
      refundAccountId: 'acc-101000',
      refundAccountName: 'Kas Toko',
      isGuest: false,
      customerId: 'cust-1'
    },
    {
      method: 'refund',
      refundAccountId: 'acc-101000',
      refundAccountName: 'Kas Toko',
      isGuest: true,
      customerId: null
    }
  ]

  for (const disp of dispositions) {
    for (const settlement of settlements) {
      for (const fee of [0, 15_000]) {
        const items: StandaloneReturnItemInput[] = [
          {
            productId: 'prod-1',
            variantId: 'var-1',
            name: 'Kaos Polos',
            variantName: 'Hitam - L',
            qty: 2,
            unitPrice: 100_000,
            catalogPrice: 100_000,
            unitCost: 60_000,
            trackStock: true,
            disposition: disp
          }
        ]
        const totals = calculateStandaloneReturnTotals({
          items,
          reasonCode: 'changed_mind',
          restockingFeeInput: fee
        })
        const bundle = buildStandaloneReturnJournals({
          rmaNumber: 'CN-20270102-0001',
          customerName: settlement.isGuest ? 'Pelanggan Umum' : 'Budi Santoso',
          totals,
          settlement,
          accounts: MOCK_ACCOUNTS
        })

        const recSum = sumLines(bundle.recognitionJournal.lines)
        assert.equal(recSum.debit, recSum.credit, `Recognition unbalanced for ${disp}/${settlement.method}/${fee}`)
        assert.ok(
          bundle.recognitionJournal.description.includes('Retur'),
          'Recognition journal MUST contain keyword "Retur" for Cash Basis'
        )

        if (bundle.settlementJournal) {
          const setSum = sumLines(bundle.settlementJournal.lines)
          assert.equal(setSum.debit, setSum.credit, `Settlement unbalanced for ${disp}/${settlement.method}/${fee}`)
        }

        if (bundle.inventoryJournal) {
          const invSum = sumLines(bundle.inventoryJournal.lines)
          assert.equal(invSum.debit, invSum.credit, `Inventory unbalanced for ${disp}/${settlement.method}/${fee}`)
        }
      }
    }
  }
})

test('Invariant 2: Cash Basis Keyword Guard on apply_other_invoice allocation journal', () => {
  const totals = calculateStandaloneReturnTotals({
    items: [
      {
        productId: 'prod-1',
        name: 'Sepatu',
        qty: 1,
        unitPrice: 250_000,
        unitCost: 150_000,
        trackStock: true,
        disposition: 'restock'
      }
    ],
    reasonCode: 'legacy_return'
  })

  const bundle = buildStandaloneReturnJournals({
    rmaNumber: 'CN-20270102-0002',
    customerName: 'Toko Maju',
    totals,
    settlement: {
      method: 'apply_other_invoice',
      customerId: 'cust-1',
      isGuest: false,
      targetOrderId: 'ord-99',
      targetOrderNumber: 'INV-0099',
      targetOrderOutstanding: 200_000
    },
    accounts: MOCK_ACCOUNTS
  })

  assert.ok(bundle.settlementJournal, 'apply_other_invoice must produce settlementJournal')
  assert.equal(bundle.allocatedAmount, 200_000, 'Allocation must cap at targetOrderOutstanding')
  assert.equal(bundle.storeCreditIssued, 250_000, 'Full net credit issued first; 50k remains as store credit')
  assert.doesNotMatch(
    bundle.settlementJournal.description,
    /retur|refund|pembayaran|pembatalan/i,
    'Allocation journal description MUST NOT contain forbidden Cash Basis keywords'
  )
})

test('Invariant 3: no_return produces ZERO inventory/COGS lines; writeoff never debits 102000', () => {
  const noReturnTotals = calculateStandaloneReturnTotals({
    items: [
      {
        productId: 'prod-1',
        name: 'Kopi Bubuk',
        qty: 3,
        unitPrice: 50_000,
        unitCost: 30_000,
        trackStock: true,
        disposition: 'no_return'
      }
    ],
    reasonCode: 'defective'
  })
  const noReturnBundle = buildStandaloneReturnJournals({
    rmaNumber: 'CN-20270102-0003',
    customerName: 'Ani',
    totals: noReturnTotals,
    settlement: { method: 'store_credit', customerId: 'cust-2', isGuest: false },
    accounts: MOCK_ACCOUNTS
  })
  assert.equal(noReturnBundle.inventoryJournal, null, 'no_return MUST NOT post inventory/COGS lines')

  const writeoffTotals = calculateStandaloneReturnTotals({
    items: [
      {
        productId: 'prod-1',
        name: 'Gelas Kaca',
        qty: 2,
        unitPrice: 40_000,
        unitCost: 20_000,
        trackStock: true,
        disposition: 'writeoff'
      }
    ],
    reasonCode: 'damaged_courier'
  })
  const writeoffBundle = buildStandaloneReturnJournals({
    rmaNumber: 'CN-20270102-0004',
    customerName: 'Ani',
    totals: writeoffTotals,
    settlement: { method: 'store_credit', customerId: 'cust-2', isGuest: false },
    accounts: MOCK_ACCOUNTS
  })
  assert.ok(writeoffBundle.inventoryJournal)
  assert.equal(
    writeoffBundle.inventoryJournal.lines.filter((l) => l.account_id === MOCK_ACCOUNTS.inventory).length,
    0,
    'writeoff MUST NEVER touch 102000 main inventory'
  )
})

test('Invariant 4: Guest direct refund NEVER touches 202000 Saldo Kredit Pelanggan', () => {
  const totals = calculateStandaloneReturnTotals({
    items: [
      {
        productId: 'prod-1',
        name: 'Topi',
        qty: 1,
        unitPrice: 75_000,
        unitCost: 40_000,
        trackStock: true,
        disposition: 'restock'
      }
    ],
    reasonCode: 'changed_mind'
  })
  const bundle = buildStandaloneReturnJournals({
    rmaNumber: 'CN-20270102-0005',
    customerName: 'Pelanggan Umum',
    totals,
    settlement: {
      method: 'refund',
      refundAccountId: 'acc-101000',
      isGuest: true,
      customerId: null
    },
    accounts: MOCK_ACCOUNTS
  })

  assert.equal(bundle.storeCreditIssued, 0)
  assert.equal(bundle.refundPaidAmount, 75_000)
  assert.equal(bundle.settlementJournal, null)
  assert.equal(
    bundle.recognitionJournal.lines.filter((l) => l.account_id === MOCK_ACCOUNTS.storeCredit).length,
    0,
    'Guest refund MUST NOT credit 202000'
  )
})

test('Invariant 5: Variant Cost Price Inheritance & Defective Restocking Fee Waiver', () => {
  assert.equal(resolveEffectiveUnitCost({ variantCost: 0, parentCost: 45_000 }), 45_000)
  assert.equal(resolveEffectiveUnitCost({ variantCost: 52_000, parentCost: 45_000 }), 52_000)
  assert.equal(
    resolveEffectiveUnitCost({ variantCost: 52_000, parentCost: 45_000, overrideCost: 48_000 }),
    48_000
  )

  const defectiveTotals = calculateStandaloneReturnTotals({
    items: [
      {
        productId: 'prod-1',
        name: 'Jaket',
        qty: 1,
        unitPrice: 200_000,
        catalogPrice: 180_000,
        unitCost: 100_000,
        trackStock: true,
        disposition: 'quarantine'
      }
    ],
    reasonCode: 'defective',
    restockingFeeInput: 25_000
  })
  assert.equal(defectiveTotals.restockingFee, 0, 'Defective reason must waive restocking fee')
  assert.equal(defectiveTotals.restockingFeeWaived, true)
  assert.equal(defectiveTotals.priceWarnings.length, 1, 'Price sanity warning must trigger when unitPrice > catalogPrice')
})

test('Invariant 6: Live Impact Preview guardrails block Guest Store Credit & short reason note', () => {
  assert.equal(isGuestCustomerName('Pelanggan Umum'), true)
  assert.equal(isGuestCustomerName('Budi Santoso'), false)

  const guestBlocked = buildStandaloneImpactPreview({
    items: [
      {
        productId: 'prod-1',
        name: 'Tas',
        qty: 1,
        unitPrice: 100_000,
        unitCost: 50_000,
        trackStock: true,
        disposition: 'restock'
      }
    ],
    reasonCode: 'legacy_return',
    reasonNote: 'Nota kertas bulan lalu',
    customerName: 'Umum',
    isGuest: true,
    settlementMethod: 'store_credit'
  })
  assert.equal(guestBlocked.canSubmit, false)
  assert.ok(guestBlocked.blockingReason?.includes('pelanggan terdaftar'))

  const shortNoteBlocked = buildStandaloneImpactPreview({
    items: [
      {
        productId: 'prod-1',
        name: 'Tas',
        qty: 1,
        unitPrice: 100_000,
        unitCost: 50_000,
        trackStock: true,
        disposition: 'restock'
      }
    ],
    reasonCode: 'legacy_return',
    reasonNote: 'ok',
    customerName: 'Budi',
    isGuest: false,
    settlementMethod: 'store_credit'
  })
  assert.equal(shortNoteBlocked.canSubmit, false)
})

test('Invariant 7 (Adversarial): Unbalanced journal throws & NaN/negative/over-fee inputs clamp safely', async () => {
  const { validateBalancedJournalLines } = await import('../standaloneEngine')

  assert.throws(
    () =>
      validateBalancedJournalLines(
        [
          { account_id: 'acc-401100', debit: 100_000, credit: 0 },
          { account_id: 'acc-202000', debit: 0, credit: 90_000 }
        ],
        'AdversarialTest'
      ),
    /JOURNAL_UNBALANCED/
  )

  const clamped = calculateStandaloneReturnTotals({
    items: [
      {
        productId: 'prod-1',
        name: 'Valid Item',
        qty: 1,
        unitPrice: 50_000,
        unitCost: 20_000,
        trackStock: true,
        disposition: 'restock'
      },
      {
        productId: 'prod-2',
        name: 'Negative Qty Item',
        qty: -5,
        unitPrice: Number.NaN,
        unitCost: -100,
        trackStock: true,
        disposition: 'restock'
      }
    ],
    reasonCode: 'changed_mind',
    restockingFeeInput: 999_999
  })

  assert.equal(clamped.items.length, 1, 'Negative qty item must be filtered out')
  assert.equal(clamped.restockingFee, 50_000, 'Restocking fee must cap at grossReturnAmount')
  assert.equal(clamped.netCreditAmount, 0, 'netCreditAmount must never go negative')
})

test('Invariant 8 (Mixed 4-Disposition Return): restock + quarantine + writeoff + no_return in 1 document', () => {
  const totals = calculateStandaloneReturnTotals({
    items: [
      { productId: 'p1', name: 'A', qty: 2, unitPrice: 100_000, unitCost: 60_000, trackStock: true, disposition: 'restock' },
      { productId: 'p2', name: 'B', qty: 1, unitPrice: 80_000, unitCost: 50_000, trackStock: true, disposition: 'quarantine' },
      { productId: 'p3', name: 'C', qty: 1, unitPrice: 60_000, unitCost: 30_000, trackStock: true, disposition: 'writeoff' },
      { productId: 'p4', name: 'D', qty: 3, unitPrice: 40_000, unitCost: 25_000, trackStock: true, disposition: 'no_return' }
    ],
    reasonCode: 'legacy_return'
  })

  const bundle = buildStandaloneReturnJournals({
    rmaNumber: 'CN-20270102-0008',
    customerName: 'CV Maju Jaya',
    totals,
    settlement: { method: 'store_credit', customerId: 'cust-10', isGuest: false },
    accounts: MOCK_ACCOUNTS
  })

  assert.ok(bundle.inventoryJournal)
  const lines = bundle.inventoryJournal.lines
  const drMain = lines.find((l) => l.account_id === MOCK_ACCOUNTS.inventory)?.debit || 0
  const drQuar = lines.find((l) => l.account_id === MOCK_ACCOUNTS.quarantineInventory)?.debit || 0
  const drLoss = lines.find((l) => l.account_id === MOCK_ACCOUNTS.returnLoss)?.debit || 0
  const crCogs = lines.find((l) => l.account_id === MOCK_ACCOUNTS.cogs)?.credit || 0

  assert.equal(drMain, 120_000, 'restock: 2 x 60k = 120k to 102000')
  assert.equal(drQuar, 50_000, 'quarantine: 1 x 50k = 50k to 102100')
  assert.equal(drLoss, 30_000, 'writeoff: 1 x 30k = 30k to 502100')
  assert.equal(crCogs, 200_000, 'no_return (3 x 25k = 75k) MUST NOT reverse COGS')
  assert.equal(drMain + drQuar + drLoss, crCogs, 'Total Dr must equal Cr 501000')
})

test('Invariant 9 (PKP PPN Exclusive 11% + Restocking Fee): Dr 401100 + Dr 201200 === Cr 403000 + Cr 202000', () => {
  const ppnTax = {
    id: 'tax-ppn-11',
    name: 'PPN 11%',
    short_code: 'PPN',
    rate: 11,
    tax_type: 'sales_tax' as const,
    account_id: 'acc-201200'
  }
  const totals = calculateStandaloneReturnTotals({
    items: [
      {
        productId: 'p1',
        name: 'Mesin Kopi',
        qty: 1,
        unitPrice: 100_000,
        unitCost: 60_000,
        trackStock: true,
        disposition: 'restock'
      }
    ],
    reasonCode: 'changed_mind',
    restockingFeeInput: 10_000,
    availableTaxes: [ppnTax],
    selectedTaxIds: ['tax-ppn-11'],
    taxMode: 'exclusive'
  })

  assert.equal(totals.dppAmount, 100_000)
  assert.equal(totals.taxTotal, 11_000)
  assert.equal(totals.grossReturnAmount, 111_000)
  assert.equal(totals.netCreditAmount, 101_000)

  const bundle = buildStandaloneReturnJournals({
    rmaNumber: 'CN-20270102-0009',
    customerName: 'PT Sejahtera',
    totals,
    settlement: { method: 'store_credit', customerId: 'cust-pkp', isGuest: false },
    accounts: { ...MOCK_ACCOUNTS, salesTaxPayable: 'acc-201200' }
  })

  const sum = sumLines(bundle.recognitionJournal.lines)
  assert.equal(sum.debit, 111_000)
  assert.equal(sum.credit, 111_000)
  assert.equal(
    bundle.recognitionJournal.lines.find((l) => l.account_id === 'acc-201200')?.debit,
    11_000
  )
})

test('Invariant 10 (PKP PPN Inclusive 12% DPP 11/12): DPP + PPN === Gross strictly balanced', () => {
  const ppnDppTax = {
    id: 'tax-ppn-12-dpp',
    name: 'PPN 12% (DPP 11/12)',
    short_code: 'PPN',
    rate: 12,
    dpp_ratio: 11 / 12,
    tax_type: 'sales_tax' as const,
    account_id: 'acc-201200'
  }
  const totals = calculateStandaloneReturnTotals({
    items: [
      {
        productId: 'p1',
        name: 'Produk PKP',
        qty: 1,
        unitPrice: 111_000,
        unitCost: 50_000,
        trackStock: true,
        disposition: 'restock'
      }
    ],
    reasonCode: 'legacy_return',
    availableTaxes: [ppnDppTax],
    selectedTaxIds: ['tax-ppn-12-dpp'],
    taxMode: 'inclusive'
  })

  assert.equal(totals.dppAmount, 100_000)
  assert.equal(totals.taxTotal, 11_000)
  assert.equal(totals.dppAmount + totals.taxTotal, 111_000)
  assert.equal(totals.netCreditAmount, 111_000)

  const bundle = buildStandaloneReturnJournals({
    rmaNumber: 'CN-20270102-0010',
    customerName: 'PT Sejahtera',
    totals,
    settlement: { method: 'store_credit', customerId: 'cust-pkp', isGuest: false },
    accounts: { ...MOCK_ACCOUNTS, salesTaxPayable: 'acc-201200' }
  })

  const sum = sumLines(bundle.recognitionJournal.lines)
  assert.equal(sum.debit, 111_000)
  assert.equal(sum.credit, 111_000)
})
