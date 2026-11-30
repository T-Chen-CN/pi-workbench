import '@fontsource/instrument-serif/latin-400.css'
import '@fontsource/instrument-serif/latin-400-italic.css'
import '@fontsource-variable/geist-mono'
import '../../../src/index.css'

import React from 'react'
import ReactDOM from 'react-dom/client'
import { CloudWebApp } from './CloudWebApp'
import { applyTheme, resolveInitialTheme } from './cloudWebClient'

applyTheme(resolveInitialTheme())

if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined)
  })
}

const root = document.getElementById('root')
if (root) {
  ReactDOM.createRoot(root).render(
    <React.StrictMode>
      <CloudWebApp />
    </React.StrictMode>
  )
}
