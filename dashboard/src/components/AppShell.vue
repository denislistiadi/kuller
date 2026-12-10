<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { isApiError } from '../api/errors'
import { useConnection } from '../composables/useConnection'
import { useWalletBalance } from '../composables/useWalletBalance'
import { displayHost, formatDateTime, formatNumber } from '../lib/format'
import AppIcon from './AppIcon.vue'
import CopyButton from './CopyButton.vue'
import SidebarNav from './SidebarNav.vue'

const route = useRoute()
const router = useRouter()
const { connection, disconnect } = useConnection()
const wallet = useWalletBalance()

const mobileNavOpen = ref(false)
const connectionMenuOpen = ref(false)
const connectionMenu = ref<HTMLElement | null>(null)

const pageTitle = computed(() => route.meta.title ?? 'Console')
const host = computed(() => (connection.value ? displayHost(connection.value.baseUrl) : ''))
const limited = computed(() => connection.value?.authProbe === 'limited')

const balanceTitle = computed(() => {
  const state = wallet.balance.value
  switch (state.kind) {
    case 'ok':
      return `Available ${formatNumber(state.balance.availableCredits)} · reserved ${formatNumber(state.balance.reservedCredits)} — klik untuk refresh`
    case 'forbidden':
      return 'Saldo butuh permission ledger:read'
    case 'error':
      return isApiError(state.error) && state.error.kind === 'network'
        ? 'Saldo tidak dapat dimuat (jaringan/CORS) — klik untuk coba lagi'
        : 'Saldo tidak dapat dimuat — klik untuk coba lagi'
    default:
      return 'Memuat saldo…'
  }
})

async function onDisconnect(): Promise<void> {
  connectionMenuOpen.value = false
  disconnect()
  await router.replace({ name: 'connect' })
}

function onDocumentPointer(event: PointerEvent): void {
  if (!connectionMenuOpen.value) return
  const target = event.target
  if (target instanceof Node && connectionMenu.value?.contains(target)) return
  connectionMenuOpen.value = false
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return
  connectionMenuOpen.value = false
  mobileNavOpen.value = false
}

watch(
  () => route.fullPath,
  () => {
    mobileNavOpen.value = false
    connectionMenuOpen.value = false
  },
)

onMounted(() => {
  wallet.ensureLoaded()
  document.addEventListener('pointerdown', onDocumentPointer)
  document.addEventListener('keydown', onKeydown)
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocumentPointer)
  document.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <div class="min-h-screen bg-canvas">
    <!-- Desktop sidebar -->
    <aside class="fixed inset-y-0 left-0 z-30 hidden w-[232px] border-r border-line bg-canvas lg:block">
      <SidebarNav />
    </aside>

    <!-- Mobile drawer -->
    <Teleport to="body">
      <Transition
        enter-active-class="transition-opacity duration-200"
        enter-from-class="opacity-0"
        leave-active-class="transition-opacity duration-150"
        leave-to-class="opacity-0"
      >
        <div v-if="mobileNavOpen" class="fixed inset-0 z-40 bg-ink/20 lg:hidden" aria-hidden="true" @click="mobileNavOpen = false" />
      </Transition>
      <Transition
        enter-active-class="transition-transform duration-200 ease-out"
        enter-from-class="-translate-x-full"
        leave-active-class="transition-transform duration-150 ease-in"
        leave-to-class="-translate-x-full"
      >
        <aside
          v-if="mobileNavOpen"
          class="fixed inset-y-0 left-0 z-50 w-[264px] border-r border-line bg-canvas lg:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="Navigasi"
        >
          <SidebarNav @navigate="mobileNavOpen = false" />
        </aside>
      </Transition>
    </Teleport>

    <div class="lg:pl-[232px]">
      <!-- Top bar -->
      <header class="sticky top-0 z-20 flex h-14 items-center gap-2 border-b border-line bg-canvas px-4 sm:gap-3 sm:px-6">
        <button
          type="button"
          class="btn btn-ghost btn-icon btn-sm -ml-1.5 lg:hidden"
          aria-label="Buka navigasi"
          @click="mobileNavOpen = true"
        >
          <AppIcon name="menu" :size="18" />
        </button>

        <p class="flex min-w-0 items-center gap-2 text-[13.5px]">
          <span class="hidden text-muted sm:inline">Console</span>
          <span class="hidden text-line-strong sm:inline" aria-hidden="true">/</span>
          <span class="truncate font-semibold text-ink">{{ pageTitle }}</span>
        </p>

        <div class="ml-auto flex items-center gap-2">
          <!-- Connection pill + popover -->
          <div v-if="connection" ref="connectionMenu" class="relative">
            <button
              type="button"
              class="inline-flex h-8 max-w-[220px] items-center gap-2 rounded-full border border-line bg-white px-3 text-[12px] font-medium text-ink shadow-rim transition-colors hover:border-line-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              :aria-expanded="connectionMenuOpen"
              aria-haspopup="dialog"
              :title="connection.baseUrl"
              @click="connectionMenuOpen = !connectionMenuOpen"
            >
              <span class="h-1.5 w-1.5 shrink-0 rounded-full" :class="limited ? 'bg-warn-500' : 'bg-ok-500'" />
              <span class="num truncate">{{ host }}</span>
              <AppIcon name="chevron-down" :size="13" class="text-muted" />
            </button>

            <Transition
              enter-active-class="transition duration-150 ease-out"
              enter-from-class="-translate-y-1 opacity-0"
              leave-active-class="transition duration-100 ease-in"
              leave-to-class="-translate-y-1 opacity-0"
            >
              <div
                v-if="connectionMenuOpen"
                class="absolute top-10 right-0 z-30 w-[300px] rounded-xl border border-line bg-white p-4 shadow-popover"
                role="dialog"
                aria-label="Detail koneksi"
              >
                <p class="eyebrow">Connected to</p>
                <div class="mt-1.5 flex items-start gap-1">
                  <span class="num min-w-0 flex-1 text-[12.5px] break-all text-ink">{{ connection.baseUrl }}</span>
                  <CopyButton :value="connection.baseUrl" compact label="Copy" />
                </div>
                <dl class="mt-3 space-y-2 border-t border-line pt-3 text-[12.5px]">
                  <div class="flex items-center justify-between gap-3">
                    <dt class="text-muted">Key scope</dt>
                    <dd class="font-semibold" :class="limited ? 'text-warn-800' : 'text-ok-800'">
                      {{ limited ? 'Terbatas (tanpa channel:read)' : 'channel:read OK' }}
                    </dd>
                  </div>
                  <div class="flex items-center justify-between gap-3">
                    <dt class="text-muted">Since</dt>
                    <dd class="num text-ink-soft">{{ formatDateTime(connection.connectedAt) }}</dd>
                  </div>
                </dl>
                <button type="button" class="btn btn-secondary btn-sm mt-4 w-full" @click="onDisconnect">
                  <AppIcon name="logout" :size="14" /> Disconnect
                </button>
              </div>
            </Transition>
          </div>

          <!-- Balance pill -->
          <button
            type="button"
            class="hidden h-8 items-center gap-1.5 rounded-full border border-line bg-white px-3 text-[12px] shadow-rim transition-colors hover:border-line-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent sm:inline-flex"
            :title="balanceTitle"
            :aria-label="balanceTitle"
            @click="wallet.refresh()"
          >
            <AppIcon name="coins" :size="14" class="text-muted" />
            <template v-if="wallet.balance.value.kind === 'ok'">
              <span class="num font-semibold text-ink">{{ formatNumber(wallet.balance.value.balance.availableCredits) }}</span>
              <span class="text-muted">cr</span>
            </template>
            <span v-else-if="wallet.balance.value.kind === 'forbidden'" class="num text-muted">n/a</span>
            <span v-else-if="wallet.balance.value.kind === 'error'" class="num text-bad-800">—</span>
            <span v-else class="num text-muted">···</span>
          </button>

          <button type="button" class="btn btn-secondary btn-sm" aria-label="Disconnect" @click="onDisconnect">
            <AppIcon name="logout" :size="14" />
            <span class="hidden md:inline">Disconnect</span>
          </button>
        </div>
      </header>

      <main class="mx-auto w-full max-w-[1200px] px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
        <slot />
      </main>
    </div>
  </div>
</template>
