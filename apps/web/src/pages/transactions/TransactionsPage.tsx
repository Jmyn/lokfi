import { Link } from '@tanstack/react-router'
import { useLiveQuery } from 'dexie-react-hooks'
import { useEffect, useRef, useState } from 'react'
import { useUnifiedTransactions } from '../../lib/brokerage/unifiedTransactions'
import { db } from '../../lib/db/db'
import type { DbTransaction } from '../../lib/db/db'
import { applyRulesToImport } from '../../lib/rules/applyRulesToImport'
import { type RuleSuggestion, suggestRules } from '../../lib/rules/suggestRules'
import { useAskLokfiWorkspace } from '../ask/AskLokfiContext'
import { RuleEditorModal } from '../rules/RuleEditorModal'
import { AiSuggestions } from './AiSuggestions'
import { CategoryCombobox } from './CategoryCombobox'
import { DeleteTransactionsDialog } from './DeleteTransactionsDialog'
import { RuleSuggestionBar } from './RuleSuggestionBar'
import { SourceTypeTabs } from './SourceTypeTabs'
import { TransactionFilters } from './TransactionFilters'
import { TransactionTable } from './TransactionTable'
import { assignManualCategory } from './assignManualCategory'

type SuggestionState = {
  txnId: string
  suggestions: RuleSuggestion[]
  categoryId: string
  categoryName: string
}

const PAGE_SIZE = 100

export function TransactionsPage() {
  const { transactionFilters: filters, setTransactionFilters: setFilters, backupRevision } = useAskLokfiWorkspace()
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [bulkCategoryId, setBulkCategoryId] = useState('')
  const [pendingDelete, setPendingDelete] = useState<{
    transactions: DbTransaction[]
    backupRevision: string | null
  } | null>(null)
  const [suggestionState, setSuggestionState] = useState<SuggestionState | null>(null)
  const [customizeRule, setCustomizeRule] = useState<(SuggestionState & { suggestion: RuleSuggestion }) | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const dismissedTxIds = useRef<Set<string>>(new Set())

  // Pagination state
  const [pageOffset, setPageOffset] = useState(0)

  // Unified data
  const { rows, total, hasMore, visibleOffset, requestedOffset, isLoading } = useUnifiedTransactions(
    filters,
    pageOffset,
    PAGE_SIZE
  )

  useEffect(() => {
    if (visibleOffset !== requestedOffset) {
      setPageOffset((offset) => (offset === requestedOffset ? visibleOffset : offset))
    }
  }, [visibleOffset, requestedOffset])

  // Cache all transactions for suggestRules (only reload when categories/rules change)
  const allTxnsRef = useRef<DbTransaction[]>([])

  // Query categories first so the useEffect below can reference it
  const categories = useLiveQuery(() => db.categories.toArray(), [])

  // Reset page offset when filters change
  useEffect(() => {
    setPageOffset(0)
    setSelectedIds(new Set())
  }, [filters])

  // Reload all transactions for suggestRules only when categories change
  useEffect(() => {
    db.transactions.toArray().then((txns) => {
      allTxnsRef.current = txns
    })
  }, [categories]) // eslint-disable-line react-hooks/exhaustive-deps

  // Re-evaluate rules on mount (handles cleared manual overrides, new rules, etc.)
  useEffect(() => {
    db.transactions.toArray().then((txns) => {
      if (txns.length > 0) {
        applyRulesToImport(txns.map((t) => t.id))
      }
    })
  }, [])

  const uncategorisedCount = useLiveQuery(async () => {
    if (filters.sourceType === 'brokerage') return 0
    return db.transactions.filter((t) => !t.manualCategory && !t.category).count()
  }, [filters.sourceType])

  const hasAnyData = useLiveQuery(async () => {
    if (filters.sourceType === 'brokerage') {
      const [tc, fdc] = await Promise.all([db.brokerageTransactions.count(), db.brokerageFundDetails.count()])
      return tc + fdc > 0
    }
    if (filters.sourceType === 'bank') return (await db.transactions.count()) > 0
    const [bc, tc, fdc] = await Promise.all([
      db.transactions.count(),
      db.brokerageTransactions.count(),
      db.brokerageFundDetails.count(),
    ])
    return bc + tc + fdc > 0
  }, [filters.sourceType])

  const hasFilters =
    filters.dateFrom !== '' ||
    filters.dateTo !== '' ||
    filters.sources.length > 0 ||
    filters.accounts.length > 0 ||
    !!filters.noAccounts ||
    filters.categoryId !== '' ||
    filters.type !== '' ||
    !!filters.description ||
    filters.categoryIds !== undefined ||
    !!filters.excludedCategoryIds?.length ||
    !!filters.excludeTransfers ||
    !!filters.excludeInvestments ||
    !!filters.resultRowIds

  function handleToggleSelect(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function handleToggleAll(ids: string[]) {
    setSelectedIds((prev) => {
      const allSelected = ids.every((id) => prev.has(id))
      if (allSelected) return new Set()
      return new Set(ids)
    })
  }

  async function handleBulkApply() {
    if (!bulkCategoryId || !selectedTransactions.length) return
    const saved = await assignManualCategory(
      selectedTransactions.map(({ id }) => id),
      bulkCategoryId
    )
    setBulkCategoryId('')
    if (saved) setSelectedIds(new Set())
    else showToast('This category was deleted. Choose another category.')
  }

  async function handleCategoryChanged(txn: DbTransaction, categoryId: string | undefined) {
    if (!categoryId) return
    if (txn.category) return
    dismissedTxIds.current.delete(txn.id)
    const suggestions = suggestRules(txn, categoryId, allTxnsRef.current)
    if (suggestions.length === 0) return
    const category = categories?.find((c) => c.id === categoryId)
    const categoryName = category?.name ?? categoryId
    setSuggestionState({ txnId: txn.id, suggestions, categoryId, categoryName })
  }

  function handleDismiss() {
    if (suggestionState) dismissedTxIds.current.add(suggestionState.txnId)
    setSuggestionState(null)
  }

  async function handleCreateRule(suggestion: RuleSuggestion) {
    if (!suggestionState) return
    const identifier = suggestion.conditions[0]?.value as string
    const categoryName = suggestionState.categoryName
    const ruleName = `${identifier} — ${categoryName}`
    const rule = {
      id: crypto.randomUUID(),
      name: ruleName,
      priority: 50,
      conditions: suggestion.conditions,
      category: suggestionState.categoryId,
      createdAt: new Date().toISOString(),
    }
    const saved = await db.transaction('rw', db.categories, db.rules, async () => {
      if (!(await db.categories.get(rule.category))) return false
      await db.rules.put(rule)
      return true
    })
    if (!saved) {
      setSuggestionState(null)
      showToast('This category was deleted. No rule was created.')
      return
    }
    const allIds = (await db.transactions.toArray()).map((t) => t.id)
    await applyRulesToImport(allIds)
    const matchCount = suggestion.matchCount
    setSuggestionState(null)
    showToast(`Rule created — ${matchCount} transaction${matchCount !== 1 ? 's' : ''} categorized`)
  }

  function handleCustomize(suggestion: RuleSuggestion) {
    if (!suggestionState) return
    setCustomizeRule({ ...suggestionState, suggestion })
    setSuggestionState(null)
  }

  function showToast(message: string) {
    setToast(message)
    setTimeout(() => setToast(null), 3500)
  }

  const selectedTransactions = rows.flatMap((row) =>
    row.isBank && row.originalBank && selectedIds.has(row.id) ? [row.originalBank] : []
  )
  const selectedBankCount = selectedTransactions.length

  const emptyState =
    !isLoading && hasAnyData === false ? (
      <div className="flex flex-1 items-center justify-center">
        <div className="text-center p-8 rounded-xl border max-w-sm" style={{ borderColor: 'var(--border)' }}>
          {filters.sourceType === 'brokerage' ? (
            <>
              <p className="text-gray-600 dark:text-gray-400 mb-4">
                No brokerage transactions yet. Sync your account to see trades and dividends.
              </p>
              <Link
                to="/settings/brokerage"
                className="text-sm font-medium hover:underline"
                style={{ color: 'var(--accent)' }}
              >
                Brokerage settings →
              </Link>
            </>
          ) : (
            <>
              <p className="text-gray-600 dark:text-gray-400 mb-4">No transactions yet</p>
              <Link to="/import" className="text-sm font-medium hover:underline" style={{ color: 'var(--accent)' }}>
                Import a statement →
              </Link>
            </>
          )}
        </div>
      </div>
    ) : null

  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      <div className="flex items-center justify-between px-5 py-3.5 border-b" style={{ borderColor: 'var(--border)' }}>
        <div className="flex items-baseline gap-3">
          <h1 className="font-serif text-xl text-gray-900 dark:text-white">Transactions</h1>
          {!isLoading && <span className="text-xs text-gray-400 dark:text-gray-500 font-mono">{total} total</span>}
        </div>
        <div className="flex items-center gap-3">
          <SourceTypeTabs
            value={filters.sourceType}
            onChange={(sourceType) =>
              setFilters((f) => ({
                ...f,
                sourceType,
                noAccounts: undefined,
                categoryId: '',
                categoryIds: undefined,
                excludedCategoryIds: undefined,
                excludeTransfers: undefined,
                excludeInvestments: undefined,
                resultRowIds: undefined,
                type: '',
              }))
            }
          />
          {uncategorisedCount !== undefined && uncategorisedCount > 0 && (
            <button
              onClick={() =>
                setFilters((f) => ({
                  ...f,
                  categoryId: f.categoryId === '__uncategorised__' ? '' : '__uncategorised__',
                  categoryIds: undefined,
                }))
              }
              className="text-xs font-medium px-3 py-1.5 rounded-full border transition-colors"
              style={{
                color: 'var(--accent)',
                borderColor: 'var(--accent)',
                backgroundColor: filters.categoryId === '__uncategorised__' ? 'var(--accent-subtle)' : 'transparent',
              }}
            >
              {uncategorisedCount} uncategorised
            </button>
          )}
        </div>
      </div>

      {emptyState ?? (
        <>
          <TransactionFilters filters={filters} onChange={setFilters} />
          <AiSuggestions filters={filters} categories={categories ?? []}>
            {(renderSuggestion, categoryHeaderAction, rowExits, onRowExit) => (
              <div className="flex-1 overflow-auto">
                {isLoading ? (
                  <div className="flex items-center justify-center h-40 text-gray-400 dark:text-gray-500 text-sm">
                    Loading…
                  </div>
                ) : hasAnyData && total === 0 && hasFilters && !rowExits?.size ? (
                  <div className="flex items-center justify-center h-40">
                    <p className="text-gray-400 dark:text-gray-500 text-sm">No transactions match your filters.</p>
                  </div>
                ) : (
                  <TransactionTable
                    rows={rows}
                    sourceType={filters.sourceType}
                    selectedIds={selectedIds}
                    onToggleSelect={handleToggleSelect}
                    onToggleAll={handleToggleAll}
                    onCategoryChanged={handleCategoryChanged}
                    renderCategorySuggestion={renderSuggestion}
                    categoryHeaderAction={categoryHeaderAction}
                    rowExits={rowExits}
                    onRowExit={onRowExit}
                    pageOffset={visibleOffset}
                    total={total}
                    hasMore={hasMore}
                    onLoadMore={() => {
                      setSelectedIds(new Set())
                      setPageOffset(visibleOffset + PAGE_SIZE)
                    }}
                  />
                )}
              </div>
            )}
          </AiSuggestions>
        </>
      )}

      {/* Bottom bar: suggestion bar takes priority over bulk bar */}
      {suggestionState ? (
        <RuleSuggestionBar
          key={suggestionState.txnId}
          suggestions={suggestionState.suggestions}
          categoryName={suggestionState.categoryName}
          onCreateRule={handleCreateRule}
          onCustomize={handleCustomize}
          onDismiss={handleDismiss}
        />
      ) : selectedBankCount > 0 ? (
        <div
          className="sticky bottom-0 flex flex-wrap items-center gap-3 px-5 py-3 border-t shadow-lg"
          style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg)' }}
        >
          <span className="text-sm text-gray-700 dark:text-gray-300 font-medium">
            {selectedBankCount} selected · Categorise as:
          </span>
          <CategoryCombobox value={bulkCategoryId} onChange={setBulkCategoryId} placeholder="Pick a category…" />
          <button
            onClick={handleBulkApply}
            disabled={!bulkCategoryId}
            className="px-4 py-1.5 text-white text-sm rounded-full font-medium disabled:opacity-40 transition-colors"
            style={{ backgroundColor: 'var(--accent)' }}
          >
            Apply
          </button>
          <button
            onClick={() => setSelectedIds(new Set())}
            className="text-sm text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200"
          >
            Clear
          </button>
          <button
            disabled={backupRevision === undefined}
            onClick={() => {
              if (backupRevision !== undefined) setPendingDelete({ transactions: selectedTransactions, backupRevision })
            }}
            className="ml-auto rounded-full border border-red-400 px-4 py-1.5 text-sm font-medium text-red-600 dark:text-red-400 hover:bg-red-500/10"
          >
            Delete selected
          </button>
        </div>
      ) : null}

      {pendingDelete && (
        <DeleteTransactionsDialog
          transactions={pendingDelete.transactions}
          backupRevision={pendingDelete.backupRevision}
          onCancel={() => setPendingDelete(null)}
          onDeleted={() => {
            const deletedIds = new Set(pendingDelete.transactions.map((txn) => txn.id))
            allTxnsRef.current = allTxnsRef.current.filter((txn) => !deletedIds.has(txn.id))
            setSelectedIds(new Set())
            setBulkCategoryId('')
            setPendingDelete(null)
            showToast(`Deleted ${deletedIds.size} transaction${deletedIds.size === 1 ? '' : 's'}`)
          }}
        />
      )}

      {/* Toast */}
      {toast && (
        <div
          className="fixed bottom-6 left-1/2 -translate-x-1/2 px-4 py-2 rounded-full text-sm font-medium text-white shadow-lg z-50 animate-in fade-in slide-in-from-bottom-2 duration-200"
          style={{ backgroundColor: 'var(--accent)' }}
        >
          {toast}
        </div>
      )}

      {/* Customize modal */}
      {customizeRule && backupRevision !== undefined && (
        <RuleEditorModal
          backupRevision={backupRevision}
          draft={{
            name: `${(customizeRule.suggestion.conditions[0]?.value as string) ?? ''} — ${customizeRule.categoryName}`,
            priority: 50,
            conditions: customizeRule.suggestion.conditions,
            category: customizeRule.categoryId,
          }}
          onClose={() => setCustomizeRule(null)}
          onSaved={(count) => showToast(`Rule created — ${count} transaction${count !== 1 ? 's' : ''} categorized`)}
        />
      )}
    </div>
  )
}
