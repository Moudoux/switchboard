//! AgentMail's daily limit. Every email is counted in `email_sends` before it is sent, so
//! deliveries going out at the same time can't pass the limit together.
//!
//! The limit belongs to the AgentMail account, so targets with the same API key count together, and
//! each recipient is one email. AgentMail doesn't document when its day starts; here it's midnight
//! UTC. If its count is ahead of ours, it refuses the email and `send::explain` makes that final,
//! so the fallback takes over then too.

use super::send::{self, Outcome};
use crate::graph::{AgentMailTarget, Target};
use crate::notification::Notification;
use crate::state::AppState;
use crate::util::{now_ms, sha256_hex};

const DAY_MS: i64 = 86_400_000;

pub fn day(now_ms: i64) -> i64 {
    now_ms.div_euclid(DAY_MS)
}

/// When the count starts over, in Unix milliseconds.
pub fn resets_at(now_ms: i64) -> i64 {
    (day(now_ms) + 1) * DAY_MS
}

pub enum Sent {
    Tried(Outcome),
    /// Nothing was sent, because the target is at its daily limit. Says so for the user.
    AtLimit(String),
}

/// `send::send`, within the target's daily limit when it has one.
pub async fn send(
    state: &AppState,
    target_id: &str,
    target: Target<'_>,
    n: &Notification,
    delivery_id: &str,
) -> sqlx::Result<Sent> {
    let Target::AgentMail(mail) = target else {
        return Ok(Sent::Tried(
            send::send(&state.http, target, n, delivery_id).await,
        ));
    };
    let day = day(now_ms());
    let room = reserve(&state.db, day, target_id, mail, delivery_id).await?;
    if let Room::Full { used, limit } = room {
        return Ok(Sent::AtLimit(format!(
            "not sent: {used} of {limit} emails used today (the count restarts at midnight UTC)"
        )));
    }
    let outcome = send::send(&state.http, target, n, delivery_id).await;
    // Room taken by an earlier attempt stays taken: that one may have been sent.
    if matches!(room, Room::Taken)
        && outcome.unsent
        && let Err(e) = release(&state.db, day, delivery_id).await
    {
        tracing::error!(delivery = delivery_id, "can't uncount an unsent email: {e}");
    }
    state.emit("usage", "");
    Ok(Sent::Tried(outcome))
}

#[derive(Debug, PartialEq, Eq)]
enum Room {
    Taken,
    /// An earlier attempt of this delivery took it today; AgentMail sends the two only once.
    AlreadyTaken,
    Full {
        used: i64,
        limit: i64,
    },
}

async fn reserve(
    db: &sqlx::SqlitePool,
    day: i64,
    target_id: &str,
    mail: &AgentMailTarget,
    delivery_id: &str,
) -> sqlx::Result<Room> {
    let taken: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM email_sends WHERE delivery_id = ? AND day = ?")
            .bind(delivery_id)
            .bind(day)
            .fetch_one(db)
            .await?;
    if taken > 0 {
        return Ok(Room::AlreadyTaken);
    }
    let limit = mail.daily_limit.map_or(i64::MAX, i64::from);
    // One statement, so nothing can be counted between the check and the insert.
    let inserted = sqlx::query(
        "INSERT INTO email_sends (delivery_id, day, target_id, account, emails)
         SELECT ?1, ?2, ?3, ?4, ?5 WHERE ?5 <= ?6 -
           (SELECT COALESCE(SUM(emails), 0) FROM email_sends WHERE day = ?2 AND (target_id = ?3 OR account = ?4))",
    )
    .bind(delivery_id)
    .bind(day)
    .bind(target_id)
    .bind(account(mail))
    .bind(mail.recipients().count() as i64)
    .bind(limit)
    .execute(db)
    .await?
    .rows_affected();
    if inserted > 0 {
        return Ok(Room::Taken);
    }
    let used = used(db, day, target_id, mail).await?;
    Ok(Room::Full { used, limit })
}

async fn release(db: &sqlx::SqlitePool, day: i64, delivery_id: &str) -> sqlx::Result<()> {
    sqlx::query("DELETE FROM email_sends WHERE delivery_id = ? AND day = ?")
        .bind(delivery_id)
        .bind(day)
        .execute(db)
        .await
        .map(|_| ())
}

/// Emails counted against a target's limit on a day: its own, and those of targets sharing its key.
pub async fn used(
    db: &sqlx::SqlitePool,
    day: i64,
    target_id: &str,
    mail: &AgentMailTarget,
) -> sqlx::Result<i64> {
    sqlx::query_scalar(
        "SELECT COALESCE(SUM(emails), 0) FROM email_sends WHERE day = ? AND (target_id = ? OR account = ?)",
    )
    .bind(day)
    .bind(target_id)
    .bind(account(mail))
    .fetch_one(db)
    .await
}

fn account(mail: &AgentMailTarget) -> String {
    sha256_hex(mail.api_key.trim())
}

/// Forgets the days before yesterday.
pub async fn cleanup(db: &sqlx::SqlitePool) -> sqlx::Result<()> {
    sqlx::query("DELETE FROM email_sends WHERE day < ?")
        .bind(day(now_ms()) - 1)
        .execute(db)
        .await
        .map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn mail(key: &str, to: &[&str], limit: serde_json::Value) -> AgentMailTarget {
        serde_json::from_value(json!({
            "name": "Email", "apiKey": key, "inbox": "a@agentmail.to", "to": to, "dailyLimit": limit
        }))
        .unwrap()
    }

    #[tokio::test]
    async fn counts_per_day_account_and_recipient() {
        let path =
            std::env::temp_dir().join(format!("switchboard-quota-{}.db", uuid::Uuid::now_v7()));
        let db = crate::db::connect(&path).await.unwrap();
        let one = mail("am_1", &["a@x.se"], json!(3));
        let two = mail("am_1", &["a@x.se", "b@x.se", " "], json!(3));

        assert_eq!(
            reserve(&db, 1, "one", &one, "d1").await.unwrap(),
            Room::Taken
        );
        // A retry doesn't count again on the same day.
        assert_eq!(
            reserve(&db, 1, "one", &one, "d1").await.unwrap(),
            Room::AlreadyTaken
        );
        // Another target with the same key shares the count, and each recipient is an email.
        assert_eq!(
            reserve(&db, 1, "two", &two, "d2").await.unwrap(),
            Room::Taken
        );
        assert_eq!(used(&db, 1, "one", &one).await.unwrap(), 3);
        let full = Room::Full { used: 3, limit: 3 };
        assert_eq!(reserve(&db, 1, "one", &one, "d3").await.unwrap(), full);
        // A new key doesn't start the target's count over.
        let rotated = mail("am_2", &["a@x.se"], json!(3));
        assert_eq!(used(&db, 1, "one", &rotated).await.unwrap(), 1);
        // Another account, no limit, another day.
        let other = mail("am_3", &["a@x.se"], json!(1));
        assert_eq!(
            reserve(&db, 1, "other", &other, "d4").await.unwrap(),
            Room::Taken
        );
        let unlimited = mail("am_1", &["a@x.se"], json!(null));
        assert_eq!(
            reserve(&db, 1, "one", &unlimited, "d5").await.unwrap(),
            Room::Taken
        );
        assert_eq!(
            reserve(&db, 2, "one", &one, "d1").await.unwrap(),
            Room::Taken
        );
        // What wasn't sent gives its room back.
        release(&db, 2, "d1").await.unwrap();
        assert_eq!(used(&db, 2, "one", &one).await.unwrap(), 0);

        // Many at once don't pass the limit together.
        let busy = mail("am_4", &["a@x.se"], json!(5));
        let tries = (0..20).map(|i| {
            let (db, busy) = (db.clone(), busy.clone());
            async move {
                reserve(&db, 1, "busy", &busy, &format!("busy-{i}"))
                    .await
                    .unwrap()
            }
        });
        let results = futures::future::join_all(tries).await;
        assert_eq!(results.iter().filter(|r| **r == Room::Taken).count(), 5);

        db.close().await;
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
        }
    }

    #[test]
    fn days_are_utc() {
        assert_eq!(day(DAY_MS - 1), 0);
        assert_eq!(resets_at(DAY_MS - 1), DAY_MS);
        assert_eq!(resets_at(DAY_MS), 2 * DAY_MS);
    }
}
