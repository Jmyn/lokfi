import { type ReactNode, useEffect, useRef } from 'react'

interface Props {
  title: ReactNode
  children: ReactNode
  saving: boolean
  error: string
  disabled?: boolean
  onCancel: () => void
  onConfirm: () => void
}

export function DeleteDialog({ title, children, saving, error, disabled, onCancel, onConfirm }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => node.close()
  }, [])

  return (
    <dialog
      ref={dialog}
      aria-labelledby="delete-title"
      onCancel={(event) => {
        event.preventDefault()
        if (!saving) onCancel()
      }}
      className="m-auto w-full max-w-xl rounded-xl p-5 shadow-xl backdrop:bg-black/50 text-gray-900 dark:text-white"
      style={{ backgroundColor: 'var(--bg)' }}
    >
      <h2 id="delete-title" className="break-words font-serif text-xl">
        {title}
      </h2>
      {children}
      {error && (
        <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-3 text-sm">
        <button disabled={saving} onClick={onCancel} className="rounded-full px-4 py-2">
          Cancel
        </button>
        <button
          disabled={disabled || saving || !!error}
          onClick={onConfirm}
          className="rounded-full bg-red-600 px-4 py-2 font-medium text-white hover:bg-red-700 disabled:opacity-50"
        >
          {saving ? 'Deleting…' : 'Delete permanently'}
        </button>
      </div>
    </dialog>
  )
}
