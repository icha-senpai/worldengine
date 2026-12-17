use crate::limits::{Application, LoginLimits};
use axum::{
    extract::{ConnectInfo, Form, Query, State as ExtractState},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Redirect, Response},
};
use game_client::{Client, Error};
use rand::Rng;
use serde::Deserialize;
use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use url::Url;

pub fn required(name: &str) -> Result<String, Error> {
    std::env::var(name)
        .ok()
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| format!("Set {name} in the service environment").into())
}
pub struct Config {
    client_id: String,
    client_secret: String,
    redirect_uri: String,
    website: String,
    website_origin: String,
    additional_origins: Vec<String>,
    secure_cookie: bool,
    token_url: String,
    user_url: String,
}
impl Config {
    pub fn from_env() -> Result<Self, Error> {
        let website = required("WEBSITE_URL")?;
        let redirect_uri = required("DISCORD_REDIRECT_URI")?;
        let website_url = Url::parse(&website)?;
        let redirect = Url::parse(&redirect_uri)?;
        for url in [&website_url, &redirect] {
            let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
            if url.scheme() != "https" && !(url.scheme() == "http" && loopback) {
                return Err(
                    "OAuth and website URLs require HTTPS, except loopback development".into(),
                );
            }
            if !url.username().is_empty()
                || url.password().is_some()
                || url.query().is_some()
                || url.fragment().is_some()
            {
                return Err(
                    "Use plain website and callback URLs without credentials or query strings"
                        .into(),
                );
            }
        }
        if redirect.path() != "/auth/discord/callback" {
            return Err("DISCORD_REDIRECT_URI must end in /auth/discord/callback".into());
        }
        let additional_origins = parse_additional_origins(
            &std::env::var("ACCOUNT_LINK_ALLOWED_ORIGINS").unwrap_or_default(),
        )?;
        Ok(Self {
            client_id: required("DISCORD_CLIENT_ID")?,
            client_secret: required("DISCORD_CLIENT_SECRET")?,
            redirect_uri,
            website_origin: website_url.origin().ascii_serialization(),
            additional_origins,
            website,
            secure_cookie: redirect.scheme() == "https",
            token_url: "https://discord.com/api/oauth2/token".into(),
            user_url: "https://discord.com/api/v10/users/@me".into(),
        })
    }

    fn return_website(&self, origin: Option<&str>) -> Option<String> {
        let origin = origin?;
        if origin == self.website_origin {
            Some(self.website.clone())
        } else if self
            .additional_origins
            .iter()
            .any(|allowed| allowed == origin)
        {
            Some(format!("{origin}/"))
        } else {
            None
        }
    }
}

fn parse_additional_origins(value: &str) -> Result<Vec<String>, Error> {
    let mut origins = Vec::new();
    for value in value
        .split(',')
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let url = Url::parse(value)?;
        let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        if (url.scheme() != "https" && !(url.scheme() == "http" && loopback))
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.path() != "/"
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err("ACCOUNT_LINK_ALLOWED_ORIGINS must contain plain HTTPS origins, except loopback development".into());
        }
        origins.push(url.origin().ascii_serialization());
    }
    Ok(origins)
}
enum LinkTarget {
    Fishbound { proof: u128 },
    Evergather { proof: String },
}
impl LinkTarget {
    fn application(&self) -> Application {
        match self {
            Self::Fishbound { .. } => Application::Fishbound,
            Self::Evergather { .. } => Application::Evergather,
        }
    }
}

// These calls use scoped linker credentials and return only a boolean. They
// never allocate OAuth sessions or expose the browser's proof in a URL.
async fn validate_challenge(
    http: &reqwest::Client,
    uri: &str,
    database: &str,
    token: &str,
    function: &str,
    body: String,
) -> Result<bool, Error> {
    Ok(http
        .post(format!(
            "{}/v1/database/{database}/call/{function}",
            uri.trim_end_matches('/')
        ))
        .bearer_auth(token)
        .header(header::CONTENT_TYPE, "application/json")
        .body(body)
        .send()
        .await?
        .error_for_status()?
        .json::<bool>()
        .await?)
}

struct Fishbound {
    uri: String,
    database: String,
    token: String,
}
impl Fishbound {
    fn from_env() -> Result<Self, Error> {
        let uri = required("SPACETIMEDB_URI")?;
        let database = required("SPACETIMEDB_DATABASE")?;
        if !database
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        {
            return Err("Invalid Fishbound database name".into());
        }
        if !valid_fishbound_endpoint(&Url::parse(&uri)?, &database) {
            return Err("Fishbound linking requires loopback port 3127, or port 3100 for fishbound-dev-local".into());
        }
        Ok(Self {
            uri,
            database,
            token: game_client::service_token("SPACETIMEDB_LINKER_TOKEN")?,
        })
    }
}

fn valid_fishbound_endpoint(url: &Url, database: &str) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && (url.port() == Some(3127)
            || (url.port() == Some(3100) && database == "fishbound-dev-local"))
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}

struct Evergather {
    website: String,
    origin: String,
    additional_origins: Vec<String>,
    uri: String,
    database: String,
    token: String,
}
impl Evergather {
    fn from_env() -> Result<Option<Self>, Error> {
        let Some(website) = std::env::var("EVERGATHER_WEBSITE_URL")
            .ok()
            .filter(|v| !v.is_empty())
        else {
            return Ok(None);
        };
        let url = Url::parse(&website)?;
        let origin = url.origin().ascii_serialization();
        parse_additional_origins(&origin)?;
        if url.path() != "/evergather"
            || url.query().is_some()
            || url.fragment().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err(
                "EVERGATHER_WEBSITE_URL must end in /evergather without query parameters".into(),
            );
        }
        let uri = required("EVERGATHER_SPACETIMEDB_URI")?;
        let backend = Url::parse(&uri)?;
        if backend.scheme() != "http"
            || backend.host_str() != Some("127.0.0.1")
            || backend.port() != Some(3100)
            || backend.path() != "/"
            || backend.query().is_some()
            || backend.fragment().is_some()
            || !backend.username().is_empty()
            || backend.password().is_some()
        {
            return Err("Evergather linking requires the loopback 3100 database endpoint".into());
        }
        let database = required("EVERGATHER_DATABASE")?;
        if database.is_empty()
            || !database
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        {
            return Err("Invalid Evergather database name".into());
        }
        Ok(Some(Self {
            website,
            origin,
            uri,
            database,
            additional_origins: parse_additional_origins(
                &std::env::var("EVERGATHER_ALLOWED_ORIGINS").unwrap_or_default(),
            )?,
            token: game_client::service_token("EVERGATHER_LINKER_TOKEN")?,
        }))
    }
    fn return_website(&self, origin: Option<&str>) -> Option<String> {
        let origin = origin?;
        if origin == self.origin {
            Some(self.website.clone())
        } else if self
            .additional_origins
            .iter()
            .any(|allowed| allowed == origin)
        {
            Some(format!("{origin}/evergather"))
        } else {
            None
        }
    }
    async fn complete(
        &self,
        http: &reqwest::Client,
        challenge: u64,
        discord_id: &str,
        proof: &str,
    ) -> Result<(), Error> {
        // Identity is verified by Discord above. Only this backend service's
        // scoped principal may complete the browser's private database challenge.
        http.post(format!(
            "{}/v1/database/{}/call/complete_discord_link",
            self.uri.trim_end_matches('/'),
            self.database
        ))
        .bearer_auth(&self.token)
        .json(&serde_json::json!([challenge, discord_id, proof]))
        .send()
        .await?
        .error_for_status()?;
        Ok(())
    }
}
struct Session {
    state: String,
    challenge_id: u64,
    target: LinkTarget,
    expires: Instant,
    website: String,
}
pub struct State {
    config: Config,
    http: reqwest::Client,
    sessions: Mutex<HashMap<String, Session>>,
    limits: Mutex<LoginLimits>,
    fishbound: Fishbound,
    pub game: Arc<Client>,
    evergather: Option<Evergather>,
}
impl State {
    pub fn new(config: Config, game: Arc<Client>) -> Result<Self, Error> {
        Ok(Self {
            config,
            game,
            evergather: Evergather::from_env()?,
            sessions: Mutex::new(HashMap::new()),
            limits: Mutex::new(LoginLimits::default()),
            fishbound: Fishbound::from_env()?,
            http: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(10))
                .build()?,
        })
    }
}
#[derive(Deserialize)]
pub struct Start {
    challenge_id: u64,
    proof: String,
    application: Option<String>,
}
#[derive(Deserialize)]
pub struct Callback {
    state: String,
    code: Option<String>,
}

fn take_session(
    sessions: &mut HashMap<String, Session>,
    cookie: &str,
    state: &str,
) -> Option<Session> {
    if sessions
        .get(cookie)
        .is_some_and(|session| session.state == state && session.expires > Instant::now())
    {
        sessions.remove(cookie)
    } else {
        None
    }
}

fn session_cookie(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::COOKIE)?
        .to_str()
        .ok()?
        .split(';')
        .find_map(|cookie| cookie.trim().strip_prefix("fishbound_oauth="))
}
fn client_address(peer: SocketAddr, headers: &HeaderMap) -> IpAddr {
    if peer.ip().is_loopback() {
        if let Some(ip) = headers
            .get("x-real-ip")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse().ok())
        {
            return ip;
        }
    }
    peer.ip()
}
fn cookie(value: &str, secure: bool, clear: bool) -> HeaderValue {
    HeaderValue::from_str(&format!(
        "fishbound_oauth={value}; Path=/auth/discord; Max-Age={}; HttpOnly; SameSite=Lax{}",
        if clear { 0 } else { 600 },
        if secure { "; Secure" } else { "" }
    ))
    .expect("generated cookie")
}
fn protected(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response.headers_mut().insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    response
}
pub async fn start(
    ExtractState(state): ExtractState<Arc<State>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Form(input): Form<Start>,
) -> Response {
    let origin = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok());
    let (website, target) = match input.application.as_deref().unwrap_or("fishbound") {
        "fishbound" => (
            state.config.return_website(origin),
            input
                .proof
                .parse::<u128>()
                .ok()
                .map(|proof| LinkTarget::Fishbound { proof }),
        ),
        "evergather" => (
            state
                .evergather
                .as_ref()
                .and_then(|e| e.return_website(origin)),
            (input.proof.len() == 64
                && input
                    .proof
                    .bytes()
                    .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)))
            .then(|| LinkTarget::Evergather {
                proof: input.proof.clone(),
            }),
        ),
        _ => (None, None),
    };
    let Some(website) = website else {
        return protected(
            (
                StatusCode::FORBIDDEN,
                "Open account linking from the matching game website.",
            )
                .into_response(),
        );
    };
    let Some(target) = target else {
        return protected((StatusCode::BAD_REQUEST, "Invalid linking challenge.").into_response());
    };
    if input.challenge_id == 0 {
        return protected((StatusCode::BAD_REQUEST, "Invalid linking challenge.").into_response());
    }
    // Only the loopback reverse proxy may supply the address, and it overwrites
    // this header. Arbitrary remote peers cannot choose their rate-limit key.
    let client = client_address(peer, &headers);
    if !state.limits.lock().expect("limits mutex").allow(
        target.application(),
        client,
        Instant::now(),
    ) {
        return protected(
            (
                StatusCode::TOO_MANY_REQUESTS,
                [(header::RETRY_AFTER, "60")],
                "Too many login attempts. Try again in a minute.",
            )
                .into_response(),
        );
    }
    if matches!(&target, LinkTarget::Fishbound { .. }) && !state.game.ready() {
        return protected(
            (
                StatusCode::SERVICE_UNAVAILABLE,
                "Account linking is temporarily unavailable.",
            )
                .into_response(),
        );
    }
    let valid = match &target {
        LinkTarget::Fishbound { proof } => {
            validate_challenge(
                &state.http,
                &state.fishbound.uri,
                &state.fishbound.database,
                &state.fishbound.token,
                "validate_link_challenge",
                format!("[{},{}]", input.challenge_id, proof),
            )
            .await
        }
        LinkTarget::Evergather { proof } => {
            let backend = state
                .evergather
                .as_ref()
                .expect("configured Evergather origin");
            validate_challenge(
                &state.http,
                &backend.uri,
                &backend.database,
                &backend.token,
                "validate_discord_challenge",
                serde_json::to_string(&(input.challenge_id, proof)).expect("challenge JSON"),
            )
            .await
        }
    };
    match valid {
        Ok(true) => {}
        Ok(false) => {
            return protected(
                (
                    StatusCode::BAD_REQUEST,
                    "Invalid or expired linking challenge. Start again from the game.",
                )
                    .into_response(),
            );
        }
        Err(_) => {
            return protected(
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    "Account linking is temporarily unavailable.",
                )
                    .into_response(),
            );
        }
    }
    let session_id = format!("{:032x}", rand::thread_rng().r#gen::<u128>());
    let csrf = format!("{:032x}", rand::thread_rng().r#gen::<u128>());
    {
        let mut sessions = state.sessions.lock().expect("sessions mutex");
        sessions.retain(|_, session| session.expires > Instant::now());
        if let Some(old) = session_cookie(&headers) {
            sessions.remove(old);
        }
        // Repeated starts for the same verified challenge replace its session.
        sessions.retain(|_, session| {
            session.challenge_id != input.challenge_id
                || session.target.application() != target.application()
        });
        if sessions
            .values()
            .filter(|session| session.target.application() == target.application())
            .count()
            >= 512
        {
            return protected(
                (
                    StatusCode::TOO_MANY_REQUESTS,
                    "Account linking is busy. Try again shortly.",
                )
                    .into_response(),
            );
        }
        sessions.insert(
            session_id.clone(),
            Session {
                state: csrf.clone(),
                challenge_id: input.challenge_id,
                target,
                expires: Instant::now() + Duration::from_secs(600),
                website,
            },
        );
    }
    let mut authorize = Url::parse("https://discord.com/oauth2/authorize").expect("Discord URL");
    authorize.query_pairs_mut().extend_pairs([
        ("client_id", state.config.client_id.as_str()),
        ("redirect_uri", &state.config.redirect_uri),
        ("response_type", "code"),
        ("scope", "identify"),
        ("state", &csrf),
        ("prompt", "consent"),
    ]);
    let mut response = Redirect::to(authorize.as_str()).into_response();
    response.headers_mut().insert(
        header::SET_COOKIE,
        cookie(&session_id, state.config.secure_cookie, false),
    );
    protected(response)
}

#[derive(Deserialize)]
struct AccessToken {
    access_token: String,
    token_type: String,
}
#[derive(Deserialize)]
struct DiscordUser {
    id: String,
    avatar: Option<String>,
    discriminator: Option<String>,
}
async fn verified_user(
    http: &reqwest::Client,
    config: &Config,
    code: &str,
) -> Result<DiscordUser, Error> {
    let token: AccessToken = http
        .post(&config.token_url)
        .form(&[
            ("client_id", config.client_id.as_str()),
            ("client_secret", config.client_secret.as_str()),
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", &config.redirect_uri),
        ])
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    if !token.token_type.eq_ignore_ascii_case("bearer") || token.access_token.is_empty() {
        return Err("Unexpected OAuth token type".into());
    }
    let user: DiscordUser = http
        .get(&config.user_url)
        .bearer_auth(&token.access_token)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let id = user.id.parse::<u64>()?;
    if id == 0 {
        return Err("Invalid verified Discord user".into());
    }
    Ok(user)
}
pub async fn callback(
    ExtractState(state): ExtractState<Arc<State>>,
    headers: HeaderMap,
    Query(input): Query<Callback>,
) -> Response {
    let session = {
        let mut sessions = state.sessions.lock().expect("sessions mutex");
        let key = session_cookie(&headers).unwrap_or_default();
        take_session(&mut sessions, key, &input.state)
    };
    let Some(session) = session else {
        return protected(
            (
                StatusCode::FORBIDDEN,
                "Linking session expired or did not match. Start again from Fishbound.",
            )
                .into_response(),
        );
    };
    let mut response = if let Some(code) = input
        .code
        .filter(|code| !code.is_empty() && code.len() <= 2048)
    {
        match verified_user(&state.http, &state.config, &code).await {
            Ok(user) => {
                let linked = match &session.target {
                    LinkTarget::Fishbound { proof } => {
                        state
                            .game
                            .link(
                                session.challenge_id,
                                user.id.parse().expect("verified Discord ID"),
                                *proof,
                            )
                            .await
                    }
                    LinkTarget::Evergather { proof } => match &state.evergather {
                        Some(backend) => {
                            backend
                                .complete(&state.http, session.challenge_id, &user.id, proof)
                                .await
                        }
                        None => Err("Evergather linking is unavailable".into()),
                    },
                };
                match linked {
                    Ok(()) => {
                        if matches!(&session.target, LinkTarget::Fishbound { .. }) {
                            let discriminator = user
                                .discriminator
                                .as_deref()
                                .unwrap_or("0")
                                .parse()
                                .unwrap_or(0);
                            if state
                                .game
                                .sync_portrait(
                                    user.id.parse().expect("verified Discord ID"),
                                    user.avatar,
                                    discriminator,
                                )
                                .await
                                .is_err()
                            {
                                tracing::warn!("Verified Discord portrait could not refresh");
                            }
                        }
                        Redirect::to(&session.website).into_response()
                    }
                    Err(_) => {
                        tracing::warn!("Verified account challenge could not be linked");
                        (StatusCode::CONFLICT, "This account-link request expired or conflicts with an existing account. Return to the game and try again.").into_response()
                    }
                }
            }
            Err(_) => {
                tracing::warn!("Discord OAuth verification failed");
                (
                    StatusCode::BAD_GATEWAY,
                    "Discord login could not be verified. Return to the game and try again.",
                )
                    .into_response()
            }
        }
    } else {
        (
            StatusCode::BAD_REQUEST,
            "Discord login was cancelled. Return to the game to try again.",
        )
            .into_response()
    };
    response.headers_mut().insert(
        header::SET_COOKIE,
        cookie("", state.config.secure_cookie, true),
    );
    protected(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn shared_linker_only_accepts_the_local_fishbound_database() {
        let shared = Url::parse("http://127.0.0.1:3100").unwrap();
        assert!(valid_fishbound_endpoint(&shared, "fishbound-dev-local"));
        assert!(!valid_fishbound_endpoint(&shared, "space-evergather"));
        let isolated = Url::parse("http://127.0.0.1:3127").unwrap();
        assert!(valid_fishbound_endpoint(&isolated, "fishbound-proof-1"));
        for uri in [
            "http://192.0.2.1:3100",
            "https://127.0.0.1:3100",
            "http://127.0.0.1:3100/redirect",
        ] {
            assert!(!valid_fishbound_endpoint(
                &Url::parse(uri).unwrap(),
                "fishbound-dev-local"
            ));
        }
    }

    #[test]
    fn remote_peers_cannot_spoof_the_rate_limit_address() {
        let mut headers = HeaderMap::new();
        headers.insert("x-real-ip", HeaderValue::from_static("192.0.2.2"));
        assert_eq!(
            client_address("198.51.100.1:1234".parse().unwrap(), &headers),
            "198.51.100.1".parse::<IpAddr>().unwrap()
        );
        assert_eq!(
            client_address("127.0.0.1:1234".parse().unwrap(), &headers),
            "192.0.2.2".parse::<IpAddr>().unwrap()
        );
        headers.insert("x-real-ip", HeaderValue::from_static("invalid"));
        assert!(client_address("127.0.0.1:1234".parse().unwrap(), &headers).is_loopback());
    }
    #[tokio::test]
    async fn validation_sends_service_auth_and_exact_proof_and_fails_closed() {
        use axum::{Router, routing::post};
        let app = Router::new().route(
            "/v1/database/proof/call/validate_link_challenge",
            post(|headers: HeaderMap, body: String| async move {
                assert_eq!(
                    headers.get(header::AUTHORIZATION).unwrap(),
                    "Bearer test-token"
                );
                assert_eq!(body, "[17,340282366920938463463374607431768211455]");
                "false"
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let uri = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let http = reqwest::Client::new();
        assert!(
            !validate_challenge(
                &http,
                &uri,
                "proof",
                "test-token",
                "validate_link_challenge",
                format!("[17,{}]", u128::MAX)
            )
            .await
            .unwrap()
        );
        assert!(
            validate_challenge(
                &http,
                &uri,
                "missing",
                "test-token",
                "validate_link_challenge",
                "[]".into()
            )
            .await
            .is_err()
        );
        server.abort();
    }
    #[tokio::test]
    async fn evergather_dispatches_verified_identity_to_its_own_backend() {
        use axum::{Json, Router, routing::post};
        let app = Router::new().route(
            "/v1/database/ever-test/call/complete_discord_link",
            post(
                |headers: HeaderMap, Json(body): Json<serde_json::Value>| async move {
                    assert_eq!(
                        headers.get(header::AUTHORIZATION).unwrap(),
                        "Bearer ever-token"
                    );
                    assert_eq!(body, serde_json::json!([17, "8001", "a".repeat(64)]));
                    StatusCode::OK
                },
            ),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let backend = Evergather {
            website: "https://bitcraft.test/evergather".into(),
            origin: "https://bitcraft.test".into(),
            additional_origins: vec!["https://space.test".into()],
            uri: format!("http://{address}"),
            database: "ever-test".into(),
            token: "ever-token".into(),
        };
        assert_eq!(
            backend
                .return_website(Some("https://space.test"))
                .as_deref(),
            Some("https://space.test/evergather")
        );
        assert_eq!(
            backend
                .return_website(Some("https://bitcraft.test"))
                .as_deref(),
            Some("https://bitcraft.test/evergather")
        );
        for origin in [
            None,
            Some("null"),
            Some("https://fishbound.test"),
            Some("https://space.test.evil.test"),
        ] {
            assert!(backend.return_website(origin).is_none());
        }
        backend
            .complete(&reqwest::Client::new(), 17, "8001", &"a".repeat(64))
            .await
            .unwrap();
        let unavailable = Evergather {
            database: "missing".into(),
            ..backend
        };
        assert!(
            unavailable
                .complete(&reqwest::Client::new(), 17, "8001", &"a".repeat(64))
                .await
                .is_err()
        );
        let mut sessions = HashMap::new();
        sessions.insert(
            "ever-cookie".into(),
            Session {
                state: "csrf".into(),
                challenge_id: 17,
                target: LinkTarget::Evergather {
                    proof: "a".repeat(64),
                },
                expires: Instant::now() + Duration::from_secs(60),
                website: "https://space.test/evergather".into(),
            },
        );
        let session = take_session(&mut sessions, "ever-cookie", "csrf").unwrap();
        assert!(
            matches!(session.target, LinkTarget::Evergather { proof } if proof == "a".repeat(64))
        );
        assert_eq!(session.website, "https://space.test/evergather");
        server.abort();
    }
    #[test]
    fn callbacks_require_matching_cookie_state_and_unexpired_single_use_session() {
        let mut sessions = HashMap::new();
        sessions.insert(
            "cookie".into(),
            Session {
                state: "csrf".into(),
                challenge_id: 1,
                target: LinkTarget::Fishbound { proof: 42 },
                expires: Instant::now() + Duration::from_secs(60),
                website: "https://fishbound.test/".into(),
            },
        );
        assert!(take_session(&mut sessions, "other-cookie", "csrf").is_none());
        assert!(take_session(&mut sessions, "cookie", "wrong-state").is_none());
        let session = take_session(&mut sessions, "cookie", "csrf").unwrap();
        assert_eq!(session.challenge_id, 1);
        assert!(matches!(
            session.target,
            LinkTarget::Fishbound { proof: 42 }
        ));
        assert_eq!(session.website, "https://fishbound.test/");
        assert!(take_session(&mut sessions, "cookie", "csrf").is_none());
        sessions.insert(
            "expired".into(),
            Session {
                state: "csrf".into(),
                challenge_id: 1,
                target: LinkTarget::Fishbound { proof: 42 },
                expires: Instant::now() - Duration::from_secs(1),
                website: "https://fishbound.test/".into(),
            },
        );
        assert!(take_session(&mut sessions, "expired", "csrf").is_none());
    }
    #[test]
    fn cookie_is_http_only_scoped_and_secure_in_production() {
        let value = cookie("abc", true, false).to_str().unwrap().to_owned();
        assert!(value.contains("HttpOnly; SameSite=Lax; Secure"));
        assert!(value.contains("Path=/auth/discord; Max-Age=600"));
        assert!(
            cookie("", true, true)
                .to_str()
                .unwrap()
                .contains("Max-Age=0")
        );
        let mut headers = HeaderMap::new();
        headers.insert(
            header::COOKIE,
            HeaderValue::from_static("other=x; fishbound_oauth=abc; next=y"),
        );
        assert_eq!(session_cookie(&headers), Some("abc"));
    }
    #[tokio::test]
    async fn oauth_exchanges_form_code_then_fetches_authenticated_identity() {
        use axum::{
            Json, Router,
            routing::{get, post},
        };
        let app = Router::new()
            .route(
                "/token",
                post(|Form(form): Form<HashMap<String, String>>| async move {
                    assert_eq!(
                        form.get("grant_type").map(String::as_str),
                        Some("authorization_code")
                    );
                    assert_eq!(form.get("code").map(String::as_str), Some("proof-code"));
                    assert_eq!(
                        form.get("client_secret").map(String::as_str),
                        Some("test-secret")
                    );
                    Json(serde_json::json!({"access_token":"test-access", "token_type":"Bearer"}))
                }),
            )
            .route(
                "/user",
                get(|headers: HeaderMap| async move {
                    assert_eq!(
                        headers.get(header::AUTHORIZATION).unwrap(),
                        "Bearer test-access"
                    );
                    Json(serde_json::json!({"id":"8001", "avatar":"a_1269e74af4df7417b13759eae50c83dc", "discriminator":"0"}))
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let config = Config {
            client_id: "test-client".into(),
            client_secret: "test-secret".into(),
            redirect_uri: "http://localhost/auth/discord/callback".into(),
            website: "http://localhost".into(),
            website_origin: "http://localhost".into(),
            additional_origins: vec!["https://fishbound.test".into()],
            secure_cookie: false,
            token_url: format!("http://{address}/token"),
            user_url: format!("http://{address}/user"),
        };
        assert_eq!(
            config.return_website(Some("http://localhost")).as_deref(),
            Some("http://localhost")
        );
        assert_eq!(
            config
                .return_website(Some("https://fishbound.test"))
                .as_deref(),
            Some("https://fishbound.test/")
        );
        for origin in [
            None,
            Some("null"),
            Some("https://untrusted.test"),
            Some("https://fishbound.test.untrusted.test"),
            Some("https://fishbound.test:8443"),
        ] {
            assert!(config.return_website(origin).is_none());
        }
        let user = verified_user(&reqwest::Client::new(), &config, "proof-code")
            .await
            .unwrap();
        assert_eq!(user.id, "8001");
        assert_eq!(
            user.avatar.as_deref(),
            Some("a_1269e74af4df7417b13759eae50c83dc")
        );
        assert_eq!(user.discriminator.as_deref(), Some("0"));
        server.abort();
    }
    #[test]
    fn additional_origins_are_explicit_plain_origins() {
        assert!(parse_additional_origins("").unwrap().is_empty());
        assert_eq!(
            parse_additional_origins(" https://fishbound.test/, http://127.0.0.1:5174 ").unwrap(),
            vec!["https://fishbound.test", "http://127.0.0.1:5174"]
        );
        for value in [
            "*",
            "http://untrusted.test",
            "https://user@fishbound.test",
            "https://fishbound.test/redirect",
            "https://fishbound.test?redirect=evil",
            "https://fishbound.test#redirect",
        ] {
            assert!(parse_additional_origins(value).is_err(), "{value}");
        }
    }
}
