<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useRoute } from "vue-router";
import {
  Backpack,
  BookOpen,
  Calculator,
  ChartNoAxesColumnIncreasing,
  ChevronLeft,
  Clock,
  Crosshair,
  Fish,
  Hammer,
  Handshake,
  ListChecks,
  LogOut,
  MapPin,
  Menu,
  Store,
  Trophy,
  Wrench,
  X,
} from "@lucide/vue";
import { localPlay, user, signOut } from "./auth";
import { evergatherReconnecting } from "./evergather";
import { bitcraftReconnecting, bitcraftError } from "./bitcraft";
import SidebarIconRail from "./components/SidebarIconRail.vue";
import WorkspaceNavigation from "./components/WorkspaceNavigation.vue";
import WorkspaceSidebarBrand from "./components/WorkspaceSidebarBrand.vue";

const route = useRoute();
const home = computed(() => route.path === "/");
const widget = computed(
  () =>
    route.path.startsWith("/bitcraft/") &&
    (route.params.mode === "widget" || route.query.setup === "0"),
);
const navKey = "space.shellNavState";
function readNavState() {
  try {
    return JSON.parse(localStorage.getItem(navKey) ?? "{}") as Record<
      string,
      unknown
    >;
  } catch {
    return {};
  }
}
const collapsed = ref(readNavState().collapsed === true);
const mobileOpen = ref(false);
const mobileToggle = ref<HTMLButtonElement | null>(null);
const tool = (key: string, label: string, icon: typeof Store) => ({
  key,
  label,
  icon,
  to: `/bitcraft/${key}`,
});
const toolGroups = [
  {
    label: "Trading",
    entries: [
      tool("market", "Market Finder", Store),
      tool("barter-stalls", "Barter Stalls", Handshake),
    ],
  },
  {
    label: "World",
    entries: [
      tool("fishing-map", "Fishing Map", Fish),
      tool("claim-history", "Claim History", MapPin),
      tool("bosses", "Boss Leaderboard", Trophy),
      tool("guides", "Guides", BookOpen),
    ],
  },
  {
    label: "Crafting & calculators",
    entries: [
      tool("crafting", "Crafting Calculator", Calculator),
      tool("open-crafts", "Open Crafts", Hammer),
      tool("tool-rates", "Tool Rate Calculator", Wrench),
      tool("hunting-calculator", "Hunting XP Calculator", Crosshair),
    ],
  },
  {
    label: "Trackers",
    entries: [
      tool("activity", "EXP Tracker", ChartNoAxesColumnIncreasing),
      tool("inventory", "Inventory Tracker", Backpack),
      tool("passive-crafts", "Passive Crafts", Clock),
      tool("tasks", "Task Tracker", ListChecks),
    ],
  },
];
const activeTool = computed(() => String(route.params.tool ?? ""));
const inBitcraft = computed(() => route.path.startsWith("/bitcraft"));
const inEvergather = computed(
  () => route.path.startsWith("/evergather") || route.path === "/auth/callback",
);
const connectionNotice = computed(() =>
  inBitcraft.value
    ? bitcraftReconnecting.value
      ? "Reconnecting… Showing the last synced data."
      : bitcraftError.value
    : inEvergather.value && evergatherReconnecting.value
      ? "Reconnecting… Showing the last synced data. Game actions are paused."
      : "",
);
const activeLabel = computed(
  () =>
    toolGroups
      .flatMap((group) => group.entries)
      .find((entry) => entry.key === activeTool.value)?.label ??
    "BitCraft Tools",
);
const railItems = computed(() => [
  { key: "home", label: "Home", icon: "home", href: "/", active: false },
  {
    key: "bitcraft",
    label: "BitCraft Tools",
    icon: "craft",
    active: inBitcraft.value,
    sections: toolGroups.map(({ label, entries }) => ({
      key: label,
      label,
      links: entries.map(({ key, label, to }) => ({
        key,
        label,
        href: to,
        active: activeTool.value === key,
      })),
    })),
  },
]);
watch(collapsed, () => {
  try {
    localStorage.setItem(
      navKey,
      JSON.stringify({
        ...readNavState(),
        collapsed: collapsed.value,
      }),
    );
  } catch {
    /* Navigation remains usable when storage is unavailable. */
  }
});
watch(
  () => route.path,
  () => {
    mobileOpen.value = false;
  },
);
function escapeMobile(event: KeyboardEvent) {
  if (event.key === "Escape" && mobileOpen.value) {
    mobileOpen.value = false;
    mobileToggle.value?.focus();
  }
}
onMounted(() => document.addEventListener("keydown", escapeMobile));
onUnmounted(() => document.removeEventListener("keydown", escapeMobile));
</script>

<template>
  <template v-if="home || widget || inEvergather"
    ><p v-if="connectionNotice" class="connection-notice" role="status">
      {{ connectionNotice }}
    </p>
    <RouterView
  /></template>
  <div v-else class="ichaa-shell">
    <header class="shell-mobile-header">
      <div class="shell-mobile-bar">
        <RouterLink to="/" class="desktop-shell-sidebar__wordmark"
          ><span class="wordmark-data">Data</span
          ><span class="wordmark-verse">verse</span></RouterLink
        >
        <div class="shell-mobile-current">
          <span>Current</span><strong>{{ activeLabel }}</strong>
        </div>
        <button
          ref="mobileToggle"
          class="shell-mobile-toggle"
          aria-label="Toggle navigation"
          aria-controls="mobile-navigation"
          :aria-expanded="mobileOpen"
          @click="mobileOpen = !mobileOpen"
        >
          <X v-if="mobileOpen" :size="18" /><Menu v-else :size="18" />
        </button>
      </div>
      <div
        v-if="mobileOpen"
        id="mobile-navigation"
        class="shell-mobile-navigation"
      >
        <WorkspaceNavigation
          label="BitCraft tools"
          :groups="toolGroups"
          :active-key="activeTool"
          @select="mobileOpen = false"
        />
        <button
          v-if="user && !localPlay"
          type="button"
          class="button quiet shell-sign-out"
          @click="signOut"
        >
          Log Out
        </button>
      </div>
    </header>

    <aside
      class="desktop-shell-sidebar"
      :class="{ 'desktop-shell-sidebar--collapsed': collapsed }"
    >
      <div
        v-show="!collapsed"
        id="desktop-sidebar-content"
        class="desktop-shell-sidebar__content"
        :inert="collapsed || undefined"
      >
        <WorkspaceSidebarBrand title="BitCraft Tools" />
        <WorkspaceNavigation
          label="BitCraft tools"
          :groups="toolGroups"
          :active-key="activeTool"
        />
        <button
          v-if="user && !localPlay"
          type="button"
          class="button quiet shell-sign-out"
          @click="signOut"
        >
          Log Out
        </button>
      </div>
      <SidebarIconRail
        v-if="collapsed"
        :items="railItems"
        :current-path="route.path"
      />
      <button
        v-if="collapsed && user && !localPlay"
        class="shell-rail-account"
        aria-label="Log Out"
        title="Log Out"
        @click="signOut"
      >
        <LogOut :size="20" />
      </button>
      <button
        class="desktop-shell-sidebar__toggle"
        :aria-label="collapsed ? 'Expand sidebar' : 'Collapse sidebar'"
        :title="collapsed ? 'Expand sidebar' : 'Collapse sidebar'"
        :aria-expanded="!collapsed"
        aria-controls="desktop-sidebar-content"
        @click="collapsed = !collapsed"
      >
        <span
          class="desktop-shell-sidebar__grip"
          aria-hidden="true"
        /><ChevronLeft
          :size="16"
          class="desktop-shell-sidebar__toggle-chevron"
          aria-hidden="true"
        />
      </button>
    </aside>
    <main id="main-content" class="shell-main">
      <p v-if="connectionNotice" class="connection-notice" role="status">
        {{ connectionNotice }}
      </p>
      <RouterView />
    </main>
  </div>
</template>
<style scoped>
.connection-notice {
  margin: 0;
  padding: 10px 16px;
  font-size: 13px;
  color: var(--warning);
  background: var(--bg-surface);
  border-bottom: 1px solid var(--border-color-2);
}
</style>
