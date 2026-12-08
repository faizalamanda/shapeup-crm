# Database-Driven Timezone Formatting

## Core Principle
All date and time displays must respect the business's configured timezone (`businesses.timezone`) from the database, rather than defaulting to the end-user's local browser timezone. This ensures cross-device and cross-location consistency for managers viewing data from different branches.

## Input (Writing Data)
When saving transactions or generating receipts (e.g. POS checkouts, invoice creation), the exact timestamp must be captured and stored strictly in **UTC (`toISOString()`)**. 

```typescript
// POS checkout, invoice creation, etc.
const timestamp = new Date().toISOString()
```
For inputs based on dates only (like `<input type="date">` generating `"YYYY-MM-DD"`), converting it via `new Date(dateString).toISOString()` will correctly yield Midnight UTC.

## Display (Reading Data)
When reading and displaying dates in any client component, **NEVER** use native browser formatters (`.toLocaleString()`, `.toLocaleDateString()`, etc.) without explicit timezone configuration. 

**Always use the `formatDisplayDate` function from `@/lib/timeUtils` and explicitly pass the business timezone.**

### Incorrect Anti-Pattern 🚨
```tsx
// This relies purely on the browser's system clock
<div>{new Date(order_date).toLocaleString('id-ID')}</div>
```

### Correct Implementation ✅
```tsx
import { formatDisplayDate } from '@/lib/timeUtils'
import { useUserContext } from '@/components/UserContext'

export default function TransactionView() {
  const { activeBusiness } = useUserContext()
  const businessTimezone = activeBusiness?.timezone || 'Asia/Jakarta'

  return (
    // ...
    <div>{formatDisplayDate(order_date, 'datetime', businessTimezone)}</div>
  )
}
```

### Server-Side or Non-Context Components
If `useUserContext` is not available, you MUST fetch the `timezone` from the active business explicitly via the database:
```typescript
const { data: profile } = await supabase
  .from('profiles')
  .select('id, active_business_id, businesses!active_business_id(name, timezone)')
  .eq('id', user.id)
  .single()

const businessTimezone = profile.businesses?.timezone || 'Asia/Jakarta'
```

### Export Files (Excel / CSV) & Null Timezone Guard
- **NEVER** pass raw `activeBusiness?.timezone` directly into `new Intl.DateTimeFormat(..., { timeZone })` relying only on ES6 default parameters (`timezone = DEFAULT_TIMEZONE`), because `null` or `""` from DB rows bypasses ES6 defaults, throws a `RangeError`, and silently falls back to UTC `toISOString()`. Always normalize first with `getBusinessTimezone(timezone)` from `@/lib/timeUtils`.
- Always resolve order timestamps with `resolveOrderTimestamp(o)` (`order_date_utc -> order_date -> date -> created_at`) and generate export filename date stamps (`Export_Orders_..._YYYY-MM-DD`) via `formatLocalDateString(new Date(), resolvedTimezone)`.

## Document Numbering Date Format & Multi-Country Reminder (`localzone`)

1. **Separation of Concerns (Timezone vs. Document Date Ordering):**
   - `businesses.timezone` resolves *which calendar day* is currently active at the business location via `formatLocalDateString(new Date(), businessTimezone)` from `@/lib/localzone.ts` (never use UTC `new Date().toISOString().split('T')[0]` for local business dates).
   - However, **date ordering inside document numbers** (`DDMMYYYY` vs `MMDDYYYY` vs `YYYYMMDD`) must **NOT** be flipped implicitly when `timezone` changes, because changing a numbering format mid-period breaks audit trails.
2. **Mandatory Reminder Protocol:**
   - Whenever modifying `lib/localzone.ts`, business timezone settings, or any date-based document number generator, **ALWAYS proactively remind the user** to evaluate/configure a centralized **Document Date Format / Locale preference** (`DDMMYYYY` for Indonesia/SEA/Europe, `MMDDYYYY` for US, `YYYYMMDD` for ISO/East Asia) in Business Settings (`businesses`) and `@/lib/localzone.ts`.
3. **Current Document Numbering Conventions:**
   - **Stock Opname (`/stock-opname`):** `OPN-DDMMYYYY-<INISIAL><DEVICE>-XXXX` (e.g., `OPN-08122026-FJ5Q-0001`).
   - **Invoice (`/orders/invoices`):** `INV-DDMMYYYY-XXX` (e.g., `INV-08122026-001`).
   - **POS Receipt (`/pos`):** `POS-YYMMDD-<INISIAL><DEVICE>-XXXX` (local-first) / `POS-YYYYMMDD-XXXX` (server RPC).
