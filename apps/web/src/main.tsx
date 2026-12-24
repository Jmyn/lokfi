import { RouterProvider } from '@tanstack/react-router'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { UpgradeGate } from './UpgradeGate'
import './index.css'
import { router } from './router'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <UpgradeGate>
      <RouterProvider router={router} />
    </UpgradeGate>
  </StrictMode>
)
