const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'holdings', label: 'Holdings' },
  { id: 'closed', label: 'Closed' },
  { id: 'transactions', label: 'Transactions' },
  { id: 'dividends', label: 'Dividends' },
  { id: 'signals', label: 'Signals' },
  { id: 'strategies', label: 'Strategies' },
  { id: 'review', label: 'Review' },
] as const

interface InvestmentsTabsProps {
  activeTab: string
  onTabChange: (tab: string) => void
  /** Events waiting for the user's answer, by tab */
  counts?: Record<string, number>
}

export function InvestmentsTabs({ activeTab, onTabChange, counts = {} }: InvestmentsTabsProps) {
  return (
    <div className="border-b overflow-x-auto" style={{ borderColor: 'var(--border)' }}>
      <div className="flex gap-1 min-w-max">
        {TABS.map((t) => {
          const isActive = t.id === activeTab
          return (
            <button
              key={t.id}
              onClick={() => onTabChange(t.id)}
              className={`px-4 py-2.5 text-sm font-medium transition-colors border-b-2 -mb-px ${
                isActive
                  ? 'text-gray-900 dark:text-white'
                  : 'text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200'
              }`}
              style={
                isActive
                  ? {
                      borderColor: 'var(--accent)',
                      backgroundColor: 'var(--accent-subtle)',
                    }
                  : { borderColor: 'transparent' }
              }
            >
              {t.label}
              {counts[t.id] > 0 && (
                <span
                  className="ml-1.5 px-1.5 py-0.5 rounded-full text-xs text-white"
                  style={{ backgroundColor: 'var(--accent)' }}
                >
                  {counts[t.id]}
                </span>
              )}
            </button>
          )
        })}
      </div>
    </div>
  )
}
