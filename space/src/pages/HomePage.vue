<script setup lang="ts">
import {
  ArrowRight,
  BookOpen,
  Calculator,
  Fish,
  Hammer,
  MapPin,
  Sprout,
  Store,
} from "@lucide/vue";
import { user, localPlay, signOut } from "../auth";

const bitcraftLinks = [
  { label: "Market Finder", to: "/bitcraft/market", icon: Store },
  { label: "Fishing Map", to: "/bitcraft/fishing-map", icon: Fish },
  { label: "Open Crafts", to: "/bitcraft/open-crafts", icon: Hammer },
  { label: "Crafting Calculator", to: "/bitcraft/crafting", icon: Calculator },
  { label: "Claim History", to: "/bitcraft/claim-history", icon: MapPin },
  { label: "Guides", to: "/bitcraft/guides", icon: BookOpen },
];
</script>

<template>
  <div class="home">
    <header class="home-header">
      <div class="home-container home-bar">
        <RouterLink to="/" class="desktop-shell-sidebar__wordmark"
          ><span class="wordmark-data">Data</span
          ><span class="wordmark-verse">verse</span></RouterLink
        >
        <div v-if="user && !localPlay" class="home-account">
          <span>{{ user.profile.name }}</span>
          <button type="button" class="button quiet" @click="signOut">
            Log Out
          </button>
        </div>
      </div>
    </header>

    <main class="home-container home-main">
      <div class="page-heading">
        <div>
          <h1>Welcome to Dataverse</h1>
          <p class="lede">
            Look up BitCraft world data or play Evergather in your browser.
          </p>
        </div>
      </div>

      <div class="home-workspaces">
        <section class="ui-panel" aria-labelledby="bitcraft-title">
          <h2 id="bitcraft-title" class="ui-section-title home-panel-title">
            <Hammer :size="18" aria-hidden="true" />
            BitCraft Tools
          </h2>
          <p class="home-description">
            Compare market orders, plan recipes, and find public crafts to help
            with.
          </p>
          <nav class="home-tool-links" aria-label="BitCraft tools">
            <RouterLink
              v-for="link in bitcraftLinks"
              :key="link.to"
              :to="link.to"
              class="button quiet home-tool"
            >
              <component :is="link.icon" :size="16" aria-hidden="true" />
              {{ link.label }}
            </RouterLink>
          </nav>
        </section>

        <section class="ui-panel" aria-labelledby="evergather-title">
          <h2 id="evergather-title" class="ui-section-title home-panel-title">
            <Sprout :size="18" aria-hidden="true" />
            Evergather
          </h2>
          <p class="home-description">
            Gather resources, level up your skills, and craft equipment for your
            next expedition.
          </p>
          <RouterLink to="/evergather" class="button gold">
            Play Evergather <ArrowRight :size="16" aria-hidden="true" />
          </RouterLink>
        </section>
      </div>
    </main>
  </div>
</template>

<style scoped>
.home {
  min-height: 100vh;
}

.home-container {
  width: min(1080px, 100% - 48px);
  margin-inline: auto;
}

.home-header {
  border-bottom: 1px solid var(--border-color);
  background: var(--bg-surface);
}

.home-bar,
.home-account {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.home-bar {
  min-height: 62px;
}

.home-account {
  min-width: 0;
  color: var(--text-muted);
}

.home-account span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.home-account button {
  flex-shrink: 0;
}

.home-main {
  padding-block: clamp(36px, 6vw, 80px) 48px;
}

.home-workspaces {
  display: grid;
  grid-template-columns: minmax(0, 1.6fr) minmax(0, 1fr);
  gap: 16px;
}

.home-panel-title {
  display: flex;
  align-items: center;
  gap: 9px;
}

.home-panel-title svg,
.home-tool svg {
  flex: none;
  color: var(--accent-cyan);
}

.home-description {
  margin: 8px 0 16px;
  color: var(--text-muted);
}

.home-tool-links {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.home-tool.button {
  justify-content: flex-start;
  padding-inline: 12px;
  letter-spacing: normal;
}

@media (max-width: 700px) {
  .home-container {
    width: calc(100% - 32px);
  }

  .home-workspaces {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (max-width: 420px) {
  .home-account span {
    display: none;
  }
}
</style>
