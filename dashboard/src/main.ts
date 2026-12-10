import { createApp } from 'vue'

import App from './App.vue'
import { router } from './router'
import './style.css'

const app = createApp(App).use(router)

// Resolve the initial route (and its guard) before the first render so the
// public Connect layout never flashes the authenticated shell.
void router.isReady().then(() => app.mount('#app'))
