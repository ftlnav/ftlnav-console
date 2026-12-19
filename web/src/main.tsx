import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@dashboard-collections/framework/styles.css'
import './styles/console.css'
import { App } from './app/App.tsx'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
