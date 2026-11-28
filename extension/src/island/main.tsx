import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from '../sidepanel/App'
import './island.css'

const dock = new URLSearchParams(location.search).get('dock') === 'top' ? 'top' : 'bottom'
document.documentElement.dataset.dock = dock
document.body.dataset.dock = dock

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App shell="island" />
  </StrictMode>,
)
