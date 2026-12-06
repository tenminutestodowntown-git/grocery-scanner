import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { registerSW } from 'virtual:pwa-register'
import './index.css'
import App from './App.tsx'

// Offline cache: with registerType "autoUpdate", the page reloads itself as soon as a newly
// deployed version takes over, so a new release shows up on the first open instead of the
// second. Installed home-screen apps can sit suspended for days, so also look for a new
// version whenever the app comes back to the foreground (and every 30 minutes while open).
registerSW({
  immediate: true,
  onRegisteredSW(_swUrl, registration) {
    if (!registration) return
    const checkForUpdate = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) {
        registration.update().catch(() => {})
      }
    }
    document.addEventListener('visibilitychange', checkForUpdate)
    setInterval(checkForUpdate, 30 * 60 * 1000)
  },
})

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
