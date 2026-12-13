import { useState, useEffect, useRef, useCallback } from 'react'

export interface ComboboxDropdownStyle {
  top: number
  left: number
  width: number
}

interface UseComboboxNavigationOptions {
  itemCount: number
  searchQuery: string
  minWidth?: number
  disabled?: boolean
  onOutsideClose?: () => void
  onSelectIndex: (index: number) => void
  onEscape?: () => void
}

/**
 * Shared keyboard navigation (ArrowUp/ArrowDown/Enter/Escape),
 * outside-click dismissal, auto-scroll, and viewport-aware portal positioning
 * for reusable Zoho/Xero-style comboboxes.
 */
export function useComboboxNavigation({
  itemCount,
  searchQuery,
  minWidth = 0,
  disabled = false,
  onOutsideClose,
  onSelectIndex,
  onEscape
}: UseComboboxNavigationOptions) {
  const [isOpen, setIsOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const [dropdownStyle, setDropdownStyle] = useState<ComboboxDropdownStyle | null>(null)

  const containerRef = useRef<HTMLDivElement>(null)
  const dropdownRef = useRef<HTMLDivElement>(null)
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([])

  const updatePosition = useCallback(() => {
    if (!containerRef.current) return
    const rect = containerRef.current.getBoundingClientRect()
    const vw = window.innerWidth
    const desiredWidth = Math.min(Math.max(rect.width, minWidth), vw - 24)
    const left = Math.max(12, Math.min(rect.left, vw - desiredWidth - 12))
    const spaceBelow = window.innerHeight - rect.bottom
    const openUpward = spaceBelow < 252 && rect.top > 252
    setDropdownStyle({
      top: openUpward ? Math.max(8, rect.top - 252) : rect.bottom + 4,
      left,
      width: desiredWidth
    })
  }, [minWidth])

  useEffect(() => {
    if (!isOpen) return
    updatePosition()
    window.addEventListener('scroll', updatePosition, true)
    window.addEventListener('resize', updatePosition)
    return () => {
      window.removeEventListener('scroll', updatePosition, true)
      window.removeEventListener('resize', updatePosition)
    }
  }, [isOpen, updatePosition])

  const isOpenRef = useRef(isOpen)
  isOpenRef.current = isOpen

  useEffect(() => {
    const closeIfOutside = (target: EventTarget | null) => {
      if (!isOpenRef.current) return
      const node = target as Node | null
      if (
        node &&
        containerRef.current &&
        !containerRef.current.contains(node) &&
        (!dropdownRef.current || !dropdownRef.current.contains(node))
      ) {
        setIsOpen(false)
        onOutsideClose?.()
      }
    }

    const handlePointerDown = (e: Event) => closeIfOutside(e.target)
    const handleFocusIn = (e: FocusEvent) => closeIfOutside(e.target)

    // Capture phase ensures outside clicks close the dropdown even if another component stops propagation
    document.addEventListener('mousedown', handlePointerDown, true)
    document.addEventListener('touchstart', handlePointerDown, true)
    document.addEventListener('focusin', handleFocusIn, true)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown, true)
      document.removeEventListener('touchstart', handlePointerDown, true)
      document.removeEventListener('focusin', handleFocusIn, true)
    }
  }, [onOutsideClose])

  // Reset active highlight to top when search query changes or dropdown closes
  useEffect(() => {
    setActiveIndex(0)
  }, [searchQuery])

  useEffect(() => {
    if (!isOpen) {
      setActiveIndex(0)
    }
  }, [isOpen])

  // Trim stale refs if visible list shrinks
  useEffect(() => {
    itemRefs.current.length = itemCount
  }, [itemCount])

  // Scroll highlighted item into view
  useEffect(() => {
    if (!isOpen) return
    const el = itemRefs.current[activeIndex]
    if (el) el.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, isOpen])

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLElement>) => {
      if (disabled) return
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        if (!isOpen) {
          setIsOpen(true)
          setActiveIndex(0)
        } else if (itemCount > 0) {
          setActiveIndex(prev => (prev + 1) % itemCount)
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        if (!isOpen) {
          setIsOpen(true)
          setActiveIndex(Math.max(0, itemCount - 1))
        } else if (itemCount > 0) {
          setActiveIndex(prev => (prev - 1 + itemCount) % itemCount)
        }
      } else if (e.key === 'Enter') {
        if (isOpen && itemCount > 0) {
          e.preventDefault()
          e.stopPropagation()
          const targetIdx = activeIndex >= 0 && activeIndex < itemCount ? activeIndex : 0
          onSelectIndex(targetIdx)
        }
      } else if (e.key === 'Escape' && isOpen) {
        e.preventDefault()
        e.stopPropagation()
        setIsOpen(false)
        onEscape?.()
      }
    },
    [disabled, isOpen, itemCount, activeIndex, onSelectIndex, onEscape]
  )

  return {
    isOpen,
    setIsOpen,
    activeIndex,
    setActiveIndex,
    dropdownStyle,
    updatePosition,
    containerRef,
    dropdownRef,
    itemRefs,
    handleKeyDown
  }
}

