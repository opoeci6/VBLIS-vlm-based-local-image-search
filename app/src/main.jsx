import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import './i18n'
import App from './App.jsx'
import { SessionGate } from './session/SessionGate.jsx'
import { RuntimeGate } from './runtime/RuntimeGate.jsx'

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <RuntimeGate>
      <SessionGate>
        <App />
      </SessionGate>
    </RuntimeGate>
  </StrictMode>,
)
