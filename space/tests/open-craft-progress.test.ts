import { describe, expect, it } from "vitest";
import {
  OpenCraftProgress,
  projectOpenCrafts,
} from "../bitcraft/src/open-crafts";

const action = (id: string, progress: number, preparation = false) => ({
  entity_id: id,
  recipe_id: 42,
  craft_count: 1,
  building_entity_id: "1",
  owner_entity_id: "2",
  lock_expiration: { __timestamp_micros_since_unix_epoch__: "90000000" },
  preparation,
  progress,
});

describe("open craft progress", () => {
  it("keeps the last outcome through preparation and only stamps a real advance", () => {
    const activity = new OpenCraftProgress();
    const rows = new Map([
      ["working", action("working", 2)],
      ["new", action("new", 0, true)],
    ]);
    const change = (
      id: string,
      progress: number,
      preparing: boolean,
      now: number,
    ) => {
      const row = action(id, progress, preparing);
      rows.set(id, row);
      activity.observe(id, row, now);
    };
    const view = () =>
      projectOpenCrafts(
        {
          progressive_action_state: activity.visibleRows(rows.values()),
          public_progressive_action_state: [
            { entity_id: "working" },
            { entity_id: "new" },
          ],
          building_state: [{ entity_id: "1", claim_entity_id: "3" }],
        },
        8,
        { 42: { actionsRequired: 10 } },
        "",
        1_000,
      );

    activity.reset(rows);
    expect(view().map((row) => row.entityId)).toEqual(["working"]);
    expect(view()[0].lastProgressAt).toBeUndefined();
    change("working", 2, true, 1_200);
    expect(view()[0]).toMatchObject({ progress: 2, isPublic: true });
    expect(view()[0].lastProgressAt).toBeUndefined();
    change("working", 3, false, 1_500);
    expect(view()[0]).toMatchObject({ progress: 3, lastProgressAt: 1_500 });
    change("working", 3, true, 2_000);
    change("working", 3, false, 2_500);
    expect(view()[0]).toMatchObject({ progress: 3, lastProgressAt: 1_500 });

    change("new", 1, false, 3_000);
    expect(view().find((row) => row.entityId === "new")?.lastProgressAt).toBe(
      3_000,
    );
    change("working", 10, false, 3_500);
    expect(view().map((row) => row.entityId)).toEqual(["new"]);
    rows.delete("new");
    activity.observe("new", undefined, 4_000);
    expect(view()).toEqual([]);
  });

  it("uses established progress in a reconnect snapshot without inventing recent activity", () => {
    const activity = new OpenCraftProgress();
    const row = action("resumed", 4, true);
    activity.reset(new Map([["resumed", row]]));
    expect(activity.visibleRows([row])).toEqual([
      { ...row, preparation: false, lastProgressAt: null },
    ]);
    activity.observe("resumed", action("resumed", 5), 1_000);
    expect(activity.visibleRows([action("resumed", 5)])[0].lastProgressAt).toBe(
      1_000,
    );
    activity.reset(new Map());
    expect(activity.visibleRows([row])).toEqual([]);
  });
});
