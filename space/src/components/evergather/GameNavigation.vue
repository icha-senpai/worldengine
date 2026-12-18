<script setup>
import { Menu, X } from "@lucide/vue";
import { computed, ref } from "vue";
import WorkspaceNavigation from "../WorkspaceNavigation.vue";

const props = defineProps({
  groups: { type: Array, required: true },
  active: { type: Object, required: true },
  mobile: Boolean,
});
const emit = defineEmits(["select"]);
const menu = ref(null);
const navigationGroups = computed(() =>
  props.groups.map((group) => ({
    label: group.label,
    entries: group.entries.map((entry) => ({ ...entry, key: entry.panel })),
  })),
);
const destinations = computed(() =>
  navigationGroups.value.flatMap((group) => group.entries),
);
const shortcuts = computed(() => {
  return ["actions", "recipes", "inventory", "character"].map((panel) =>
    destinations.value.find((entry) => entry.key === panel),
  );
});

function select(key) {
  const entry = destinations.value.find((item) => item.key === key);
  if (!entry) return;
  if (props.mobile) menu.value?.close();
  emit("select", entry);
}
</script>

<template>
  <nav v-if="mobile" class="game-shortcuts" aria-label="Game shortcuts">
    <button
      v-for="entry in shortcuts"
      :key="entry.key"
      type="button"
      :aria-current="active.panel === entry.key ? 'page' : undefined"
      @click="select(entry.key)"
    >
      <component :is="entry.icon" :size="18" aria-hidden="true" />
      {{ entry.shortLabel || entry.label }}
    </button>
    <button type="button" aria-haspopup="dialog" @click="menu.showModal()">
      <Menu :size="18" aria-hidden="true" /> Menu
    </button>
  </nav>

  <component
    :is="mobile ? 'dialog' : 'div'"
    ref="menu"
    :class="mobile ? 'game-dialog game-menu-dialog' : 'game-menu'"
    :aria-label="mobile ? 'Evergather menu' : undefined"
    @click="mobile && $event.target === menu && menu.close()"
  >
    <header v-if="mobile" class="ui-panel-heading game-menu-heading">
      <h2 class="ui-dialog-title">Evergather menu</h2>
      <button
        type="button"
        class="button quiet"
        aria-label="Close menu"
        @click="menu.close()"
      >
        <X :size="16" aria-hidden="true" />
      </button>
    </header>
    <WorkspaceNavigation
      label="Evergather destinations"
      :groups="navigationGroups"
      :active-key="active.panel"
      @select="select"
    />
    <slot />
  </component>
</template>

<style scoped>
.game-shortcuts button {
  display: flex;
  align-items: center;
  border: 1px solid transparent;
  border-radius: var(--control-radius);
  color: var(--text-muted);
  font-size: 13px;
  font-weight: 550;
}

.game-shortcuts button:hover {
  background: var(--control-hover);
  color: var(--text-primary);
}

.game-shortcuts button[aria-current] {
  border-color: var(--border-color);
  background: var(--control-hover);
  color: var(--accent-cyan-2);
}

.game-shortcuts {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 3px;
  padding: 4px 8px calc(4px + env(safe-area-inset-bottom));
}

.game-shortcuts button {
  min-height: 46px;
  flex-direction: column;
  justify-content: center;
  gap: 2px;
  font-size: 11px;
}

.game-menu-dialog {
  width: min(32rem, 100% - 24px);
  max-height: 82dvh;
  margin: auto auto 12px;
}

.game-menu-heading {
  position: sticky;
  top: 0;
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  background: var(--bg-surface);
}
</style>
