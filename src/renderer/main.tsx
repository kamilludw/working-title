import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App.tsx'
import './copying.ts'
import { startKeepingFocus } from './keptFocus.ts'
import './style.css'

const root = document.getElementById('root')
if (!root) throw new Error('missing #root')
startKeepingFocus()
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
