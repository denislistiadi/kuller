import { createRouter, createWebHistory, type RouteLocationRaw } from 'vue-router'

import { hasConnection } from './composables/useConnection'

declare module 'vue-router' {
  interface RouteMeta {
    /** Reachable without a stored connection. */
    public?: boolean
    title?: string
  }
}

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', redirect: { name: 'senders' } },
    {
      path: '/connect',
      name: 'connect',
      component: () => import('./views/ConnectView.vue'),
      meta: { public: true, title: 'Connect' },
    },
    {
      path: '/senders',
      name: 'senders',
      component: () => import('./views/SendersView.vue'),
      meta: { title: 'Senders' },
    },
    {
      path: '/routes',
      name: 'routes',
      component: () => import('./views/RoutesView.vue'),
      meta: { title: 'Routing & Failover' },
    },
    {
      path: '/playground',
      name: 'playground',
      component: () => import('./views/PlaygroundView.vue'),
      meta: { title: 'Test Playground' },
    },
    {
      path: '/messages/:id?',
      name: 'messages',
      component: () => import('./views/MessagesView.vue'),
      props: true,
      meta: { title: 'Message Logs' },
    },
    { path: '/:pathMatch(.*)*', redirect: { name: 'senders' } },
  ],
})

/** Only same-app absolute paths are accepted as post-connect redirects. */
export function safeRedirect(value: unknown): RouteLocationRaw {
  if (typeof value === 'string' && value.startsWith('/') && !value.startsWith('//')) {
    return value
  }
  return { name: 'senders' }
}

router.beforeEach((to) => {
  if (!to.meta.public && !hasConnection()) {
    return {
      name: 'connect',
      query: to.fullPath === '/' ? {} : { redirect: to.fullPath },
    }
  }
  if (to.name === 'connect' && hasConnection()) {
    return safeRedirect(to.query.redirect)
  }
  return true
})

router.afterEach((to) => {
  document.title = to.meta.title ? `${to.meta.title} · Kuller Console` : 'Kuller Console'
})
