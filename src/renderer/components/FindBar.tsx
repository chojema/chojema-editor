import { useCallback, useEffect, useRef, useState } from 'react'
import type { Editor } from '@tiptap/core'
import type { Node as PmNode } from '@tiptap/pm/model'
import { TextSelection } from '@tiptap/pm/state'
import { searchPluginKey, type SearchRange } from '../editor/searchHighlight'
import { t } from '../i18n/locale'

/** a leaf inline node (image, hard break, atom) occupies one position; this keeps text offsets aligned */
const LEAF = '￼'

/** a hit; regex hits keep their match so the replacement can use $1, $<name> and $& */
export type FindHit = SearchRange & { match?: RegExpExecArray }

/** the pattern as a RegExp, or null when it does not compile */
export function compilePattern(query: string, matchCase: boolean): RegExp | null {
  try {
    return new RegExp(query, matchCase ? 'gu' : 'giu')
  } catch {
    return null
  }
}

/** expand $$, $&, $1..$99 and $<name> in a regex replacement, as String.replace does */
export function expandReplacement(template: string, match: RegExpExecArray): string {
  return template.replace(/\$(\$|&|\d{1,2}|<([^>]*)>)/g, (all, token: string, name?: string) => {
    if (token === '$') return '$'
    if (token === '&') return match[0]
    if (name !== undefined) return match.groups?.[name] ?? ''
    return Number(token) < match.length ? (match[Number(token)] ?? '') : all
  })
}

/** letters (any script), digits and underscore; a whole-word hit has none of them on either side */
const WORD_CHAR = /[\p{L}\p{N}_]/u

function isWholeWord(text: string, from: number, to: number): boolean {
  return !WORD_CHAR.test(text.charAt(from - 1)) && !WORD_CHAR.test(text.charAt(to))
}

export function findRanges(doc: PmNode, query: string, matchCase: boolean, regex = false, wholeWord = false): FindHit[] {
  if (!query) return []
  const pattern = regex ? compilePattern(query, matchCase) : null
  if (regex && !pattern) return []
  const needle = matchCase ? query : query.toLowerCase()
  const ranges: FindHit[] = []
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true
    let text = ''
    node.forEach((child) => {
      text += child.isText ? (child.text ?? '') : LEAF.repeat(child.nodeSize)
    })
    if (pattern) {
      pattern.lastIndex = 0
      for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
        // empty matches (^, a*) would never advance; hits over an image or break would delete it
        if (match[0] === '') pattern.lastIndex++
        else if (match[0].includes(LEAF)) continue
        else if (!wholeWord || isWholeWord(text, match.index, match.index + match[0].length)) ranges.push({ from: pos + 1 + match.index, to: pos + 1 + match.index + match[0].length, match })
      }
      return false
    }
    const hay = matchCase ? text : text.toLowerCase()
    for (let at = hay.indexOf(needle); at >= 0; ) {
      const whole = !wholeWord || isWholeWord(text, at, at + needle.length)
      if (whole) ranges.push({ from: pos + 1 + at, to: pos + 1 + at + needle.length })
      // a rejected hit may overlap a whole word that starts one character later
      at = hay.indexOf(needle, at + (whole ? needle.length : 1))
    }
    return false
  })
  return ranges
}

/** replace every range in one undoable step; later ranges first so earlier positions stay valid */
export function replaceRanges(editor: Editor, ranges: FindHit[], replacement: string): void {
  if (ranges.length === 0) return
  const tr = editor.state.tr
  for (const range of [...ranges].reverse()) {
    const text = range.match ? expandReplacement(replacement, range.match) : replacement
    if (text) tr.insertText(text, range.from, range.to)
    else tr.delete(range.from, range.to)
  }
  editor.view.dispatch(tr)
}

interface Props {
  editor: Editor
  /** open with the replace row showing */
  withReplace: boolean
  onClose: () => void
}

/** find & replace for the TipTap surfaces; CodeMirror panes use their own search panel */
export function FindBar({ editor, withReplace, onClose }: Props) {
  const [query, setQuery] = useState('')
  const [replacement, setReplacement] = useState('')
  const [showReplace, setShowReplace] = useState(withReplace)
  const [matchCase, setMatchCase] = useState(false)
  const [regex, setRegex] = useState(false)
  const [wholeWord, setWholeWord] = useState(false)
  const [ranges, setRanges] = useState<FindHit[]>([])
  const invalid = regex && query !== '' && !compilePattern(query, matchCase)
  const [active, setActive] = useState(0)
  const activeRef = useRef(0)
  activeRef.current = active
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (withReplace) setShowReplace(true)
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [withReplace])

  const paint = useCallback(
    (next: SearchRange[], index: number, scroll: boolean) => {
      const tr = editor.state.tr.setMeta(searchPluginKey, { ranges: next, activeIndex: index })
      tr.setMeta('addToHistory', false)
      const hit = next[index]
      if (scroll && hit) tr.setSelection(TextSelection.create(tr.doc, hit.from, hit.to))
      editor.view.dispatch(tr)
      // ProseMirror skips selection scrolling while the find controls have focus.
      // Reveal the painted hit directly so typing and navigation keep their focus.
      if (scroll && hit) {
        editor.view.dom.querySelector('.search-hit-active')?.scrollIntoView({ block: 'center', inline: 'nearest' })
      }
    },
    [editor],
  )

  // recompute on query change and whenever the document changes underneath
  useEffect(() => {
    const run = (keep: number) => {
      const next = findRanges(editor.state.doc, query, matchCase, regex, wholeWord)
      const index = next.length === 0 ? 0 : Math.min(keep, next.length - 1)
      setRanges(next)
      setActive(index)
      return { next, index }
    }
    const first = run(0)
    paint(first.next, first.index, first.next.length > 0)
    const onUpdate = ({ transaction }: { transaction: { docChanged: boolean } }) => {
      if (!transaction.docChanged) return
      // after a replace the next hit slides into the same index
      const updated = run(activeRef.current)
      paint(updated.next, updated.index, false)
    }
    editor.on('update', onUpdate)
    return () => {
      editor.off('update', onUpdate)
    }
  }, [editor, query, matchCase, regex, wholeWord, paint])

  // clear the highlights when the bar closes
  useEffect(() => () => paint([], 0, false), [paint])

  const step = (delta: number) => {
    if (ranges.length === 0) return
    const index = (active + delta + ranges.length) % ranges.length
    setActive(index)
    paint(ranges, index, true)
  }

  const replaceOne = () => {
    const hit = ranges[active]
    if (hit) replaceRanges(editor, [hit], replacement)
  }

  const close = () => {
    onClose()
    editor.commands.focus()
  }

  return (
    <div className="find-bar" role="search">
      <div className="find-row">
        <button
          type="button"
          className="find-btn find-toggle"
          title={t('replace')}
          aria-expanded={showReplace}
          onClick={() => setShowReplace((v) => !v)}
        >
          {showReplace ? '▾' : '▸'}
        </button>
        <input
          ref={inputRef}
          className="find-input"
          aria-invalid={invalid}
          value={query}
          placeholder={t('findPlaceholder')}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              step(event.shiftKey ? -1 : 1)
            } else if (event.key === 'Escape') {
              event.preventDefault()
              close()
            }
          }}
        />
        <span className="find-count">
          {invalid ? t('findInvalid') : query ? (ranges.length ? t('findCount', { i: active + 1, n: ranges.length }) : t('findNone')) : ''}
        </span>
        <label className="find-case" title={t('matchCase')}>
          <input type="checkbox" checked={matchCase} onChange={(e) => setMatchCase(e.target.checked)} />
          Aa
        </label>
        <label className="find-case" title={t('useRegex')}>
          <input type="checkbox" checked={regex} onChange={(e) => setRegex(e.target.checked)} />
          .*
        </label>
        <label className="find-case" title={t('wholeWord')}>
          <input type="checkbox" checked={wholeWord} onChange={(e) => setWholeWord(e.target.checked)} />
          ab
        </label>
        <button type="button" className="find-btn" title={t('findPrev')} onClick={() => step(-1)}>
          ↑
        </button>
        <button type="button" className="find-btn" title={t('findNext')} onClick={() => step(1)}>
          ↓
        </button>
        <button type="button" className="find-btn" title={t('findClose')} onClick={close}>
          ✕
        </button>
      </div>
      {showReplace && (
        <div className="find-row">
          <span className="find-toggle-space" />
          <input
            className="find-input"
            value={replacement}
            placeholder={t('replacePlaceholder')}
            onChange={(event) => setReplacement(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                replaceOne()
              } else if (event.key === 'Escape') {
                event.preventDefault()
                close()
              }
            }}
          />
          <button type="button" className="find-text-btn" disabled={!ranges.length} onClick={replaceOne}>
            {t('replaceOne')}
          </button>
          <button
            type="button"
            className="find-text-btn"
            disabled={!ranges.length}
            onClick={() => replaceRanges(editor, ranges, replacement)}
          >
            {t('replaceAll')}
          </button>
        </div>
      )}
    </div>
  )
}
