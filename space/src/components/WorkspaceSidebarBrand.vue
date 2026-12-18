<script setup lang="ts">
import { ArrowLeft } from "@lucide/vue";

defineProps<{ title: string }>();
</script>

<template>
  <div class="workspace-brand">
    <strong>{{ title }}</strong>
    <RouterLink to="/">
      <ArrowLeft :size="14" aria-hidden="true" /> Dataverse
    </RouterLink>
  </div>
</template>

<style scoped>
.workspace-brand {
  display: grid;
  gap: 3px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--border-color);
}

.workspace-brand strong {
  color: var(--accent-cyan-2);
  font-size: 20px;
  line-height: 1.3;
}

.workspace-brand a {
  display: inline-flex;
  align-items: center;
  justify-self: start;
  gap: 7px;
  color: var(--text-muted);
  font-size: 12px;
}

.workspace-brand a:hover {
  color: var(--accent-cyan-2);
}
</style>
