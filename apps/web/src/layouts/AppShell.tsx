import { Link, useRouterState } from '@tanstack/react-router'
import {
  BookOpen,
  LayoutDashboard,
  List,
  type LucideIcon,
  MessageCircle,
  Moon,
  Pin,
  PinOff,
  Sparkles,
  Sun,
  Tags,
  TrendingUp,
  Upload,
  User,
  Wand2,
} from 'lucide-react'
import { useTheme } from 'next-themes'
import { useEffect, useState } from 'react'
import { Toaster } from 'sonner'
import { db } from '../lib/db/db'
import { convertDailyTotals } from '../lib/investments/legacyTotals'
import { AskLokfiProvider } from '../pages/ask/AskLokfiContext'
import { AskLokfiPanel } from '../pages/ask/AskLokfiPanel'

interface NavItem {
  label: string
  path: string
  icon: LucideIcon
}

const NAV_ITEMS: NavItem[] = [
  { label: 'Finances', path: '/finances', icon: LayoutDashboard },
  { label: 'Investments', path: '/investments', icon: TrendingUp },
  { label: 'Import', path: '/import', icon: Upload },
  { label: 'Transactions', path: '/transactions', icon: List },
  { label: 'Categories', path: '/categories', icon: Tags },
  { label: 'Rules', path: '/rules', icon: Wand2 },
  { label: 'AI Providers', path: '/settings/ai', icon: Sparkles },
]

const BOTTOM_NAV: NavItem = { label: 'Profile', path: '/profile', icon: User }

interface AppShellProps {
  children: React.ReactNode
}

export function AppShell(props: AppShellProps) {
  useEffect(() => {
    convertDailyTotals(db).catch((error) => console.error('[portfolio-history] Could not convert daily totals', error))
  }, [])

  return (
    <AskLokfiProvider>
      <AppShellLayout {...props} />
    </AskLokfiProvider>
  )
}

function AppShellLayout({ children }: AppShellProps) {
  const [pinned, setPinned] = useState(() => localStorage.getItem('sidebar-pinned') === 'true')
  const [hovered, setHovered] = useState(false)
  const [askOpen, setAskOpen] = useState(false)
  const routerState = useRouterState()
  const { theme, setTheme } = useTheme()

  const pathname = routerState.location.pathname
  const expanded = pinned || hovered

  function toggleTheme() {
    setTheme(theme === 'dark' ? 'light' : 'dark')
  }

  return (
    <div className="flex h-screen overflow-hidden" style={{ backgroundColor: 'var(--bg)' }}>
      {/* Sidebar */}
      <aside
        className={`flex shrink-0 flex-col border-r transition-all duration-200 ${expanded ? 'w-56' : 'w-16'}`}
        style={{
          backgroundColor: 'var(--bg-sidebar)',
          borderColor: 'var(--border)',
        }}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
      >
        {/* Logo area */}
        <div
          className="flex h-14 items-center justify-between px-3 border-b overflow-hidden"
          style={{ borderColor: 'var(--border)' }}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            {/* Brand mark — amber diamond */}
            <span
              className="shrink-0 flex items-center justify-center w-7 h-7 rounded-md text-white text-xs font-bold"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              ◆
            </span>
            {expanded && (
              <span className="font-serif text-base font-normal text-gray-900 dark:text-white whitespace-nowrap tracking-tight">
                Lokfi
              </span>
            )}
          </div>
          {expanded && (
            <button
              onClick={() => {
                const next = !pinned
                localStorage.setItem('sidebar-pinned', String(next))
                setPinned(next)
                if (!next) setHovered(false)
              }}
              title={pinned ? 'Unpin sidebar' : 'Pin sidebar open'}
              className="shrink-0 text-gray-400 dark:text-gray-500 hover:text-gray-700 dark:hover:text-gray-200 transition-colors"
            >
              {pinned ? <PinOff size={15} /> : <Pin size={15} />}
            </button>
          )}
        </div>

        {/* Top nav */}
        <nav className="flex-1 py-2 overflow-x-hidden overflow-y-auto">
          <button
            type="button"
            aria-label="Ask Lokfi"
            aria-expanded={askOpen}
            title="Ask Lokfi"
            onClick={() => setAskOpen((shown) => !shown)}
            className="mx-2 mb-1 flex h-10 w-[calc(100%-1rem)] items-center gap-3 overflow-hidden rounded-md px-2.5 text-left text-sm font-semibold"
            style={{ color: 'var(--accent-text)', backgroundColor: 'var(--accent-subtle)' }}
          >
            <MessageCircle size={18} className="shrink-0" />
            {expanded && <span className="whitespace-nowrap">Ask Lokfi</span>}
          </button>
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon
            const isActive = pathname === item.path
            return (
              <Link
                key={item.path}
                to={item.path}
                aria-label={item.label}
                className={`relative flex items-center h-10 px-4 gap-3 transition-colors ${
                  isActive
                    ? 'text-gray-900 dark:text-white'
                    : 'text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white'
                }`}
                style={
                  isActive
                    ? {
                        backgroundColor: 'var(--accent-subtle)',
                        borderLeft: '2px solid var(--accent)',
                        paddingLeft: 'calc(1rem - 2px)',
                      }
                    : {}
                }
              >
                <Icon size={17} className="shrink-0" style={isActive ? { color: 'var(--accent)' } : {}} />
                {expanded && (
                  <span className="text-sm font-medium whitespace-nowrap overflow-hidden">{item.label}</span>
                )}
              </Link>
            )
          })}
        </nav>

        {/* Divider */}
        <div className="mx-3 border-t" style={{ borderColor: 'var(--border)' }} />

        {/* Bottom nav */}
        <div className="py-2 overflow-hidden">
          {/* Theme toggle */}
          <button
            onClick={toggleTheme}
            className="flex items-center h-10 px-4 gap-3 w-full text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white transition-colors"
          >
            {theme === 'dark' ? <Sun size={17} className="shrink-0" /> : <Moon size={17} className="shrink-0" />}
            {expanded && (
              <span className="text-sm font-medium whitespace-nowrap">
                {theme === 'dark' ? 'Light mode' : 'Dark mode'}
              </span>
            )}
          </button>

          {/* Docs */}
          <a
            href="/docs"
            className="flex items-center h-10 px-4 gap-3 text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white transition-colors"
          >
            <BookOpen size={17} className="shrink-0" />
            {expanded && <span className="text-sm font-medium whitespace-nowrap">Docs</span>}
          </a>

          {/* Profile */}
          <Link
            to={BOTTOM_NAV.path}
            className={`flex items-center h-10 px-4 gap-3 transition-colors ${
              pathname === BOTTOM_NAV.path
                ? 'text-gray-900 dark:text-white'
                : 'text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white'
            }`}
            style={
              pathname === BOTTOM_NAV.path
                ? {
                    backgroundColor: 'var(--accent-subtle)',
                    borderLeft: '2px solid var(--accent)',
                    paddingLeft: 'calc(1rem - 2px)',
                  }
                : {}
            }
          >
            <User
              size={17}
              className="shrink-0"
              style={pathname === BOTTOM_NAV.path ? { color: 'var(--accent)' } : {}}
            />
            {expanded && <span className="text-sm font-medium whitespace-nowrap">{BOTTOM_NAV.label}</span>}
          </Link>
        </div>
      </aside>

      {/* Main content */}
      <main className="min-w-0 flex-1 overflow-auto" style={{ backgroundColor: 'var(--bg)' }}>
        {children}
      </main>
      <AskLokfiPanel open={askOpen} onClose={() => setAskOpen(false)} />
      <Toaster position="bottom-right" richColors />
    </div>
  )
}
