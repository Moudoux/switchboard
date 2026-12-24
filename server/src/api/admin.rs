//! The GUI's API. Every route here needs a session.

use std::collections::HashSet;
use std::convert::Infallible;

use axum::extract::{Path, Query, State};
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use futures::Stream;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio_stream::StreamExt;
use tokio_stream::wrappers::BroadcastStream;

use super::{ApiError, ApiResult};
use crate::engine::{self, quota};
use crate::graph::{Graph, NodeKind, Target};
use crate::notification::{Input, Notification};
use crate::state::AppState;
use crate::util::{now_ms, random_token, sha256_hex};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/graph", get(get_graph))
        .route("/graph", put(put_graph))
        .route("/sources/{id}/token", post(new_token))
        .route("/targets", get(list_targets))
        .route("/email-usage", get(email_usage))
        .route("/notifications", get(list_notifications))
        .route("/notifications/{id}", get(get_notification))
        .route("/notifications/{id}/redeliver", post(redeliver))
        .route("/deliveries/{id}/retry", post(retry_delivery))
        .route("/test", post(test_target))
        .route("/events", get(events))
}

/// The API keys of AgentMail nodes are write-only: the GUI gets `apiKeySet` in place of the key.
fn hide_keys(graph: &mut Value) {
    for node in agentmail_nodes(graph) {
        let data = &mut node["data"];
        let set = data["apiKey"]
            .as_str()
            .is_some_and(|k| !k.trim().is_empty());
        data["apiKey"] = json!("");
        data["apiKeySet"] = json!(set);
    }
}

/// The other way round, on saving: a node sent without its key keeps the one in `stored`.
fn restore_keys(graph: &mut Value, stored: &Value) {
    for node in agentmail_nodes(graph) {
        let id = node["id"].clone();
        let Some(data) = node["data"].as_object_mut() else {
            continue;
        };
        data.remove("apiKeySet");
        let given = data.get("apiKey").and_then(Value::as_str).unwrap_or("");
        if !given.trim().is_empty() {
            continue;
        }
        let kept = stored["nodes"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|n| n["id"] == id && n["type"] == "agentmail")
            .and_then(|n| n["data"]["apiKey"].as_str());
        if let Some(key) = kept {
            data.insert("apiKey".into(), json!(key));
        }
    }
}

fn agentmail_nodes(graph: &mut Value) -> impl Iterator<Item = &mut Value> {
    graph
        .get_mut("nodes")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
        .filter(|n| n["type"] == "agentmail" && n["data"].is_object())
}

async fn get_graph(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    let (version, mut graph) = crate::db::load_graph(&state.db)
        .await
        .map_err(ApiError::internal)?;
    hide_keys(&mut graph);
    let tokens: Vec<(String, String, i64)> =
        sqlx::query_as("SELECT node_id, prefix, created_at FROM source_tokens")
            .fetch_all(&state.db)
            .await?;
    let tokens: serde_json::Map<String, Value> = tokens
        .into_iter()
        .map(|(id, prefix, created)| (id, json!({ "prefix": prefix, "createdAt": created })))
        .collect();
    Ok(Json(
        json!({ "version": version, "graph": graph, "tokens": tokens }),
    ))
}

#[derive(Deserialize)]
struct PutGraph {
    /// The version the GUI started from, so two tabs don't overwrite each other's changes.
    version: i64,
    graph: Value,
}

async fn put_graph(
    State(state): State<AppState>,
    Json(mut req): Json<PutGraph>,
) -> ApiResult<Json<Value>> {
    let mut tx = crate::db::begin_write(&state.db).await?;
    let (current, stored) = crate::db::load_graph(&mut *tx)
        .await
        .map_err(ApiError::internal)?;
    if current != req.version {
        return Err(ApiError::new(
            axum::http::StatusCode::CONFLICT,
            "the graph was changed elsewhere since you opened it; reload to see it",
        ));
    }
    restore_keys(&mut req.graph, &stored);
    let graph: Graph = serde_json::from_value(req.graph.clone())
        .map_err(|e| ApiError::bad_request(format!("the graph doesn't parse: {e}")))?;
    let errors = graph.validate();
    if !errors.is_empty() {
        return Err(ApiError::bad_request("the graph has problems").with_details(errors));
    }
    let version: i64 = sqlx::query_scalar(
        "INSERT INTO graph_versions (created_at, graph) VALUES (?, ?) RETURNING id",
    )
    .bind(now_ms())
    .bind(req.graph.to_string())
    .fetch_one(&mut *tx)
    .await?;
    // A source that was removed loses its token, so a re-added node with the same id doesn't inherit it.
    let sources: HashSet<&str> = graph
        .nodes
        .iter()
        .filter(|n| matches!(n.kind, NodeKind::Source(_)))
        .map(|n| n.id.as_str())
        .collect();
    let token_nodes: Vec<String> = sqlx::query_scalar("SELECT node_id FROM source_tokens")
        .fetch_all(&mut *tx)
        .await?;
    for id in token_nodes
        .iter()
        .filter(|id| !sources.contains(id.as_str()))
    {
        sqlx::query("DELETE FROM source_tokens WHERE node_id = ?")
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    state.set_graph(graph);
    tracing::info!(version, "graph saved");
    Ok(Json(json!({ "version": version })))
}

/// Makes a new token for a source, replacing its old one. The token is shown this once.
async fn new_token(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<Json<Value>> {
    if state.graph().source(&id).is_none() {
        return Err(ApiError::bad_request(
            "save the graph with this source first",
        ));
    }
    let token = random_token("sb_");
    let prefix: String = token.chars().take(10).collect();
    sqlx::query(
        "INSERT INTO source_tokens (node_id, token_hash, prefix, created_at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (node_id) DO UPDATE SET token_hash = ?2, prefix = ?3, created_at = ?4",
    )
    .bind(&id)
    .bind(sha256_hex(&token))
    .bind(&prefix)
    .bind(now_ms())
    .execute(&state.db)
    .await?;
    Ok(Json(json!({ "token": token, "prefix": prefix })))
}

/// Every target in the graph, and every target that has deliveries in the history, for the
/// history's filter. Names are the graph's, or the latest a delivery recorded.
async fn list_targets(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    let graph = state.graph();
    let mut targets: Vec<Value> = graph
        .targets()
        .map(|(id, t)| json!({ "id": id, "name": t.name(), "inGraph": true }))
        .collect();
    let history: Vec<(String, String)> = sqlx::query_as(
        "SELECT target_id, target_name FROM deliveries d
         WHERE created_at = (SELECT MAX(created_at) FROM deliveries e WHERE e.target_id = d.target_id)
         GROUP BY target_id",
    )
    .fetch_all(&state.db)
    .await?;
    for (id, name) in history {
        if graph.target(&id).is_none() {
            targets.push(json!({ "id": id, "name": name, "inGraph": false }));
        }
    }
    Ok(Json(json!(targets)))
}

/// How many emails count against each AgentMail target's limit today, by the target's id.
async fn email_usage(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    let graph = state.graph();
    let now = now_ms();
    let mut sent = serde_json::Map::new();
    for (id, target) in graph.targets() {
        if let Target::AgentMail(mail) = target {
            let used = quota::used(&state.db, quota::day(now), id, mail).await?;
            sent.insert(id.to_string(), json!(used));
        }
    }
    Ok(Json(
        json!({ "sent": sent, "resetsAt": quota::resets_at(now) }),
    ))
}

#[derive(Deserialize)]
struct ListQuery {
    limit: Option<i64>,
    /// `receivedAt` and `id` of the last row of the previous page. Both are needed: several
    /// notifications can arrive in the same millisecond.
    before: Option<i64>,
    #[serde(rename = "beforeId")]
    before_id: Option<String>,
    source: Option<String>,
    /// Only notifications with a delivery to this target; the status counts are then its own.
    target: Option<String>,
    /// delivered, failed, pending, held, skipped, unrouted, duplicate
    status: Option<String>,
    q: Option<String>,
}

/// Delivery counts for each notification `n`. With `for_target`, only the deliveries to the
/// target bound as `?5` count (a fallback that saved one still counts as saving it).
fn summary(for_target: bool) -> String {
    let only = if for_target {
        " AND d.target_id = ?5"
    } else {
        ""
    };
    format!(
        "
    (SELECT COUNT(*) FROM deliveries d WHERE d.notification_id = n.id{only} AND d.status = 'delivered') AS delivered,
    (SELECT COUNT(*) FROM deliveries d WHERE d.notification_id = n.id{only} AND d.status IN ('pending', 'sending')) AS pending,
    (SELECT COUNT(*) FROM deliveries d WHERE d.notification_id = n.id{only} AND d.status IN ('pending', 'sending')
        AND d.attempts > 0) AS retrying,
    (SELECT COUNT(*) FROM deliveries d WHERE d.notification_id = n.id{only} AND d.status = 'pending'
        AND d.attempts = 0 AND d.held_until IS NOT NULL) AS held,
    (SELECT COUNT(*) FROM deliveries d WHERE d.notification_id = n.id{only} AND d.status = 'skipped') AS skipped,
    (SELECT COUNT(*) FROM deliveries d WHERE d.notification_id = n.id{only} AND d.status = 'failed'
        AND NOT EXISTS (SELECT 1 FROM deliveries f WHERE f.parent_id = d.id AND f.status = 'delivered')) AS failed"
    )
}

#[derive(sqlx::FromRow)]
struct Row {
    #[sqlx(flatten)]
    n: Notification,
    status: String,
    #[sqlx(json)]
    notes: Value,
    delivered: i64,
    pending: i64,
    retrying: i64,
    held: i64,
    skipped: i64,
    failed: i64,
}

impl Row {
    fn to_json(&self) -> Value {
        let mut v = serde_json::to_value(&self.n).unwrap_or_default();
        v["routing"] = json!(self.status);
        v["notes"] = self.notes.clone();
        v["deliveries"] = json!({
            "delivered": self.delivered,
            "pending": self.pending,
            "retrying": self.retrying,
            "held": self.held,
            "skipped": self.skipped,
            "failed": self.failed,
        });
        v
    }
}

/// A LIKE pattern for text that contains `text` as it is, with `\` as the escape character.
fn like_pattern(text: &str) -> String {
    let escaped = text
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_");
    format!("%{escaped}%")
}

async fn list_notifications(
    State(state): State<AppState>,
    Query(q): Query<ListQuery>,
) -> ApiResult<Json<Value>> {
    let limit = q.limit.unwrap_or(50).clamp(1, 200);
    let target = q.target.as_deref().filter(|t| !t.is_empty());
    let summary = summary(target.is_some());
    let mut sql = format!(
        "SELECT n.*, {summary} FROM notifications n WHERE (n.received_at < ?1 OR (n.received_at = ?1 AND n.id < ?6))"
    );
    if q.source.is_some() {
        sql.push_str(" AND n.source_id = ?2");
    }
    if q.q.is_some() {
        sql.push_str(" AND (n.title LIKE ?3 ESCAPE '\\' OR n.body LIKE ?3 ESCAPE '\\')");
    }
    if target.is_some() {
        sql.push_str(
            " AND EXISTS (SELECT 1 FROM deliveries t WHERE t.notification_id = n.id AND t.target_id = ?5)",
        );
    }
    let outer = match q.status.as_deref() {
        Some("delivered") => "WHERE delivered > 0 AND pending = 0 AND failed = 0",
        Some("failed") => "WHERE failed > 0",
        Some("pending") => "WHERE pending > held OR status = 'received'",
        Some("held") => "WHERE held > 0",
        Some("skipped") => "WHERE skipped > 0",
        Some("unrouted") => "WHERE status = 'unrouted'",
        Some("duplicate") => "WHERE status = 'duplicate'",
        _ => "",
    };
    let sql = format!("SELECT * FROM ({sql}) {outer} ORDER BY received_at DESC, id DESC LIMIT ?4");
    // `sql` is built from constant strings only; the user's values are bound.
    let rows: Vec<Row> = sqlx::query_as(sqlx::AssertSqlSafe(sql))
        .bind(q.before.unwrap_or(i64::MAX))
        .bind(&q.source)
        .bind(q.q.as_deref().map(like_pattern))
        .bind(limit)
        .bind(target)
        // An empty id matches nothing, so without one the page starts strictly before `before`.
        .bind(q.before_id.as_deref().unwrap_or(""))
        .fetch_all(&state.db)
        .await?;
    Ok(Json(json!(
        rows.iter().map(Row::to_json).collect::<Vec<_>>()
    )))
}

#[derive(sqlx::FromRow, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DeliveryRow {
    id: String,
    target_id: String,
    target_name: String,
    parent_id: Option<String>,
    status: String,
    attempts: i64,
    next_attempt_at: i64,
    held_until: Option<i64>,
    last_error: Option<String>,
    created_at: i64,
    finished_at: Option<i64>,
    #[sqlx(skip)]
    tries: Vec<AttemptRow>,
}

#[derive(sqlx::FromRow, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AttemptRow {
    #[serde(skip)]
    delivery_id: String,
    started_at: i64,
    duration_ms: i64,
    ok: bool,
    http_status: Option<i64>,
    error: Option<String>,
    response: Option<String>,
}

async fn get_notification(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<Json<Value>> {
    let row: Row = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT n.*, {} FROM notifications n WHERE n.id = ?1",
        summary(false)
    )))
    .bind(&id)
    .fetch_optional(&state.db)
    .await?
    .ok_or_else(|| ApiError::not_found("notification"))?;
    let mut deliveries: Vec<DeliveryRow> = sqlx::query_as(
        "SELECT id, target_id, target_name, parent_id, status, attempts, next_attempt_at, held_until, last_error, created_at, finished_at
         FROM deliveries WHERE notification_id = ? ORDER BY created_at",
    )
    .bind(&id)
    .fetch_all(&state.db)
    .await?;
    let attempts: Vec<AttemptRow> = sqlx::query_as(
        "SELECT a.delivery_id, a.started_at, a.duration_ms, a.ok, a.http_status, a.error, a.response
         FROM attempts a JOIN deliveries d ON d.id = a.delivery_id WHERE d.notification_id = ? ORDER BY a.id",
    )
    .bind(&id)
    .fetch_all(&state.db)
    .await?;
    for attempt in attempts {
        if let Some(d) = deliveries.iter_mut().find(|d| d.id == attempt.delivery_id) {
            d.tries.push(attempt);
        }
    }
    let mut v = row.to_json();
    v["deliveryList"] = json!(deliveries);
    Ok(Json(v))
}

/// Routes a notification again through the current graph, as if it had just arrived.
async fn redeliver(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<Json<Value>> {
    let created = engine::router::route(&state, &id, true)
        .await?
        .ok_or_else(|| ApiError::not_found("notification"))?;
    Ok(Json(json!({ "deliveries": created })))
}

/// Tries a finished or skipped delivery's target again now, as a new delivery with fresh retries.
async fn retry_delivery(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<Json<Value>> {
    let row: Option<(String, String)> =
        sqlx::query_as("SELECT notification_id, target_id FROM deliveries WHERE id = ? AND status IN ('failed', 'delivered', 'skipped')")
            .bind(&id)
            .fetch_optional(&state.db)
            .await?;
    let (notification_id, target_id) = row.ok_or_else(|| {
        ApiError::bad_request("only a finished or skipped delivery can be retried")
    })?;
    if state.graph().target(&target_id).is_none() {
        return Err(ApiError::bad_request(
            "that target is no longer in the graph",
        ));
    }
    let mut tx = crate::db::begin_write(&state.db).await?;
    engine::create_deliveries(&state, &mut tx, &notification_id, &[target_id], None, None).await?;
    tx.commit().await?;
    state.wake.notify_one();
    state.emit("delivery", &notification_id);
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct TestRequest {
    /// The node's id, to use its saved API key when the GUI doesn't have it.
    id: Option<String>,
    /// The node type: `http` (the default), `discord`, `ntfy`, `agentmail`, `claude-monitor` or
    /// `apprise`.
    #[serde(default = "default_test_type", rename = "type")]
    kind: String,
    /// The node's data, as in the graph.
    target: Value,
    notification: Option<Input>,
}

fn default_test_type() -> String {
    "http".into()
}

/// Sends one request to a target as configured in the GUI (saved or not), and shows what happened.
async fn test_target(
    State(state): State<AppState>,
    Json(req): Json<TestRequest>,
) -> ApiResult<Json<Value>> {
    let input = req.notification.unwrap_or(Input {
        title: Some("Test notification".into()),
        body: Some("Sent from Switchboard's GUI.".into()),
        priority: Some(3),
        tags: vec!["test".into()],
        url: None,
        icon: None,
        data: Default::default(),
    });
    input.validate().map_err(ApiError::bad_request)?;
    let mut node: NodeKind =
        serde_json::from_value(json!({ "type": req.kind, "data": req.target }))
            .map_err(|e| ApiError::bad_request(format!("the target doesn't parse: {e}")))?;
    if let NodeKind::AgentMail(t) = &mut node
        && t.api_key.trim().is_empty()
    {
        let graph = state.graph();
        match req.id.as_deref().and_then(|id| graph.target(id)) {
            Some(Target::AgentMail(saved)) => t.api_key = saved.api_key.clone(),
            _ => return Err(ApiError::bad_request("enter the AgentMail API key first")),
        }
    }
    let target = node
        .as_target()
        .ok_or_else(|| ApiError::bad_request("only targets can be tested"))?;
    let n = Notification {
        id: "test".into(),
        source_id: "test".into(),
        source_name: "Test".into(),
        received_at: now_ms(),
        title: input.title,
        body: input.body,
        priority: input.priority.unwrap_or(3),
        tags: input.tags,
        url: input.url,
        icon: input.icon.filter(|i| !i.trim().is_empty()),
        data: Value::Object(input.data),
    };
    // Every test is a message of its own.
    let delivery_id = format!("test-{}", uuid::Uuid::now_v7());
    let target_id = req.id.as_deref().unwrap_or("test");
    let outcome = match quota::send(&state, target_id, target, &n, &delivery_id).await? {
        quota::Sent::Tried(outcome) => outcome,
        quota::Sent::AtLimit(why) => return Err(ApiError::bad_request(why)),
    };
    Ok(Json(
        serde_json::to_value(outcome).map_err(ApiError::internal)?,
    ))
}

/// Server-sent events telling the GUI what to refresh.
async fn events(
    State(state): State<AppState>,
) -> Sse<impl Stream<Item = Result<SseEvent, Infallible>>> {
    let stream = BroadcastStream::new(state.events.subscribe()).filter_map(|e| {
        // A lagging client misses some events; it refreshes on the next one anyway.
        let e = e.ok()?;
        Some(Ok(SseEvent::default().json_data(e).unwrap_or_default()))
    });
    let mut stopping = state.stopping.subscribe();
    let stream = futures::StreamExt::take_until(stream, async move {
        let _ = stopping.wait_for(|stopping| *stopping).await;
    });
    Sse::new(stream).keep_alive(KeepAlive::default())
}

#[cfg(test)]
mod tests {
    //! Routing, dedupe, quiet hours and the history's filters, through the real router and
    //! handlers against a scratch database. The delivery worker isn't running, so nothing is sent.

    use super::*;
    use crate::config::Config;

    async fn state(graph: Value) -> (AppState, std::path::PathBuf) {
        rustls::crypto::aws_lc_rs::default_provider()
            .install_default()
            .ok();
        let path =
            std::env::temp_dir().join(format!("switchboard-test-{}.db", uuid::Uuid::now_v7()));
        let db = crate::db::connect(&path).await.unwrap();
        let config = Config {
            listen: String::new(),
            db_path: path.clone(),
            web_dir: Default::default(),
            retention_days: 30,
            concurrency: 1,
            cookie_secure: false,
            origin: "http://localhost:8080".into(),
            passkey_login: true,
            oidc: None,
        };
        let graph: Graph = serde_json::from_value(graph).unwrap();
        assert!(graph.validate().is_empty(), "{:?}", graph.validate());
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        (AppState::new(config, db, graph, tx).unwrap(), path)
    }

    async fn notify(state: &AppState, title: &str, priority: i64) -> String {
        let id = uuid::Uuid::now_v7().to_string();
        sqlx::query(
            "INSERT INTO notifications (id, source_id, source_name, received_at, title, body, priority, tags, url, data, status)
             VALUES (?, 'src', 'Backup', ?, ?, NULL, ?, '[]', NULL, '{}', 'received')",
        )
        .bind(&id)
        .bind(now_ms())
        .bind(title)
        .bind(priority)
        .execute(&state.db)
        .await
        .unwrap();
        engine::router::route(state, &id, false).await.unwrap();
        id
    }

    async fn list(state: &AppState, target: Option<&str>, status: Option<&str>) -> Vec<Value> {
        let q = ListQuery {
            limit: None,
            before: None,
            before_id: None,
            source: None,
            target: target.map(str::to_string),
            status: status.map(str::to_string),
            q: None,
        };
        let Json(v) = list_notifications(State(state.clone()), Query(q))
            .await
            .unwrap_or_else(|_| panic!("listing failed"));
        v.as_array().unwrap().clone()
    }

    fn titles(rows: &[Value]) -> Vec<&str> {
        rows.iter().map(|r| r["title"].as_str().unwrap()).collect()
    }

    #[tokio::test]
    async fn agentmail_keys_are_write_only() {
        let (state, path) = state(json!({"nodes": [], "edges": []})).await;
        let graph = |key: &str, to: &str| {
            json!({"nodes": [{"id": "mail", "type": "agentmail", "position": {"x": 1, "y": 2}, "data": {
                "name": "Email", "apiKey": key, "apiKeySet": true, "inbox": "nas@agentmail.to", "to": [to]
            }}], "edges": []})
        };
        let put = |version: i64, graph: Value| {
            put_graph(State(state.clone()), Json(PutGraph { version, graph }))
        };
        let key = || match state.graph().target("mail") {
            Some(Target::AgentMail(t)) => (t.api_key.clone(), t.to[0].clone()),
            other => panic!("{other:?}"),
        };

        // There is no key to keep yet.
        assert!(put(0, graph("", "a@example.com")).await.is_err());
        assert!(put(0, graph("am_one", "a@example.com")).await.is_ok());
        let Json(shown) = get_graph(State(state.clone()))
            .await
            .unwrap_or_else(|_| panic!("get failed"));
        assert!(!shown.to_string().contains("am_one"), "{shown}");
        assert_eq!(shown["graph"]["nodes"][0]["data"]["apiKeySet"], true);
        assert_eq!(shown["graph"]["nodes"][0]["position"]["x"], 1);

        // Saving what the GUI was given keeps the key, and a new key replaces it.
        assert!(put(1, graph("", "b@example.com")).await.is_ok());
        assert_eq!(key(), ("am_one".into(), "b@example.com".into()));
        let (_, stored) = crate::db::load_graph(&state.db).await.unwrap();
        assert_eq!(stored["nodes"][0]["data"]["apiKey"], "am_one");
        assert!(stored["nodes"][0]["data"].get("apiKeySet").is_none());
        assert!(put(2, graph("am_two", "b@example.com")).await.is_ok());
        assert_eq!(key().0, "am_two");

        // Another node doesn't get it.
        let mut other = graph("", "b@example.com");
        other["nodes"][0]["id"] = json!("mail-2");
        assert!(put(3, other).await.is_err());

        state.db.close().await;
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
        }
    }

    #[tokio::test]
    async fn at_the_daily_limit_the_fallback_takes_over() {
        let (state, path) = state(json!({
            "nodes": [
                {"id": "src", "type": "source", "data": {"name": "Backup"}},
                {"id": "mail", "type": "agentmail", "data": {
                    "name": "Email", "apiKey": "am_x", "inbox": "nas@agentmail.to",
                    "to": ["a@example.com"], "dailyLimit": 7
                }},
                {"id": "phone", "type": "ntfy", "data": {"name": "Phone", "topic": "alerts"}}
            ],
            "edges": [
                {"id": "e1", "source": "src", "target": "mail"},
                {"id": "e2", "source": "mail", "target": "phone", "sourceHandle": "fallback"}
            ]
        }))
        .await;
        sqlx::query("INSERT INTO email_sends VALUES ('earlier', ?, 'mail', 'x', 7)")
            .bind(quota::day(now_ms()))
            .execute(&state.db)
            .await
            .unwrap();
        let Json(usage) = email_usage(State(state.clone())).await.unwrap();
        assert_eq!(usage["sent"], json!({"mail": 7}));
        assert!(usage["resetsAt"].as_i64().unwrap() > now_ms());

        let id = notify(&state, "Disk full", 3).await;
        let delivery: String =
            sqlx::query_scalar("SELECT id FROM deliveries WHERE notification_id = ?")
                .bind(&id)
                .fetch_one(&state.db)
                .await
                .unwrap();
        engine::delivery::attempt_inner(&state, &delivery)
            .await
            .unwrap();

        let Json(n) = get_notification(State(state.clone()), Path(id))
            .await
            .unwrap();
        let [mail, phone] = n["deliveryList"].as_array().unwrap().as_slice() else {
            panic!("{n}");
        };
        assert_eq!(mail["status"], "failed");
        assert_eq!(mail["tries"], json!([]), "nothing was sent");
        assert!(mail["lastError"].as_str().unwrap().contains("7 of 7"));
        assert_eq!(phone["targetId"], "phone");
        assert_eq!(phone["parentId"], json!(delivery));

        // A test from the GUI is an email like any other.
        let test = TestRequest {
            id: Some("mail".into()),
            kind: "agentmail".into(),
            target: json!({"name": "Email", "inbox": "nas@agentmail.to", "to": ["a@example.com"], "dailyLimit": 7}),
            notification: None,
        };
        assert!(test_target(State(state.clone()), Json(test)).await.is_err());

        state.db.close().await;
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
        }
    }

    #[tokio::test]
    async fn dedupe_quiet_hours_and_target_filter() {
        // Quiet all day, every day: `night` holds (priority 5 goes through), `dropper` drops.
        let all_day = |action: &str, min: Value| {
            json!({"enabled": true, "start": "00:00", "end": "00:00", "days": [0,1,2,3,4,5,6],
                   "timezone": "UTC", "action": action, "minPriority": min})
        };
        let (state, path) = state(json!({
            "nodes": [
                {"id": "src", "type": "source", "data": {"name": "Backup"}},
                {"id": "dd", "type": "dedup", "data": {"name": "Once", "key": "{{ n.title }}", "windowSecs": 600}},
                {"id": "phone", "type": "apprise", "data": {"name": "Phone", "url": "http://apprise:8000", "urls": ["ntfy://t"]}},
                {"id": "night", "type": "http", "data": {"name": "Night", "url": "http://x", "quietHours": all_day("hold", json!(5))}},
                {"id": "dropper", "type": "http", "data": {"name": "Dropper", "url": "http://y", "quietHours": all_day("drop", Value::Null)}}
            ],
            "edges": [
                {"id": "e1", "source": "src", "target": "dd"},
                {"id": "e2", "source": "dd", "target": "phone", "sourceHandle": "new"},
                {"id": "e3", "source": "src", "target": "night"},
                {"id": "e4", "source": "src", "target": "dropper"}
            ]
        }))
        .await;

        let first = notify(&state, "Disk full", 3).await;
        let repeat = notify(&state, "Disk full", 3).await;
        notify(&state, "Fire", 5).await;

        let all = list(&state, None, None).await;
        assert_eq!(titles(&all), ["Fire", "Disk full", "Disk full"]);
        // The repeat still reaches the targets outside the dedupe node, so it's routed, with a note.
        assert_eq!(all[1]["id"], json!(repeat));
        assert_eq!(all[1]["routing"], "routed");
        assert_eq!(all[1]["notes"][0]["notificationId"], json!(first));
        assert_eq!(all[2]["deliveries"]["held"], 1);
        assert_eq!(all[2]["deliveries"]["skipped"], 1);
        // Priority 5 isn't held, but nothing gets through the drop.
        assert_eq!(all[0]["deliveries"]["held"], 0);
        assert_eq!(all[0]["deliveries"]["pending"], 2);
        assert_eq!(all[0]["deliveries"]["skipped"], 1);

        // Only a delivery that has been tried counts as retrying.
        assert_eq!(all[0]["deliveries"]["retrying"], 0);
        sqlx::query(
            "UPDATE deliveries SET attempts = 1 WHERE notification_id = ? AND target_id = 'phone'",
        )
        .bind(all[0]["id"].as_str())
        .execute(&state.db)
        .await
        .unwrap();
        let tried = list(&state, None, None).await;
        assert_eq!(tried[0]["deliveries"]["retrying"], 1);

        // Filtering by target, with that target's own counts.
        let phone = list(&state, Some("phone"), None).await;
        assert_eq!(phone.len(), 2, "the repeat never reached the phone");
        assert_eq!(phone[1]["deliveries"]["held"], 0);
        assert_eq!(phone[1]["deliveries"]["pending"], 1);
        assert_eq!(
            titles(&list(&state, Some("night"), Some("held")).await),
            ["Disk full", "Disk full"]
        );
        assert_eq!(
            titles(&list(&state, Some("night"), Some("pending")).await),
            ["Fire"]
        );
        assert_eq!(
            list(&state, Some("dropper"), Some("skipped")).await.len(),
            3
        );
        assert!(
            list(&state, Some("phone"), Some("skipped"))
                .await
                .is_empty()
        );

        let held_until: Option<i64> = sqlx::query_scalar(
            "SELECT held_until FROM deliveries WHERE notification_id = ? AND target_id = 'night'",
        )
        .bind(&first)
        .fetch_one(&state.db)
        .await
        .unwrap();
        assert!(held_until.unwrap() > now_ms());

        // A repeat with only the dedupe node in its way is a duplicate.
        let mut graph = (*state.graph()).clone();
        graph.edges.retain(|e| e.id == "e1" || e.id == "e2");
        state.set_graph(graph);
        let dup = notify(&state, "Disk full", 3).await;
        assert_eq!(
            titles(&list(&state, None, Some("duplicate")).await),
            ["Disk full"]
        );

        // Sending it again by hand ignores dedupe.
        let Json(r) = redeliver(State(state.clone()), Path(dup.clone()))
            .await
            .unwrap_or_else(|_| panic!("redeliver failed"));
        assert_eq!(r["deliveries"], 1);
        assert!(list(&state, None, Some("duplicate")).await.is_empty());

        // The target list has what's in the graph and what's only in the history.
        let Json(targets) = list_targets(State(state.clone()))
            .await
            .unwrap_or_else(|_| panic!("targets failed"));
        let names: Vec<(&str, bool)> = targets
            .as_array()
            .unwrap()
            .iter()
            .map(|t| (t["name"].as_str().unwrap(), t["inGraph"].as_bool().unwrap()))
            .collect();
        assert!(names.contains(&("Phone", true)));
        assert!(names.contains(&("Night", true)));

        let mut graph = (*state.graph()).clone();
        graph.nodes.retain(|n| n.id != "night");
        state.set_graph(graph);
        let Json(targets) = list_targets(State(state.clone()))
            .await
            .unwrap_or_else(|_| panic!("targets failed"));
        assert!(
            targets
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["name"] == "Night" && t["inGraph"] == false)
        );

        // Paging one at a time sees every notification, even when they share a millisecond.
        sqlx::query("UPDATE notifications SET received_at = 1000")
            .execute(&state.db)
            .await
            .unwrap();
        let total = list(&state, None, None).await.len();
        let mut seen = Vec::new();
        let mut cursor: Option<(i64, String)> = None;
        loop {
            let q = ListQuery {
                limit: Some(1),
                before: cursor.as_ref().map(|c| c.0),
                before_id: cursor.as_ref().map(|c| c.1.clone()),
                source: None,
                target: None,
                status: None,
                q: None,
            };
            let Json(page) = list_notifications(State(state.clone()), Query(q))
                .await
                .unwrap_or_else(|_| panic!("listing failed"));
            let Some(row) = page.as_array().unwrap().first() else {
                break;
            };
            let id = row["id"].as_str().unwrap().to_string();
            cursor = Some((row["receivedAt"].as_i64().unwrap(), id.clone()));
            seen.push(id);
        }
        assert_eq!(seen.len(), total);
        assert!(seen.windows(2).all(|w| w[0] > w[1]), "newest first, by id");

        state.db.close().await;
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
        }
    }

    async fn clean_up(state: AppState, path: std::path::PathBuf) {
        state.db.close().await;
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
        }
    }

    /// Source → `first`, which falls back to `second`, and that back to `first`.
    fn fallback_graph() -> Value {
        json!({
            "nodes": [
                {"id": "src", "type": "source", "data": {"name": "Backup"}},
                {"id": "first", "type": "discord", "data": {"name": "First", "webhookUrl": "http://x", "username": "clean"}},
                {"id": "second", "type": "ntfy", "data": {"name": "Second", "topic": "alerts"}}
            ],
            "edges": [
                {"id": "e1", "source": "src", "target": "first"},
                {"id": "e2", "source": "first", "target": "second", "sourceHandle": "fallback"},
                {"id": "e3", "source": "second", "target": "first", "sourceHandle": "fallback"}
            ]
        })
    }

    #[tokio::test]
    async fn a_retry_has_fallbacks_of_its_own() {
        let (state, path) = state(fallback_graph()).await;
        let id = notify(&state, "Disk full", 3).await;
        // Gives up on the newest delivery, as the worker would, and returns how many were made.
        let fall_back = async |to: &str| {
            // Rounds are told apart by the millisecond they started in.
            tokio::time::sleep(std::time::Duration::from_millis(2)).await;
            let parent: String =
                sqlx::query_scalar("SELECT id FROM deliveries ORDER BY id DESC LIMIT 1")
                    .fetch_one(&state.db)
                    .await
                    .unwrap();
            sqlx::query("UPDATE deliveries SET status = 'failed' WHERE id = ?")
                .bind(&parent)
                .execute(&state.db)
                .await
                .unwrap();
            let mut tx = crate::db::begin_write(&state.db).await.unwrap();
            let created = engine::create_deliveries(
                &state,
                &mut tx,
                &id,
                &[to.to_string()],
                Some(&parent),
                Some(3),
            )
            .await
            .unwrap();
            tx.commit().await.unwrap();
            tokio::time::sleep(std::time::Duration::from_millis(2)).await;
            (created, parent)
        };
        let (created, first) = fall_back("second").await;
        assert_eq!(created, 1);
        assert_eq!(fall_back("first").await.0, 0, "they point at each other");

        // "Try again" on one, then "Send again" for all of it: the fallback works each time.
        assert!(
            retry_delivery(State(state.clone()), Path(first))
                .await
                .is_ok()
        );
        assert_eq!(fall_back("second").await.0, 1);
        assert_eq!(fall_back("first").await.0, 0);
        assert!(
            redeliver(State(state.clone()), Path(id.clone()))
                .await
                .is_ok()
        );
        assert_eq!(fall_back("second").await.0, 1);
        assert_eq!(fall_back("first").await.0, 0);
        clean_up(state, path).await;
    }

    #[tokio::test]
    async fn sending_again_to_nobody_changes_nothing() {
        let (state, path) = state(fallback_graph()).await;
        let id = notify(&state, "Disk full", 3).await;
        let mut graph = (*state.graph()).clone();
        graph.edges.clear();
        state.set_graph(graph);
        let Json(r) = redeliver(State(state.clone()), Path(id)).await.unwrap();
        assert_eq!(r["deliveries"], 0);
        assert_eq!(list(&state, None, None).await[0]["routing"], "routed");
        assert!(
            redeliver(State(state.clone()), Path("other".into()))
                .await
                .is_err()
        );
        clean_up(state, path).await;
    }

    #[tokio::test]
    async fn search_takes_wildcards_literally() {
        let (state, path) = state(fallback_graph()).await;
        for title in ["Disk 90% full", "Disk 90 GB full", r"C:\backup_1"] {
            notify(&state, title, 3).await;
        }
        for (q, expected) in [
            ("90%", vec!["Disk 90% full"]),
            ("disk", vec!["Disk 90 GB full", "Disk 90% full"]),
            ("_", vec![r"C:\backup_1"]),
            (r"\", vec![r"C:\backup_1"]),
        ] {
            let query = ListQuery {
                limit: None,
                before: None,
                before_id: None,
                source: None,
                target: None,
                status: None,
                q: Some(q.into()),
            };
            let Json(rows) = list_notifications(State(state.clone()), Query(query))
                .await
                .unwrap();
            assert_eq!(titles(rows.as_array().unwrap()), expected, "{q}");
        }
        clean_up(state, path).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn routing_waits_for_other_writers() {
        let (state, path) = state(fallback_graph()).await;
        // Other connections commit all the time, as the ingest handler does.
        let writers: Vec<_> = (0..3)
            .map(|w| {
                let db = state.db.clone();
                tokio::spawn(async move {
                    for i in 0..200 {
                        crate::db::set_setting(&db, &format!("w{w}"), &i.to_string())
                            .await
                            .unwrap();
                    }
                })
            })
            .collect();
        for i in 0..100 {
            // Panics when routing fails.
            notify(&state, &format!("n{i}"), 3).await;
        }
        for w in writers {
            w.await.unwrap();
        }
        assert_eq!(list(&state, Some("first"), None).await.len(), 50);
        clean_up(state, path).await;
    }

    #[tokio::test]
    async fn event_streams_end_when_the_server_stops() {
        use axum::response::IntoResponse;

        let (state, path) = state(fallback_graph()).await;
        let body = events(State(state.clone()))
            .await
            .into_response()
            .into_body();
        state.emit("routed", "n1");
        state.stopping.send_replace(true);
        let read = axum::body::to_bytes(body, 10_000);
        tokio::time::timeout(std::time::Duration::from_secs(5), read)
            .await
            .expect("the stream ends")
            .unwrap();
        clean_up(state, path).await;
    }
}
