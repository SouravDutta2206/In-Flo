"use client"

import { useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react"
import { Extension, Node, type JSONContent } from "@tiptap/core"
import { Fragment, Slice } from "@tiptap/pm/model"
import { TextSelection } from "@tiptap/pm/state"
import { closeHistory, history, redo, undo } from "@tiptap/pm/history"
import { baseKeymap } from "@tiptap/pm/commands"
import { keymap } from "@tiptap/pm/keymap"
import {
  EditorContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  useEditor,
  type NodeViewProps,
} from "@tiptap/react"
import { ComposerCitationLink } from "@/features/chat/messages/citations/assistant-quote-navigation"
import {
  citationHref,
  findComposerCitations,
  parseCitationHref,
  serializeCitation,
  type ComposerCitation,
} from "@/shared/chat/composer-citation"
import { cn } from "@/lib/utils"

const QuoteNode = Node.create({
  name: "assistantQuote",
  inline: true,
  group: "inline",
  atom: true,
  addAttributes() {
    return {
      quote: { default: null, rendered: false },
    }
  },
  parseHTML() {
    return [
      {
        tag: "span[data-inflo-quote]",
        getAttrs: (el) => {
          const quote = parseCitationHref(el.getAttribute("data-inflo-quote") ?? undefined)
          return quote ? { quote } : false
        },
      },
    ]
  },
  renderHTML({ node }) {
    const quote = node.attrs.quote as ComposerCitation
    return ["span", { "data-inflo-quote": citationHref(quote) }, quote.text]
  },
  addNodeView() {
    return ReactNodeViewRenderer(ComposerQuote)
  },
})

const extensions = [
  Node.create({ name: "doc", topNode: true, content: "prompt" }),
  Node.create({
    name: "prompt",
    content: "inline*",
    whitespace: "pre",
    parseHTML: () => [{ tag: "p" }],
    renderHTML: () => ["p", 0],
  }),
  Node.create({ name: "text", group: "inline" }),
  QuoteNode,
  Extension.create({
    name: "promptHistory",
    addProseMirrorPlugins: () => [
      history(),
      keymap({ "Mod-z": undo, "Mod-Shift-z": redo, "Mod-y": redo }),
      keymap(baseKeymap),
    ],
  }),
]

function promptNodes(value: string): JSONContent[] {
  const nodes: JSONContent[] = []
  let cursor = 0
  for (const { quote, start, end } of findComposerCitations(value)) {
    if (start > cursor) nodes.push({ type: "text", text: value.slice(cursor, start) })
    nodes.push({ type: "assistantQuote", attrs: { quote } })
    cursor = end
  }
  if (cursor < value.length) nodes.push({ type: "text", text: value.slice(cursor) })
  return nodes
}

function promptDocument(value: string): JSONContent {
  return { type: "doc", content: [{ type: "prompt", content: promptNodes(value) }] }
}

function promptText(content: Fragment, end = content.size) {
  return content.textBetween(0, end, "", (node) => serializeCitation(node.attrs.quote))
}

function ComposerQuote({ node }: NodeViewProps) {
  return (
    <NodeViewWrapper
      as="span"
      contentEditable={false}
      className="inline max-w-full"
      data-assistant-citation-chip=""
    >
      <ComposerCitationLink citation={node.attrs.quote as ComposerCitation} />
    </NodeViewWrapper>
  )
}

export interface ComposerPromptEditorHandle {
  focus: () => void
  setCursor: (offset: number) => void
  insertCitation: (quote: ComposerCitation) => boolean
}

export function ComposerPromptEditor(props: {
  ref?: Ref<ComposerPromptEditorHandle>
  value: string
  onChange: (value: string, cursor: number) => void
  onCursorChange?: (cursor: number) => void
  onKeyDown?: (event: KeyboardEvent) => void
  onPaste?: (event: ClipboardEvent) => void
  ariaLabel: string
  autoFocus?: "all" | "end"
  placeholder?: string
  disabled?: boolean
  className?: string
}) {
  const latest = useRef(props)
  latest.current = props
  const lastEmittedValueRef = useRef<string | null>(null)
  const { ref, value, disabled, className, placeholder } = props
  const [initialContent] = useState(() => promptDocument(value))
  const editor = useEditor({
    extensions,
    content: initialContent,
    immediatelyRender: false,
    autofocus: props.autoFocus ?? false,
    editable: !disabled,
    editorProps: {
      attributes: { role: "textbox", "aria-label": props.ariaLabel, "aria-multiline": "true" },
      handleKeyDown(view, event) {
        if (event.isComposing || event.keyCode === 229) return false
        latest.current.onKeyDown?.(event)
        if (event.defaultPrevented) return true
        if (event.key !== "Enter") return false
        view.dispatch(view.state.tr.insertText("\n").scrollIntoView())
        return true
      },
      clipboardTextSerializer: (slice) => promptText(slice.content),
      handlePaste(view, event) {
        latest.current.onPaste?.(event)
        if (event.defaultPrevented) return true
        const text = event.clipboardData?.getData("text/plain")
        if (!text) return false
        const nodes = promptNodes(text.replace(/\r\n?/g, "\n")).map((node) =>
          view.state.schema.nodeFromJSON(node)
        )
        const slice = new Slice(Fragment.fromArray(nodes), 0, 0)
        view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView())
        return true
      },
    },
    onUpdate({ editor }) {
      const { doc, selection } = editor.state
      const nextText = promptText(doc.content)
      lastEmittedValueRef.current = nextText
      latest.current.onChange(nextText, promptText(doc.content, selection.from).length)
    },
    onSelectionUpdate({ editor }) {
      const { doc, selection } = editor.state
      latest.current.onCursorChange?.(promptText(doc.content, selection.from).length)
    },
  })

  useLayoutEffect(() => {
    editor?.setEditable(!disabled, false)
  }, [disabled, editor])

  useLayoutEffect(() => {
    if (!editor) return
    if (lastEmittedValueRef.current === value) {
      lastEmittedValueRef.current = null
      return
    }
    if (promptText(editor.state.doc.content) !== value) {
      editor
        .chain()
        .setMeta("addToHistory", false)
        .setContent(promptDocument(value), { emitUpdate: false })
        .run()
    }
  }, [editor, value])

  useImperativeHandle(
    ref,
    () => ({
      focus: () => editor?.view.focus(),
      setCursor(offset) {
        if (!editor) return
        // Each citation occupies one editor position, regardless of its serialized length.
        let position = 1
        for (const node of editor.state.doc.firstChild?.children ?? []) {
          const length = node.isText ? node.nodeSize : serializeCitation(node.attrs.quote).length
          if (offset < length) {
            position += Math.min(offset, node.nodeSize)
            break
          }
          offset -= length
          position += node.nodeSize
        }
        editor.commands.setTextSelection(position)
      },
      insertCitation(quote) {
        if (!editor?.isEditable) return false
        const { tr, schema, selection } = editor.state
        const { pos, nodeBefore, nodeAfter } = selection.$from
        const spaceBefore = nodeBefore && !/\s$/.test(nodeBefore.text ?? "")
        const spaceAfter = !/^\s/.test(nodeAfter?.text ?? "")
        const citation = schema.nodes.assistantQuote.create({ quote })
        const inserted = Fragment.fromArray([
          ...(spaceBefore ? [schema.text(" ")] : []),
          citation,
          ...(spaceAfter ? [schema.text(" ")] : []),
        ])
        tr.insert(pos, inserted)
        tr.setSelection(TextSelection.create(tr.doc, pos + inserted.size))
        editor.view.dispatch(closeHistory(tr).scrollIntoView())
        editor.view.focus()
        return true
      },
    }),
    [editor]
  )

  return (
    <EditorContent
      editor={editor}
      className={cn("composer-prompt-editor relative", disabled && "opacity-60", className)}
      data-placeholder={value === "" ? placeholder : undefined}
    />
  )
}
