// This reducer is compiled into the disposable fixture only.
#[spacetimedb::reducer]
pub fn seed_mature_load(
    ctx: &ReducerContext,
    discord_id: u64,
    kept: u32,
    history: u32,
) -> Result<(), String> {
    let owner = ctx.db.deployment_owner().singleton().find(1)
        .ok_or("OWNER_UNAVAILABLE")?;
    if owner.identity != ctx.sender() {
        return Err("OWNER_REQUIRED".into());
    }
    if kept > history || kept > 5000 || history > 20_000 {
        return Err("FIXTURE_BOUNDS".into());
    }
    let mut player = accounts::ensure_player(ctx, discord_id, &format!("Load Angler {discord_id}"))?;
    if player.completed_casts != 0 {
        return Err("ALREADY_SEEDED".into());
    }
    let species: Vec<_> = ctx.db.species_definition().biome_id().filter(1u32)
        .filter(|row| row.counts_for_ordinary_collection_completion)
        .take(8).collect();
    if species.is_empty() {
        return Err("NO_SPECIES".into());
    }
    for i in 0..history {
        let fish = &species[i as usize % species.len()];
        let length = fish.min_length_mm + i % (fish.max_length_mm - fish.min_length_mm + 1);
        let weight = fish.min_weight_g;
        let caught_at = ctx.timestamp - spacetimedb::TimeDuration::from_micros(i64::from(i) * 62_000_000);
        let catch_id = (i < kept).then(|| ctx.db.owned_specimen().insert(OwnedSpecimen {
            catch_id: 0, player_id: player.player_id, species_id: fish.species_id,
            rarity: "F".into(), length_mm: length, weight_g: weight, size_grade: 0, caught_at,
            sale_value_coins: 10, favorite: i % 20 == 0, rules_version: 1,
            content_version: content::CONTENT_VERSION, biome_id: 1, source_guild_id: None,
        }).catch_id);
        ctx.db.journal_entry().insert(JournalEntry {
            key: format!("fixture:{}:{i:06}", player.player_id),
            player_id: player.player_id, catch_id, caught_at, outcome: "fish".into(),
            species_id: Some(fish.species_id), name: fish.name.clone(), rarity: "F".into(),
            length_mm: length, weight_g: weight, xp_granted: Some(10), biome_id: Some(1),
        });
    }
    ctx.db.journal_count().insert(JournalCount { player_id: player.player_id, total: u64::from(history) });
    player.completed_casts = u64::from(history);
    player.fish_count = u64::from(history);
    player.kept_count = kept;
    player.next_cast_at = ctx.timestamp;
    let player_id = player.player_id;
    ctx.db.player().player_id().update(player);
    let mut profile = ctx.db.public_profile().player_id().find(player_id).ok_or("PROFILE_MISSING")?;
    profile.fish_count = u64::from(history);
    ctx.db.public_profile().player_id().update(profile);
    Ok(())
}
