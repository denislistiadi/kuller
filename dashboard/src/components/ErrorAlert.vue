<script setup lang="ts">
import { computed } from 'vue'

import { describeError } from '../api/errors'
import type { Permission } from '../api/types'
import AppIcon from './AppIcon.vue'

const props = defineProps<{
  error: unknown
  permission?: Permission
  dismissible?: boolean
}>()

const emit = defineEmits<{ dismiss: [] }>()

const described = computed(() =>
  describeError(props.error, props.permission ? { permission: props.permission } : {}),
)
</script>

<template>
  <div class="flex items-start gap-2.5 rounded-xl border border-bad-200 bg-bad-50 px-4 py-3 text-[13px] text-bad-800" role="alert">
    <AppIcon name="x-circle" class="mt-[2px] text-bad-500" />
    <div class="min-w-0 flex-1 space-y-1 leading-relaxed">
      <p class="font-semibold">{{ described.title }}</p>
      <p class="break-words">{{ described.message }}</p>
      <p v-if="described.hint" class="opacity-90">{{ described.hint }}</p>
      <ul v-if="described.fieldErrors.length > 0" class="space-y-1 pt-1">
        <li v-for="(field, index) in described.fieldErrors" :key="`${field.path}-${index}`" class="flex flex-wrap items-baseline gap-1.5">
          <code class="rounded-md border border-bad-200 bg-white px-1.5 py-px text-[11.5px]">{{ field.path }}</code>
          <span>{{ field.message }}</span>
        </li>
      </ul>
      <p v-if="described.requestId" class="pt-1 text-[11.5px] opacity-80">
        request id <code class="num select-all">{{ described.requestId }}</code>
      </p>
    </div>
    <button
      v-if="dismissible"
      type="button"
      class="btn btn-icon btn-sm -mt-1 -mr-2 text-bad-800 hover:bg-white/70"
      aria-label="Tutup pesan error"
      @click="emit('dismiss')"
    >
      <AppIcon name="close" :size="15" />
    </button>
  </div>
</template>
