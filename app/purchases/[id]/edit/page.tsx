"use client"
import { useParams } from 'next/navigation'
import { PurchaseForm } from '../../components/PurchaseForm'

export default function EditPurchasePage() {
  const params = useParams<{ id: string }>()
  return <PurchaseForm purchaseId={params.id} />
}

