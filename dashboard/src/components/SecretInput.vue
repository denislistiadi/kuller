<script setup lang="ts">
import { ref } from 'vue'

import AppIcon from './AppIcon.vue'

/**
 * Masked input for secrets (API keys, provider tokens). The value is never
 * logged and the browser is asked not to autofill or remember it.
 */
withDefaults(
  defineProps<{
    id: string
    placeholder?: string
    required?: boolean
    maxlength?: number
    invalid?: boolean
    autocomplete?: string
  }>(),
  {
    placeholder: undefined,
    required: false,
    maxlength: undefined,
    invalid: false,
    autocomplete: 'new-password',
  },
)

const model = defineModel<string>({ required: true })
const visible = ref(false)
</script>

<template>
  <div class="relative">
    <input
      :id="id"
      v-model="model"
      :type="visible ? 'text' : 'password'"
      class="input pr-10 font-mono text-[13px]"
      :class="{ 'input-invalid': invalid }"
      :placeholder="placeholder"
      :required="required"
      :maxlength="maxlength"
      :autocomplete="autocomplete"
      autocapitalize="off"
      spellcheck="false"
      data-1p-ignore
      data-lpignore="true"
    />
    <button
      type="button"
      class="absolute inset-y-0 right-1 my-auto grid h-7 w-7 place-items-center rounded-md text-muted transition-colors hover:bg-subtle hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
      :aria-pressed="visible"
      :aria-label="visible ? 'Sembunyikan nilai' : 'Tampilkan nilai'"
      :title="visible ? 'Hide' : 'Show'"
      @click="visible = !visible"
    >
      <AppIcon :name="visible ? 'eye-off' : 'eye'" :size="15" />
    </button>
  </div>
</template>
