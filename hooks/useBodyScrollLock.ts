"use client"

import { useEffect } from 'react'

// Reference counter so nested modals never prematurely unlock body scrolling
let activeScrollLocks = 0
let previousBodyOverflow = ''

export function useBodyScrollLock(locked: boolean) {
  useEffect(() => {
    if (!locked || typeof document === 'undefined') return

    if (activeScrollLocks === 0) {
      previousBodyOverflow = document.body.style.overflow
      document.body.style.overflow = 'hidden'
    }
    activeScrollLocks += 1

    return () => {
      activeScrollLocks = Math.max(0, activeScrollLocks - 1)
      if (activeScrollLocks === 0) {
        document.body.style.overflow = previousBodyOverflow
      }
    }
  }, [locked])
}

