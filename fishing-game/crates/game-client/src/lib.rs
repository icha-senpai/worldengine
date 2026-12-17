//! Shared transport for the bot and OAuth linker. Gameplay remains in the module.
#[allow(dead_code, unused_imports)]
pub mod module_bindings;

use module_bindings::*;
use spacetimedb_sdk::{DbContext, Table};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex as StdMutex},
    time::{Duration, Instant},
};
use tokio::sync::{Mutex, MutexGuard, broadcast, oneshot};

pub type Error = Box<dyn std::error::Error + Send + Sync>;
pub fn service_token(name: &str) -> Result<String, Error> {
    if let Some(value) = std::env::var(name)
        .ok()
        .filter(|value| !value.trim().is_empty())
    {
        return Ok(value);
    }
    let path =
        std::env::var(format!("{name}_FILE")).map_err(|_| format!("Set {name} or {name}_FILE"))?;
    let token = std::fs::read_to_string(path)?.trim().to_owned();
    if token.is_empty() {
        return Err("Service token file is empty".into());
    }
    Ok(token)
}
type Reply = Result<(), String>;

fn send_once(sender: &Arc<StdMutex<Option<oneshot::Sender<Reply>>>>, result: Reply) {
    if let Some(sender) = sender.lock().expect("reply mutex").take() {
        let _ = sender.send(result);
    }
}
async fn receive(receiver: oneshot::Receiver<Reply>) -> Result<(), Error> {
    let started = Instant::now();
    let outcome: Result<(), Error> = async {
        tokio::time::timeout(Duration::from_secs(12), receiver).await???;
        Ok(())
    }
    .await;
    tracing::info!(
        elapsed_ms = started.elapsed().as_millis() as u64,
        success = outcome.is_ok(),
        "Database request timing"
    );
    outcome
}
fn complete<E: std::fmt::Display>(
    sender: oneshot::Sender<Reply>,
) -> impl FnOnce(&ReducerEventContext, Result<Result<(), String>, E>) + Send + 'static {
    move |_, result| {
        let _ = sender.send(result.map_err(|e| e.to_string()).and_then(|r| r));
    }
}

pub struct Client {
    connection: StdMutex<Arc<DbConnection>>,
    uri: String,
    database: String,
    token: String,
    role: ServiceRole,
    // The adapter view selects one player per identity. Serialize selection + read + mutation.
    selection: Mutex<()>,
    known_players: Arc<StdMutex<HashMap<u64, u64>>>,
    achievement_unlocks: broadcast::Sender<AchievementUnlock>,
}

/// A newly committed award, never a row loaded by an initial subscription.
#[derive(Clone, Debug)]
pub struct AchievementUnlock {
    pub key: u128,
    pub player_id: u64,
    pub discord_user_id: Option<u64>,
    pub display_name: String,
    pub achievement_id: u32,
    pub name: String,
    pub description: String,
    pub title: String,
    pub bonus: bool,
}

pub struct Snapshot {
    pub quests: Vec<QuestStatus>,
    pub quest_definitions: Vec<QuestDefinition>,
    pub public_profiles: Vec<PublicProfile>,
    pub portraits: Vec<AnglerPortrait>,
    pub standings: Vec<AnglerStanding>,
    pub statistics: Vec<AnglerStatistics>,
    pub records: Vec<SpeciesRecord>,
    pub achievements: Vec<AchievementDefinition>,
    pub earned_achievements: Vec<EarnedAchievement>,
    pub titles: Vec<AnglerTitle>,
    pub perfect_species: Vec<PerfectSpecies>,
    pub rank_maxima: Vec<RankMaximum>,
    pub baits: Vec<BaitDefinition>,
    pub qualities: Vec<QualityDefinition>,
    pub owned_baits: Vec<BaitStack>,
    pub focus_preferences: Vec<CollectionFocusPreference>,
    pub bait_loadout: Option<BaitLoadout>,
    pub items: Vec<ItemStack>,
    pub cast_pulls: Vec<CastPull>,
    pub cast_equipment: Option<CastEquipmentReceipt>,
    pub gear_instances: Vec<GearInstance>,
    pub gear_instance_names: Vec<GearInstanceName>,
    pub gear_loadout: Option<GearLoadout>,
    pub gear_activity_snapshots: Vec<GearActivitySnapshot>,
    pub player: Player,
    pub inventory: Vec<OwnedSpecimen>,
    pub collection: Vec<PlayerSpeciesProgress>,
    pub species: Vec<SpeciesDefinition>,
    pub biomes: Vec<BiomeDefinition>,
    pub rods: Vec<RodDefinition>,
    pub rod_bonuses: Vec<RodBonuses>,
    pub owned_rods: Vec<OwnedRod>,
    pub licences: Vec<OwnedBiomeLicence>,
    pub listings: Vec<ShopListing>,
    pub config: GameConfig,
    pub receipt: Option<CommandReceipt>,
    pub raid_attempts: Vec<RaidAttempt>,
    pub raid_actions: Vec<RaidActionReceipt>,
    pub raid_grades: Vec<RaidGradeDefinition>,
    pub community_raids: Vec<CommunityRaidEvent>,
    pub raid_badges: Vec<RaidBadge>,
    pub rod_reinforcements: Vec<RodReinforcement>,
    pub raid_statistics: Vec<RaidStatistics>,
}

#[derive(Clone, Copy, Debug)]
pub enum RaidAction {
    Prepare {
        species_id: u32,
        grade: u8,
    },
    PrepareCommunity {
        event_id: u64,
    },
    Deploy {
        attempt_id: u128,
    },
    Cancel {
        attempt_id: u128,
    },
    Claim {
        attempt_id: u128,
    },
    Refine {
        material_id: u8,
        from_grade: u8,
        batches: u32,
    },
    Reinforce {
        rod_id: u32,
        expected_level: u8,
    },
}

impl Client {
    async fn selection_guard(&self) -> Result<MutexGuard<'_, ()>, Error> {
        let started = Instant::now();
        let outcome = tokio::time::timeout(Duration::from_secs(8), self.selection.lock()).await;
        tracing::info!(
            elapsed_ms = started.elapsed().as_millis() as u64,
            success = outcome.is_ok(),
            "Database selection queue timing"
        );
        Ok(outcome?)
    }

    pub async fn connect(
        uri: &str,
        database: &str,
        token: String,
        role: ServiceRole,
    ) -> Result<Self, Error> {
        let known_players = Arc::new(StdMutex::new(HashMap::new()));
        let (achievement_unlocks, _) = broadcast::channel(1024);
        let connection = Self::open_connection(
            uri,
            database,
            token.clone(),
            role,
            known_players.clone(),
            achievement_unlocks.clone(),
        )
        .await?;
        Ok(Self {
            connection: StdMutex::new(Arc::new(connection)),
            uri: uri.into(),
            database: database.into(),
            token,
            role,
            selection: Mutex::new(()),
            known_players,
            achievement_unlocks,
        })
    }

    async fn open_connection(
        uri: &str,
        database: &str,
        token: String,
        role: ServiceRole,
        known_players: Arc<StdMutex<HashMap<u64, u64>>>,
        achievement_unlocks: broadcast::Sender<AchievementUnlock>,
    ) -> Result<DbConnection, Error> {
        let (sender, receiver) = oneshot::channel();
        let sender = Arc::new(StdMutex::new(Some(sender)));
        let connected = sender.clone();
        let errors = sender.clone();
        let connection = DbConnection::builder().with_uri(uri).with_database_name(database).with_token(Some(token))
            .on_connect(move |conn, _, _| {
                let applied = connected.clone();
                let error = connected.clone();
                let mut queries = vec!["SELECT * FROM my_service"];
                if role == ServiceRole::DiscordAdapter {
                    queries.extend(["SELECT * FROM adapter_achievement_deliveries", "SELECT * FROM adapter_raid_deliveries", "SELECT * FROM adapter_haul_work", "SELECT * FROM adapter_haul_status"]);
                    queries.extend(["SELECT * FROM quest_definition", "SELECT * FROM adapter_quests", "SELECT * FROM public_profile", "SELECT * FROM angler_portrait", "SELECT * FROM angler_standing", "SELECT * FROM angler_statistics", "SELECT * FROM species_record", "SELECT * FROM achievement_definition", "SELECT * FROM earned_achievement", "SELECT * FROM perfect_species", "SELECT * FROM rank_maximum", "SELECT * FROM angler_title", "SELECT * FROM adapter_sale_quote"]);
                    queries.extend(["SELECT * FROM bait_definition", "SELECT * FROM quality_definition", "SELECT * FROM adapter_baits", "SELECT * FROM adapter_bait_loadout", "SELECT * FROM adapter_collection_focus", "SELECT * FROM adapter_items", "SELECT * FROM adapter_cast_pulls", "SELECT * FROM adapter_cast_equipment", "SELECT * FROM adapter_upgrade_quote", "SELECT * FROM adapter_player", "SELECT * FROM adapter_receipt", "SELECT * FROM adapter_daily_receipt", "SELECT * FROM adapter_inventory",
                        "SELECT * FROM adapter_rods", "SELECT * FROM adapter_licences", "SELECT * FROM adapter_shop_quote", "SELECT * FROM shop_listing", "SELECT * FROM adapter_collection", "SELECT * FROM species_definition", "SELECT * FROM biome_definition", "SELECT * FROM rod_bonuses", "SELECT * FROM rod_definition", "SELECT * FROM game_config"]);
                    queries.extend(["SELECT * FROM adapter_raid_attempts", "SELECT * FROM adapter_raid_actions", "SELECT * FROM adapter_rod_reinforcements",
                        "SELECT * FROM raid_grade_definition", "SELECT * FROM community_raid_event", "SELECT * FROM raid_badge", "SELECT * FROM raid_statistics"]);
                    queries.extend(["SELECT * FROM adapter_gear_instances", "SELECT * FROM adapter_gear_instance_names",
                        "SELECT * FROM adapter_gear_loadout", "SELECT * FROM adapter_gear_activity_snapshots"]);
                }
                conn.subscription_builder().on_applied(move |ctx| {
                    let authorized = ctx.db.my_service().iter().any(|service| service.active && service.role == role);
                    send_once(&applied, if authorized { Ok(()) } else { Err("Service identity has no active matching role; grant it as deployment owner".into()) });
                }).on_error(move |_, err| send_once(&error, Err(err.to_string()))).subscribe(queries);
            })
            .on_connect_error(move |_, error, _| send_once(&errors, Err(error.to_string())))
            .on_disconnect(|_, error, _| tracing::warn!(?error, "Database connection closed"))
            .build()?;
        if role == ServiceRole::DiscordAdapter {
            let players = known_players.clone();
            connection.db.adapter_player().on_insert(move |_, player| {
                players
                    .lock()
                    .expect("known players mutex")
                    .insert(player.discord_user_id, player.player_id);
            });
            connection
                .db
                .earned_achievement()
                .on_insert(move |ctx, award| {
                    // Reconnection and initial subscriptions load historical rows too.
                    if !matches!(
                        ctx.event,
                        spacetimedb_sdk::Event::Reducer(_) | spacetimedb_sdk::Event::Transaction
                    ) {
                        return;
                    }
                    let Some(definition) = ctx
                        .db
                        .achievement_definition()
                        .iter()
                        .find(|row| row.achievement_id == award.achievement_id)
                    else {
                        return;
                    };
                    let discord_user_id = ctx
                        .db
                        .adapter_player()
                        .iter()
                        .find(|row| row.player_id == award.player_id)
                        .map(|row| row.discord_user_id)
                        .or_else(|| {
                            known_players
                                .lock()
                                .expect("known players mutex")
                                .iter()
                                .find_map(|(user, player)| {
                                    (*player == award.player_id).then_some(*user)
                                })
                        });
                    let display_name = ctx
                        .db
                        .public_profile()
                        .iter()
                        .find(|row| row.player_id == award.player_id)
                        .map_or_else(|| "Angler".into(), |row| row.display_name);
                    let _ = achievement_unlocks.send(AchievementUnlock {
                        key: award.key,
                        player_id: award.player_id,
                        discord_user_id,
                        display_name,
                        achievement_id: definition.achievement_id,
                        name: definition.name,
                        description: definition.description,
                        title: definition.title,
                        bonus: definition.bonus,
                    });
                });
        }
        connection.run_threaded();
        if let Err(error) = receive(receiver).await {
            let _ = connection.disconnect();
            return Err(error);
        }
        Ok(connection)
    }

    fn connection(&self) -> Arc<DbConnection> {
        self.connection.lock().expect("connection mutex").clone()
    }
    pub fn disconnect(&self) {
        let _ = self.connection().disconnect();
    }
    async fn active_connection(&self) -> Result<Arc<DbConnection>, Error> {
        let existing = self.connection();
        if existing.is_active() {
            return Ok(existing);
        }
        let connection = Arc::new(
            Self::open_connection(
                &self.uri,
                &self.database,
                self.token.clone(),
                self.role,
                self.known_players.clone(),
                self.achievement_unlocks.clone(),
            )
            .await?,
        );
        *self.connection.lock().expect("connection mutex") = connection.clone();
        let _ = existing.disconnect();
        Ok(connection)
    }
    pub async fn reconnect(&self) -> Result<(), Error> {
        let _guard = self.selection_guard().await?;
        self.active_connection().await?;
        Ok(())
    }

    pub fn start_reconnect_watch(self: &Arc<Self>) -> tokio::task::JoinHandle<()> {
        let client = self.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(5));
            loop {
                interval.tick().await;
                if !client.connection().is_active() && client.reconnect().await.is_err() {
                    tracing::warn!("Database reconnect unavailable; retrying shortly");
                }
            }
        })
    }

    pub fn ready(&self) -> bool {
        let connection = self.connection();
        connection.is_active()
            && connection
                .db
                .my_service()
                .iter()
                .any(|service| service.active && service.role == self.role)
    }

    pub fn subscribe_achievement_unlocks(&self) -> broadcast::Receiver<AchievementUnlock> {
        self.achievement_unlocks.subscribe()
    }

    pub fn pending_achievement_deliveries(&self) -> Vec<AchievementDelivery> {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_micros() as i64;
        self.connection()
            .db
            .adapter_achievement_deliveries()
            .iter()
            .filter(|row| row.available_at.to_micros_since_unix_epoch() <= now)
            .collect()
    }

    pub fn achievement_delivery_message(
        &self,
        row: &AchievementDelivery,
    ) -> Option<AchievementUnlock> {
        let connection = self.connection();
        let definition = connection
            .db
            .achievement_definition()
            .achievement_id()
            .find(&row.achievement_id)?;
        let display_name = connection
            .db
            .public_profile()
            .player_id()
            .find(&row.player_id)
            .map_or_else(|| "Angler".into(), |profile| profile.display_name);
        Some(AchievementUnlock {
            key: row.key,
            player_id: row.player_id,
            discord_user_id: Some(row.discord_user_id),
            display_name,
            achievement_id: row.achievement_id,
            name: definition.name,
            description: definition.description,
            title: definition.title,
            bonus: definition.bonus,
        })
    }

    pub async fn remember_achievement_route(
        &self,
        discord_user_id: u64,
        channel_id: u64,
    ) -> Result<(), Error> {
        let connection = self.active_connection().await?;
        let (sender, receiver) = oneshot::channel();
        connection.reducers.record_achievement_route_then(
            discord_user_id,
            channel_id,
            complete(sender),
        )?;
        receive(receiver).await
    }

    pub async fn claim_achievement_delivery(
        &self,
        key: u128,
        nonce: u128,
    ) -> Result<Option<AchievementDelivery>, Error> {
        let connection = self.active_connection().await?;
        let (sender, receiver) = oneshot::channel();
        connection
            .reducers
            .claim_achievement_delivery_then(key, nonce, complete(sender))?;
        receive(receiver).await?;
        Ok(connection
            .db
            .adapter_achievement_deliveries()
            .iter()
            .find(|row| row.key == key && row.lease_nonce == nonce))
    }

    pub async fn acknowledge_achievement_delivery(
        &self,
        key: u128,
        nonce: u128,
    ) -> Result<(), Error> {
        let connection = self.active_connection().await?;
        let (sender, receiver) = oneshot::channel();
        connection
            .reducers
            .acknowledge_achievement_delivery_then(key, nonce, complete(sender))?;
        receive(receiver).await
    }

    pub fn pending_raid_deliveries(&self) -> Vec<RaidDelivery> {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_micros() as i64;
        self.connection()
            .db
            .adapter_raid_deliveries()
            .iter()
            .filter(|row| row.available_at.to_micros_since_unix_epoch() <= now)
            .collect()
    }

    pub async fn claim_raid_delivery(
        &self,
        attempt_id: u128,
        nonce: u128,
    ) -> Result<Option<RaidDelivery>, Error> {
        let connection = self.active_connection().await?;
        let (sender, receiver) = oneshot::channel();
        connection
            .reducers
            .claim_raid_delivery_then(attempt_id, nonce, complete(sender))?;
        receive(receiver).await?;
        let identity = connection.try_identity();
        Ok(connection.db.adapter_raid_deliveries().iter().find(|row| {
            row.attempt_id == attempt_id
                && row.lease_nonce == nonce
                && identity == Some(row.lease_owner)
                && row.channel_id != 0
        }))
    }

    pub async fn acknowledge_raid_delivery(
        &self,
        attempt_id: u128,
        nonce: u128,
    ) -> Result<(), Error> {
        let connection = self.active_connection().await?;
        let (sender, receiver) = oneshot::channel();
        connection
            .reducers
            .acknowledge_raid_delivery_then(attempt_id, nonce, complete(sender))?;
        receive(receiver).await
    }

    pub fn known_player_id(&self, discord_user_id: u64) -> Option<u64> {
        self.known_players
            .lock()
            .expect("known players mutex")
            .get(&discord_user_id)
            .copied()
    }

    pub async fn player(
        &self,
        discord_user_id: u64,
        display_name: String,
        interaction_id: u64,
        guild_id: Option<u64>,
        channel_id: u64,
        cast: bool,
    ) -> Result<Snapshot, Error> {
        let _guard = self.selection_guard().await?;
        for attempt in 0..2 {
            let connection = self.active_connection().await?;
            let result = Self::player_once(
                &connection,
                discord_user_id,
                display_name.clone(),
                interaction_id,
                guild_id,
                channel_id,
                cast,
            )
            .await;
            if result.is_ok() || connection.is_active() || attempt == 1 {
                return result;
            }
        }
        unreachable!("bounded transport retry")
    }

    pub async fn start_haul(
        &self,
        discord_user_id: u64,
        display_name: String,
        interaction_id: u64,
        guild_id: Option<u64>,
        channel_id: u64,
        kind: String,
    ) -> Result<HaulTrip, Error> {
        let _guard = self.selection_guard().await?;
        for attempt in 0..2 {
            let connection = self.active_connection().await?;
            let result = async {
                Self::player_once(
                    &connection,
                    discord_user_id,
                    display_name.clone(),
                    interaction_id,
                    guild_id,
                    channel_id,
                    false,
                )
                .await?;
                let (sender, receiver) = oneshot::channel();
                connection.reducers.start_haul_from_discord_then(
                    discord_user_id,
                    interaction_id,
                    guild_id,
                    channel_id,
                    kind.clone(),
                    complete(sender),
                )?;
                receive(receiver).await?;
                connection
                    .db
                    .adapter_haul_status()
                    .iter()
                    .find(|row| row.discord_user_id == discord_user_id && row.kind == kind)
                    .ok_or_else(|| {
                        "Haul status unavailable; retry the command to check your trip".into()
                    })
            }
            .await;
            if result.is_ok() || connection.is_active() || attempt == 1 {
                return result;
            }
        }
        unreachable!("bounded transport retry")
    }

    pub fn pending_hauls(&self) -> Vec<HaulTrip> {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_micros() as i64;
        self.connection()
            .db
            .adapter_haul_work()
            .iter()
            .filter(|row| row.available_at.to_micros_since_unix_epoch() <= now)
            .collect()
    }

    pub async fn finish_haul(&self, interaction_id: u64) -> Result<(), Error> {
        let connection = self.active_connection().await?;
        let (sender, receiver) = oneshot::channel();
        connection
            .reducers
            .finish_haul_from_adapter_then(interaction_id, complete(sender))?;
        receive(receiver).await
    }

    pub async fn claim_haul(
        &self,
        interaction_id: u64,
        nonce: u128,
    ) -> Result<Option<HaulTrip>, Error> {
        let connection = self.active_connection().await?;
        let (sender, receiver) = oneshot::channel();
        connection
            .reducers
            .claim_haul_delivery_then(interaction_id, nonce, complete(sender))?;
        receive(receiver).await?;
        Ok(connection.db.adapter_haul_work().iter().find(|row| {
            row.interaction_id == interaction_id
                && row.status == "ready"
                && row.lease_nonce == nonce
        }))
    }

    pub async fn acknowledge_haul(&self, interaction_id: u64, nonce: u128) -> Result<(), Error> {
        let connection = self.active_connection().await?;
        let (sender, receiver) = oneshot::channel();
        connection.reducers.acknowledge_haul_delivery_then(
            interaction_id,
            nonce,
            complete(sender),
        )?;
        receive(receiver).await
    }

    pub fn haul_species_name(&self, species_id: u32) -> String {
        self.connection()
            .db
            .species_definition()
            .species_id()
            .find(&species_id)
            .map_or_else(|| "Fish".into(), |row| row.name)
    }

    pub async fn daily(
        &self,
        discord_user_id: u64,
        display_name: String,
        interaction_id: u64,
        guild_id: Option<u64>,
        channel_id: u64,
    ) -> Result<DailyReceipt, Error> {
        let _guard = self.selection_guard().await?;
        for attempt in 0..2 {
            let connection = self.active_connection().await?;
            let result = async {
                let snapshot = Self::player_once(
                    &connection,
                    discord_user_id,
                    display_name.clone(),
                    interaction_id,
                    guild_id,
                    channel_id,
                    false,
                )
                .await?;
                let (sender, receiver) = oneshot::channel();
                connection.reducers.daily_from_discord_then(
                    discord_user_id,
                    interaction_id,
                    guild_id,
                    channel_id,
                    complete(sender),
                )?;
                receive(receiver).await?;
                connection
                    .db
                    .adapter_daily_receipt()
                    .iter()
                    .find(|row| {
                        row.interaction_id == interaction_id
                            && row.player_id == snapshot.player.player_id
                    })
                    .ok_or_else(|| {
                        "Delivery status unavailable; retry with the same interaction ID".into()
                    })
            }
            .await;
            if result.is_ok() || connection.is_active() || attempt == 1 {
                return result;
            }
        }
        unreachable!("bounded transport retry")
    }

    /// Serialized per-account quote/commit; waiting for Discord buttons never holds selection.
    pub async fn shop_action(
        &self,
        discord_user_id: u64,
        display_name: String,
        interaction_id: u64,
        listing_id: Option<u32>,
        nonce: Option<u128>,
    ) -> Result<ShopQuote, Error> {
        let _guard = self.selection_guard().await?;
        for attempt in 0..2 {
            let connection = self.active_connection().await?;
            let result = async {
                Self::player_once(
                    &connection,
                    discord_user_id,
                    display_name.clone(),
                    interaction_id,
                    None,
                    1,
                    false,
                )
                .await?;
                let (sender, receiver) = oneshot::channel();
                if let Some(listing_id) = listing_id {
                    connection.reducers.prepare_shop_from_discord_then(
                        discord_user_id,
                        interaction_id,
                        listing_id,
                        complete(sender),
                    )?;
                } else if let Some(nonce) = nonce {
                    connection.reducers.commit_shop_from_discord_then(
                        discord_user_id,
                        interaction_id,
                        nonce,
                        complete(sender),
                    )?;
                } else {
                    return Err("Missing shop intent".into());
                }
                receive(receiver).await?;
                connection
                    .db
                    .adapter_shop_quote()
                    .iter()
                    .next()
                    .ok_or_else(|| "Shop confirmation unavailable".into())
            }
            .await;
            if result.is_ok() || connection.is_active() || attempt == 1 {
                return result;
            }
        }
        unreachable!("bounded transport retry")
    }

    pub async fn sale_action(
        &self,
        discord_user_id: u64,
        display_name: String,
        interaction_id: u64,
        catch_ids: Option<Vec<u64>>,
        nonce: Option<u128>,
    ) -> Result<SaleQuote, Error> {
        let _guard = self.selection_guard().await?;
        for attempt in 0..2 {
            let connection = self.active_connection().await?;
            let result = async {
                Self::player_once(
                    &connection,
                    discord_user_id,
                    display_name.clone(),
                    interaction_id,
                    None,
                    1,
                    false,
                )
                .await?;
                let (sender, receiver) = oneshot::channel();
                if let Some(ids) = &catch_ids {
                    connection.reducers.prepare_sale_from_discord_then(
                        discord_user_id,
                        interaction_id,
                        ids.clone(),
                        complete(sender),
                    )?;
                } else if let Some(nonce) = nonce {
                    connection.reducers.commit_sale_from_discord_then(
                        discord_user_id,
                        interaction_id,
                        nonce,
                        complete(sender),
                    )?;
                } else {
                    return Err("Missing sale intent".into());
                }
                receive(receiver).await?;
                connection
                    .db
                    .adapter_sale_quote()
                    .iter()
                    .next()
                    .ok_or_else(|| "Sale confirmation unavailable".into())
            }
            .await;
            if result.is_ok() || connection.is_active() || attempt == 1 {
                return result;
            }
        }
        unreachable!("bounded transport retry")
    }

    pub async fn change_loadout(
        &self,
        discord_user_id: u64,
        display_name: String,
        interaction_id: u64,
        biome_id: Option<u32>,
        rod_id: Option<u32>,
    ) -> Result<Snapshot, Error> {
        let _guard = self.selection_guard().await?;
        let connection = self.active_connection().await?;
        Self::player_once(
            &connection,
            discord_user_id,
            display_name.clone(),
            interaction_id,
            None,
            1,
            false,
        )
        .await?;
        let (sender, receiver) = oneshot::channel();
        connection.reducers.change_loadout_from_discord_then(
            discord_user_id,
            interaction_id,
            biome_id,
            rod_id,
            complete(sender),
        )?;
        receive(receiver).await?;
        Self::player_once(
            &connection,
            discord_user_id,
            display_name,
            interaction_id,
            None,
            1,
            false,
        )
        .await
    }

    pub async fn equip_bait(
        &self,
        discord_user_id: u64,
        display_name: String,
        interaction_id: u64,
        bait_id: u32,
    ) -> Result<Snapshot, Error> {
        self.set_bait_slot(discord_user_id, display_name, interaction_id, bait_id, 1)
            .await
    }

    pub async fn set_bait_slot(
        &self,
        discord_user_id: u64,
        display_name: String,
        interaction_id: u64,
        bait_id: u32,
        slot: u8,
    ) -> Result<Snapshot, Error> {
        let _guard = self.selection_guard().await?;
        let connection = self.active_connection().await?;
        Self::player_once(
            &connection,
            discord_user_id,
            display_name.clone(),
            interaction_id,
            None,
            1,
            false,
        )
        .await?;
        let (sender, receiver) = oneshot::channel();
        connection.reducers.set_bait_slot_from_discord_then(
            discord_user_id,
            interaction_id,
            bait_id,
            slot,
            complete(sender),
        )?;
        receive(receiver).await?;
        Self::player_once(
            &connection,
            discord_user_id,
            display_name,
            interaction_id,
            None,
            1,
            false,
        )
        .await
    }

    pub async fn claim_quest(
        &self,
        discord_user_id: u64,
        display_name: String,
        interaction_id: u64,
        quest_id: u32,
        bait_id: u32,
        catch_id: Option<u64>,
        expected_week: i64,
        expected_cycle: u64,
    ) -> Result<Snapshot, Error> {
        let _guard = self.selection_guard().await?;
        let connection = self.active_connection().await?;
        Self::player_once(
            &connection,
            discord_user_id,
            display_name.clone(),
            interaction_id,
            None,
            1,
            false,
        )
        .await?;
        let (sender, receiver) = oneshot::channel();
        connection.reducers.claim_quest_from_discord_then(
            discord_user_id,
            interaction_id,
            quest_id,
            bait_id,
            catch_id,
            expected_week,
            expected_cycle,
            complete(sender),
        )?;
        receive(receiver).await?;
        Self::player_once(
            &connection,
            discord_user_id,
            display_name,
            interaction_id,
            None,
            1,
            false,
        )
        .await
    }

    pub async fn raid_action(
        &self,
        discord_user_id: u64,
        display_name: String,
        interaction_id: u64,
        action: RaidAction,
    ) -> Result<Snapshot, Error> {
        let _guard = self.selection_guard().await?;
        for retry in 0..2 {
            let connection = self.active_connection().await?;
            let result = async {
                Self::player_once(
                    &connection,
                    discord_user_id,
                    display_name.clone(),
                    interaction_id,
                    None,
                    1,
                    false,
                )
                .await?;
                let (sender, receiver) = oneshot::channel();
                match action {
                    RaidAction::Prepare { species_id, grade } => {
                        connection.reducers.prepare_raid_from_discord_then(
                            discord_user_id,
                            interaction_id,
                            species_id,
                            grade,
                            complete(sender),
                        )?;
                    }
                    RaidAction::PrepareCommunity { event_id } => {
                        connection
                            .reducers
                            .prepare_community_raid_from_discord_then(
                                discord_user_id,
                                interaction_id,
                                event_id,
                                complete(sender),
                            )?;
                    }
                    RaidAction::Deploy { attempt_id } => {
                        connection.reducers.deploy_raid_from_discord_then(
                            discord_user_id,
                            interaction_id,
                            attempt_id,
                            complete(sender),
                        )?;
                    }
                    RaidAction::Cancel { attempt_id } => {
                        connection.reducers.cancel_raid_from_discord_then(
                            discord_user_id,
                            interaction_id,
                            attempt_id,
                            complete(sender),
                        )?;
                    }
                    RaidAction::Claim { attempt_id } => {
                        connection.reducers.claim_raid_from_discord_then(
                            discord_user_id,
                            interaction_id,
                            attempt_id,
                            complete(sender),
                        )?;
                    }
                    RaidAction::Refine {
                        material_id,
                        from_grade,
                        batches,
                    } => {
                        connection.reducers.refine_raid_material_from_discord_then(
                            discord_user_id,
                            interaction_id,
                            material_id,
                            from_grade,
                            batches,
                            complete(sender),
                        )?;
                    }
                    RaidAction::Reinforce {
                        rod_id,
                        expected_level,
                    } => {
                        connection.reducers.reinforce_rod_from_discord_then(
                            discord_user_id,
                            interaction_id,
                            rod_id,
                            expected_level,
                            complete(sender),
                        )?;
                    }
                }
                receive(receiver).await?;
                Self::player_once(
                    &connection,
                    discord_user_id,
                    display_name.clone(),
                    interaction_id,
                    None,
                    1,
                    false,
                )
                .await
            }
            .await;
            if result.is_ok() || connection.is_active() || retry == 1 {
                return result;
            }
        }
        unreachable!("bounded raid-action retry reuses its interaction ID")
    }

    pub async fn set_collection_focus(
        &self,
        discord_user_id: u64,
        display_name: String,
        interaction_id: u64,
        biome_id: Option<u32>,
        enabled: bool,
    ) -> Result<Snapshot, Error> {
        let _guard = self.selection_guard().await?;
        let connection = self.active_connection().await?;
        let selected = Self::player_once(
            &connection,
            discord_user_id,
            display_name.clone(),
            interaction_id,
            None,
            1,
            false,
        )
        .await?;
        let (sender, receiver) = oneshot::channel();
        connection.reducers.set_collection_focus_from_discord_then(
            discord_user_id,
            interaction_id,
            biome_id.unwrap_or(selected.player.selected_biome_id),
            enabled,
            complete(sender),
        )?;
        receive(receiver).await?;
        Self::player_once(
            &connection,
            discord_user_id,
            display_name,
            interaction_id,
            None,
            1,
            false,
        )
        .await
    }

    pub async fn upgrade_action(
        &self,
        discord_user_id: u64,
        display_name: String,
        interaction_id: u64,
        rod_id: Option<u32>,
        nonce: Option<u128>,
    ) -> Result<UpgradeQuote, Error> {
        let _guard = self.selection_guard().await?;
        for attempt in 0..2 {
            let connection = self.active_connection().await?;
            let result = async {
                Self::player_once(
                    &connection,
                    discord_user_id,
                    display_name.clone(),
                    interaction_id,
                    None,
                    1,
                    false,
                )
                .await?;
                let (sender, receiver) = oneshot::channel();
                if let Some(rod_id) = rod_id {
                    connection.reducers.prepare_upgrade_from_discord_then(
                        discord_user_id,
                        interaction_id,
                        rod_id,
                        complete(sender),
                    )?;
                } else if let Some(nonce) = nonce {
                    connection.reducers.commit_upgrade_from_discord_then(
                        discord_user_id,
                        interaction_id,
                        nonce,
                        complete(sender),
                    )?;
                } else {
                    return Err("Missing upgrade intent".into());
                }
                receive(receiver).await?;
                connection
                    .db
                    .adapter_upgrade_quote()
                    .iter()
                    .next()
                    .ok_or_else(|| "Upgrade confirmation unavailable".into())
            }
            .await;
            if result.is_ok() || connection.is_active() || attempt == 1 {
                return result;
            }
        }
        unreachable!("bounded transport retry")
    }

    async fn player_once(
        connection: &DbConnection,
        discord_user_id: u64,
        display_name: String,
        interaction_id: u64,
        guild_id: Option<u64>,
        channel_id: u64,
        cast: bool,
    ) -> Result<Snapshot, Error> {
        let (sender, receiver) = oneshot::channel();
        connection.reducers.select_discord_player_then(
            discord_user_id,
            display_name,
            interaction_id,
            complete(sender),
        )?;
        receive(receiver).await?;
        // Replaying a retained receipt after reconnect retrieves the committed outcome.
        if cast {
            let (sender, receiver) = oneshot::channel();
            connection.reducers.fish_from_discord_then(
                discord_user_id,
                interaction_id,
                guild_id,
                channel_id,
                complete(sender),
            )?;
            receive(receiver).await?;
        }
        let player = connection
            .db
            .adapter_player()
            .iter()
            .find(|row| row.discord_user_id == discord_user_id)
            .ok_or("Player view unavailable")?;
        let selected_player_id = player.player_id;
        let receipt =
            connection.db.adapter_receipt().iter().find(|row| {
                row.interaction_id == interaction_id && row.player_id == player.player_id
            });
        if cast && receipt.is_none() {
            return Err("Cast status unavailable; retry with the same interaction ID".into());
        }
        Ok(Snapshot {
            quests: connection.db.adapter_quests().iter().collect(),
            quest_definitions: connection.db.quest_definition().iter().collect(),
            public_profiles: connection.db.public_profile().iter().collect(),
            portraits: connection.db.angler_portrait().iter().collect(),
            standings: connection.db.angler_standing().iter().collect(),
            statistics: connection.db.angler_statistics().iter().collect(),
            records: connection.db.species_record().iter().collect(),
            achievements: connection.db.achievement_definition().iter().collect(),
            earned_achievements: connection.db.earned_achievement().iter().collect(),
            titles: connection.db.angler_title().iter().collect(),
            perfect_species: connection.db.perfect_species().iter().collect(),
            rank_maxima: connection.db.rank_maximum().iter().collect(),
            baits: connection.db.bait_definition().iter().collect(),
            qualities: connection.db.quality_definition().iter().collect(),
            owned_baits: connection.db.adapter_baits().iter().collect(),
            bait_loadout: connection.db.adapter_bait_loadout().iter().next(),
            focus_preferences: connection.db.adapter_collection_focus().iter().collect(),
            items: connection.db.adapter_items().iter().collect(),
            cast_pulls: connection.db.adapter_cast_pulls().iter().collect(),
            cast_equipment: connection.db.adapter_cast_equipment().iter().find(|row| {
                row.player_id == selected_player_id && row.interaction_id == interaction_id
            }),
            gear_instances: connection
                .db
                .adapter_gear_instances()
                .iter()
                .filter(|row| row.player_id == selected_player_id)
                .collect(),
            gear_instance_names: connection
                .db
                .adapter_gear_instance_names()
                .iter()
                .filter(|row| row.player_id == selected_player_id)
                .collect(),
            gear_loadout: connection
                .db
                .adapter_gear_loadout()
                .iter()
                .find(|row| row.player_id == selected_player_id),
            gear_activity_snapshots: connection
                .db
                .adapter_gear_activity_snapshots()
                .iter()
                .filter(|row| row.player_id == selected_player_id)
                .collect(),
            player,
            receipt,
            inventory: connection.db.adapter_inventory().iter().collect(),
            collection: connection.db.adapter_collection().iter().collect(),
            species: connection.db.species_definition().iter().collect(),
            biomes: connection.db.biome_definition().iter().collect(),
            rods: connection.db.rod_definition().iter().collect(),
            rod_bonuses: connection.db.rod_bonuses().iter().collect(),
            owned_rods: connection.db.adapter_rods().iter().collect(),
            licences: connection.db.adapter_licences().iter().collect(),
            listings: connection.db.shop_listing().iter().collect(),
            config: connection
                .db
                .game_config()
                .iter()
                .max_by_key(|row| row.version)
                .ok_or("Rules unavailable")?,
            raid_attempts: connection.db.adapter_raid_attempts().iter().collect(),
            raid_actions: connection.db.adapter_raid_actions().iter().collect(),
            raid_grades: connection.db.raid_grade_definition().iter().collect(),
            community_raids: connection.db.community_raid_event().iter().collect(),
            raid_badges: connection
                .db
                .raid_badge()
                .iter()
                .filter(|row| row.player_id == selected_player_id)
                .collect(),
            rod_reinforcements: connection.db.adapter_rod_reinforcements().iter().collect(),
            raid_statistics: connection
                .db
                .raid_statistics()
                .iter()
                .filter(|row| row.player_id == selected_player_id)
                .collect(),
        })
    }

    pub async fn sync_portrait(
        &self,
        discord_user_id: u64,
        avatar_hash: Option<String>,
        discriminator: u16,
    ) -> Result<(), Error> {
        let _guard = self.selection_guard().await?;
        let connection = self.active_connection().await?;
        let (sender, receiver) = oneshot::channel();
        connection.reducers.sync_discord_portrait_then(
            discord_user_id,
            avatar_hash,
            discriminator,
            complete(sender),
        )?;
        receive(receiver).await
    }

    pub async fn link(
        &self,
        challenge_id: u64,
        discord_user_id: u64,
        proof: u128,
    ) -> Result<(), Error> {
        let _guard = self.selection_guard().await?;
        for attempt in 0..2 {
            let connection = self.active_connection().await?;
            let result = async {
                let (sender, receiver) = oneshot::channel();
                connection.reducers.complete_account_link_then(
                    challenge_id,
                    discord_user_id,
                    proof,
                    complete(sender),
                )?;
                receive(receiver).await
            }
            .await;
            if result.is_ok() || connection.is_active() || attempt == 1 {
                return result;
            }
        }
        unreachable!("bounded transport retry")
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        self.disconnect();
    }
}
