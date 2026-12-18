<script setup lang="ts">
import type { Component } from "vue";
import { RouterLink } from "vue-router";

defineProps<{
  label: string;
  activeKey?: string;
  groups: {
    label: string;
    entries: { key: string; label: string; icon: Component; to?: string }[];
  }[];
}>();
const emit = defineEmits<{ select: [key: string] }>();
</script>

<template>
  <nav :aria-label="label" class="workspace-nav">
    <div v-for="group in groups" :key="group.label">
      <p class="workspace-nav__label">{{ group.label }}</p>
      <component
        :is="entry.to ? RouterLink : 'button'"
        v-for="entry in group.entries"
        :key="entry.key"
        :to="entry.to"
        :type="entry.to ? undefined : 'button'"
        class="workspace-nav__entry"
        :aria-current="activeKey === entry.key ? 'page' : undefined"
        @click="emit('select', entry.key)"
      >
        <component :is="entry.icon" :size="16" aria-hidden="true" />
        {{ entry.label }}
      </component>
    </div>
  </nav>
</template>

<style scoped>
.workspace-nav {
  display: grid;
  gap: 12px;
  padding: 10px;
}

.workspace-nav__label {
  margin: 0 0 5px;
  padding-inline: 9px;
  color: var(--text-muted-2);
  font-size: 11px;
  font-weight: 650;
  letter-spacing: 0.09em;
  text-transform: uppercase;
}

.workspace-nav__entry {
  display: flex;
  min-height: 34px;
  width: 100%;
  align-items: center;
  gap: 9px;
  padding: 4px 8px;
  border: 1px solid transparent;
  border-radius: var(--control-radius);
  color: var(--text-muted);
  font-size: 13px;
  font-weight: 550;
  text-align: left;
}

.workspace-nav__entry svg {
  flex: none;
  color: var(--accent-cyan);
}

.workspace-nav__entry:hover {
  background: var(--control-hover);
  color: var(--text-primary);
}

.workspace-nav__entry[aria-current] {
  border-color: var(--border-color);
  background: var(--control-hover);
  color: var(--accent-cyan-2);
}

@media (pointer: coarse) {
  .workspace-nav__entry {
    min-height: 44px;
  }
}
</style>
