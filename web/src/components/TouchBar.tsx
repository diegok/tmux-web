/**
 * What a phone needs over the bottom of the terminal: a blocked agent's answers,
 * and, while the terminal has the keyboard, the keys that keyboard lacks.
 *
 * It lies over the terminal rather than beside it. Beside, its height would come
 * out of the terminal, and so out of the tmux window every other client shares.
 * `installKeyboardInset` slides the terminal up by as much as this covers.
 *
 * Only for a coarse pointer, which is a stylesheet's question and not this
 * file's: hidden, it measures nothing and moves nothing.
 */

import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, CornerDownLeft } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { MouseEvent, ReactNode, Ref } from 'react'

import { cn } from 'cn'
import { MOVE_KEYS, CTRL_LETTERS, TOUCH_KEYS, armCtrl, ctrlByte, useCtrlArmed } from '@/lib/touchKeys'
import type { Answer } from '@/lib/waiting'

const ICONS = { left: ArrowLeft, down: ArrowDown, up: ArrowUp, right: ArrowRight, enter: CornerDownLeft }

export interface TouchBarProps {
  ref?: Ref<HTMLDivElement>
  answers: readonly Answer[]
  /** An answer is on its way. */
  busy: boolean
  onAnswer: (answer: Answer) => void
  onKey: (bytes: string) => void
}

export function TouchBar({ ref, answers, busy, onAnswer, onKey }: TouchBarProps) {
  const typing = useTerminalFocus()
  return (
    <div
      ref={ref}
      className="bg-background absolute inset-x-0 bottom-0 z-10 hidden pointer-coarse:block"
      // Taking the focus would close the keyboard these keys belong to.
      onMouseDown={(event: MouseEvent) => event.preventDefault()}
    >
      {answers.length > 0 && (
        <div role="group" aria-label="Answer the agent" className="flex gap-1.5 border-t p-1.5">
          {answers.map((answer) => (
            <button
              key={answer.number}
              type="button"
              disabled={busy}
              onClick={() => onAnswer(answer)}
              aria-label={`${answer.number}. ${answer.text}`}
              className="bg-secondary text-secondary-foreground active:bg-accent flex h-11 min-w-11 flex-1 items-center justify-center gap-1.5 rounded-md px-2 text-sm font-medium disabled:opacity-50"
            >
              <span className="text-muted-foreground tabular-nums">{answer.number}</span>
              {/* Two lines: what is approved should not be cut at its first words. */}
              <span className="line-clamp-2 min-w-0 text-left text-xs leading-tight break-words">{answer.text}</span>
            </button>
          ))}
        </div>
      )}
      {typing && <Keys onKey={onKey} />}
    </div>
  )
}

function Keys({ onKey }: { onKey: (bytes: string) => void }) {
  const ctrl = useCtrlArmed()
  // A Ctrl left waiting would change the first key of whatever comes next.
  useEffect(() => () => armCtrl(false), [])
  return (
    <div role="toolbar" aria-label="Terminal keys" className="flex border-t">
      {!ctrl &&
        TOUCH_KEYS.map((key) => (
          <Key key={key.id} name={key.name} onPress={() => onKey(key.bytes)}>
            {key.label}
          </Key>
        ))}
      <Key name="Control" pressed={ctrl} onPress={() => armCtrl(!ctrl)}>
        Ctrl
      </Key>
      {ctrl
        ? CTRL_LETTERS.map((letter) => (
            <Key
              key={letter}
              name={`Control ${letter}`}
              onPress={() => {
                armCtrl(false)
                onKey(ctrlByte(letter)!)
              }}
            >
              {letter}
            </Key>
          ))
        : MOVE_KEYS.map((key) => {
            const Icon = ICONS[key.id]
            return (
              <Key key={key.id} name={key.name} onPress={() => onKey(key.bytes)}>
                <Icon className="size-4" aria-hidden />
              </Key>
            )
          })}
    </div>
  )
}

function Key({
  name,
  pressed,
  onPress,
  children,
}: {
  name: string
  pressed?: boolean
  onPress: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-label={name}
      aria-pressed={pressed}
      onClick={onPress}
      className={cn(
        'active:bg-accent flex h-11 min-w-0 flex-1 items-center justify-center text-sm font-medium',
        pressed && 'bg-primary text-primary-foreground',
      )}
    >
      {children}
    </button>
  )
}

/** Whether the terminal has the caret, which on a phone is the keyboard. */
function useTerminalFocus(): boolean {
  const [focused, setFocused] = useState(false)
  useEffect(() => {
    const update = (event: FocusEvent) => {
      const at = event.type === 'focusin' ? event.target : event.relatedTarget
      setFocused(at instanceof Element && at.closest('.wterm') !== null)
    }
    document.addEventListener('focusin', update)
    document.addEventListener('focusout', update)
    return () => {
      document.removeEventListener('focusin', update)
      document.removeEventListener('focusout', update)
    }
  }, [])
  return focused
}
