import { CURRENT_REGIONS } from "./relay-trading";

type CraftState = Record<string, any>;
type Observation = {
  recipe: number;
  count: number;
  building: string;
  progress: number;
  visible: boolean;
  lastProgressAt: number | null;
};

// Keep only the last resolved progress for each craft in the live relay cache.
export class OpenCraftProgress {
  private observations = new Map<string, Observation>();

  reset(rows: ReadonlyMap<string, CraftState>) {
    this.observations.clear();
    for (const [id, row] of rows) this.observe(id, row, 0);
  }

  observe(id: string, row: CraftState | undefined, now: number) {
    if (!row) {
      this.observations.delete(id);
      return;
    }
    const previous = this.observations.get(id);
    const recipe = Number(row.recipe_id);
    const count = Number(row.craft_count);
    const building = String(row.building_entity_id);
    const sameCraft =
      previous?.recipe === recipe &&
      previous.count === count &&
      previous.building === building;
    // Preparation changes neither the last resolved progress nor its timestamp.
    if (row.preparation && sameCraft) return;
    const progress = Number(row.progress);
    const lastProgressAt =
      !row.preparation && sameCraft
        ? progress > previous.progress
          ? now
          : progress === previous.progress
            ? previous.lastProgressAt
            : null
        : null;
    this.observations.set(id, {
      recipe,
      count,
      building,
      progress,
      // A reconnect can find an established craft mid-action. Its nonzero
      // progress proves it has already had an outcome, not when it advanced.
      visible: !row.preparation || progress > 0,
      lastProgressAt,
    });
  }

  visibleRows(rows: Iterable<CraftState>) {
    const visible: CraftState[] = [];
    for (const row of rows) {
      const observation = this.observations.get(String(row.entity_id));
      if (!observation?.visible) continue;
      visible.push({
        ...row, // Use current eligibility, lock and owner metadata.
        preparation: false,
        progress: observation.progress,
        lastProgressAt: observation.lastProgressAt,
      });
    }
    return visible;
  }
}

export function projectOpenCrafts(
  data: Record<string, any[]>,
  region: number,
  recipes: Record<string, any>,
  playerId = "",
  now = Date.now(),
  includePrivate = false,
) {
  const byId = (table: string) =>
    new Map((data[table] ?? []).map((row) => [String(row.entity_id), row]));
  const buildings = byId("building_state"),
    claims = byId("claim_state"),
    locals = byId("claim_local_state"),
    players = byId("player_username_state");
  const publicCrafts =
    data.public_progressive_action_state &&
    byId("public_progressive_action_state");
  return (data.progressive_action_state ?? []).flatMap((row) => {
    const recipe = recipes[row.recipe_id];
    const total = Number(recipe?.actionsRequired) * Number(row.craft_count);
    const lock =
      Number(row.lock_expiration?.__timestamp_micros_since_unix_epoch__ ?? 0) /
      1000;
    const mine = String(row.owner_entity_id) === String(playerId);
    // In the release world the public flag controls participation. The lock
    // timestamp is renewed while a craft is worked, including public crafts.
    const publiclyShared = publicCrafts?.has(String(row.entity_id));
    const isPublic = publiclyShared ?? lock <= now;
    if (row.preparation || (!includePrivate && !mine && !isPublic)) return [];
    if (!recipe || !Number.isFinite(total) || total <= 0)
      throw Error(`Crafting definition ${row.recipe_id} is unavailable.`);
    if (Number(row.progress) >= total) return [];
    const building = buildings.get(String(row.building_entity_id));
    if (!building) throw Error("Crafting building metadata is incomplete.");
    const claim = claims.get(String(building.claim_entity_id));
    const location = locals.get(String(building.claim_entity_id))?.location
      ?.some;
    return [
      {
        entityId: String(row.entity_id),
        recipeId: row.recipe_id,
        progress: row.progress,
        ...(row.lastProgressAt != null && {
          lastProgressAt: row.lastProgressAt,
        }),
        craftCount: row.craft_count,
        totalActionsRequired: total,
        ownerEntityId: String(row.owner_entity_id),
        ownerUsername: players.get(String(row.owner_entity_id))?.username,
        claimEntityId: String(building.claim_entity_id),
        claimName: claim?.name,
        regionId: region,
        regionName: CURRENT_REGIONS[region],
        claimLocationX: location?.x,
        claimLocationZ: location?.z,
        buildingName: recipe.craftingStation,
        craftedItem: recipe.craftedItems,
        experiencePerProgress: recipe.experiencePerProgress,
        levelRequirements: recipe.levelRequirements,
        toolRequirements: recipe.toolRequirements,
        ...(publiclyShared !== undefined && { publiclyShared }),
        isPublic,
        lockExpiresAt: lock,
      },
    ];
  });
}
