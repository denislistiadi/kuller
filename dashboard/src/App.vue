<script setup lang="ts">
import { useRoute } from 'vue-router'

import AppShell from './components/AppShell.vue'

const route = useRoute()
</script>

<template>
  <RouterView v-if="route.meta.public" />
  <AppShell v-else>
    <RouterView />
  </AppShell>
</template>
