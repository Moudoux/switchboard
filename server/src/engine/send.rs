use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{Value, json};

use crate::graph::{
    AppriseFormat, AppriseTarget, DiscordIcon, DiscordTarget, Header, HttpTarget, MonitorTarget,
    NtfyTarget, Target, is_http_url,
};
use crate::notification::Notification;
use crate::template;

/// What one attempt sent and got back.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub ok: bool,
    /// Worth trying again: network errors, timeouts, 408, 425, 429 and 5xx.
    #[serde(skip)]
    pub retryable: bool,
    pub http_status: Option<u16>,
    pub error: Option<String>,
    pub response: Option<String>,
    pub duration_ms: i64,
    /// From a Retry-After header in seconds.
    #[serde(skip)]
    pub retry_after: Option<Duration>,
    pub request: Option<RenderedRequest>,
}

#[derive(Debug, Serialize)]
pub struct RenderedRequest {
    pub method: String,
    pub url: String,
    #[serde(serialize_with = "redacted_headers")]
    pub headers: Vec<(String, String)>,
    pub body: String,
}

/// The GUI's test shows the request; an Authorization header's credentials aren't repeated there.
fn redacted_headers<S: serde::Serializer>(
    headers: &[(String, String)],
    s: S,
) -> Result<S::Ok, S::Error> {
    let shown: Vec<(&str, String)> = headers
        .iter()
        .map(|(name, value)| {
            if name.eq_ignore_ascii_case("authorization") {
                let scheme = value.split_whitespace().next().unwrap_or("");
                (
                    name.as_str(),
                    format!("{scheme} •••").trim_start().to_string(),
                )
            } else {
                (name.as_str(), value.clone())
            }
        })
        .collect();
    shown.serialize(s)
}

const MAX_RESPONSE: usize = 2_000;

pub fn render(target: &HttpTarget, n: &Value) -> Result<RenderedRequest, String> {
    let url = template::render(&target.url, n)
        .map_err(|e| format!("URL template: {e}"))?
        .trim()
        .to_string();
    let body = template::render(&target.body, n).map_err(|e| format!("body template: {e}"))?;
    Ok(RenderedRequest {
        method: target.method.to_uppercase(),
        url,
        headers: render_headers(&target.headers, n)?,
        body,
    })
}

fn render_headers(headers: &[Header], n: &Value) -> Result<Vec<(String, String)>, String> {
    headers
        .iter()
        .map(|h| {
            let value =
                template::render(&h.value, n).map_err(|e| format!("header {}: {e}", h.name))?;
            Ok((h.name.clone(), value.trim().to_string()))
        })
        .collect()
}

/// The request to an Apprise API server: `/notify/` with the URLs, or `/notify/<key>` with a tag.
pub fn render_apprise(target: &AppriseTarget, n: &Value) -> Result<RenderedRequest, String> {
    let title = template::render(&target.title, n).map_err(|e| format!("title template: {e}"))?;
    let mut body = template::render(&target.body, n).map_err(|e| format!("body template: {e}"))?;
    if body.trim().is_empty() {
        // Apprise needs a body; the title is better than nothing.
        body = title.clone();
    }
    let priority = n["priority"].as_i64().unwrap_or(3);
    let kind = match priority {
        5.. => "failure",
        4 => "warning",
        _ => "info",
    };
    let format = match target.format {
        AppriseFormat::Text => "text",
        AppriseFormat::Markdown => "markdown",
        AppriseFormat::Html => "html",
    };
    let mut payload = json!({
        "title": title.trim(),
        "body": body,
        "type": kind,
        "format": format,
    });
    let base = target.url.trim().trim_end_matches('/');
    let key = target.key.trim();
    let url = if key.is_empty() {
        let urls: Vec<&str> = target
            .urls
            .iter()
            .map(|u| u.trim())
            .filter(|u| !u.is_empty())
            .collect();
        payload["urls"] = json!(urls.join(", "));
        format!("{base}/notify/")
    } else {
        if !target.tag.trim().is_empty() {
            payload["tag"] = json!(target.tag.trim());
        }
        format!("{base}/notify/{key}")
    };
    let mut headers = vec![("Content-Type".to_string(), "application/json".to_string())];
    headers.extend(render_headers(&target.headers, n)?);
    Ok(RenderedRequest {
        method: "POST".into(),
        url,
        headers,
        body: payload.to_string(),
    })
}

/// Discord's embed colours by priority: grey, blue, green, orange, red.
const DISCORD_COLOURS: [u32; 5] = [0x95a5a6, 0x3498db, 0x57f287, 0xe67e22, 0xed4245];

/// A webhook message with one embed. Text is cut to Discord's limits, and links Discord would
/// refuse (anything but http and https) are left out, since they'd fail the whole message.
pub fn render_discord(target: &DiscordTarget, n: &Notification) -> RenderedRequest {
    let priority = n.priority.clamp(1, 5);
    let mut embed = json!({
        "title": cut(n.heading(), 256),
        "color": DISCORD_COLOURS[priority as usize - 1],
        "timestamp": crate::util::rfc3339(n.received_at),
    });
    if let Some(body) = n.body.as_deref().filter(|_| n.title.is_some()) {
        embed["description"] = json!(cut(body, 4096));
    } else if n.title.is_none() {
        // No title: the source's name is the heading and the body is the text.
        embed["description"] = json!(cut(&n.text(), 4096));
    }
    if let Some(url) = n.url.as_deref().filter(|u| is_http_url(u)) {
        embed["url"] = json!(url.trim());
    }
    let mut footer = n.source_name.clone();
    if !n.tags.is_empty() {
        footer = format!("{footer} · {}", n.tags.join(", "));
    }
    embed["footer"] = json!({ "text": cut(&footer, 1000) });

    let mut payload = json!({ "embeds": [] });
    if !target.username.trim().is_empty() {
        payload["username"] = json!(target.username.trim());
    }
    if let Some(icon) = n.icon.as_deref() {
        match target.icon {
            DiscordIcon::Avatar => payload["avatar_url"] = json!(icon),
            DiscordIcon::Thumbnail => embed["thumbnail"] = json!({ "url": icon }),
            DiscordIcon::None => {}
        }
    }
    if target.mention_priority.is_some_and(|p| priority >= p) && !target.mention.trim().is_empty() {
        payload["content"] = json!(target.mention.trim());
    }
    payload["embeds"] = json!([embed]);
    RenderedRequest {
        method: "POST".into(),
        url: target.webhook_url.trim().to_string(),
        headers: vec![("Content-Type".into(), "application/json".into())],
        body: payload.to_string(),
    }
}

/// ntfy's JSON publishing: a POST to the server's root, with the topic in the body. Priorities 1-5
/// mean the same in ntfy. A message over 4096 bytes would arrive as an attachment, so it's cut.
pub fn render_ntfy(target: &NtfyTarget, n: &Notification) -> RenderedRequest {
    let mut message = n.text();
    if message.len() > 4096 {
        let mut end = 4093;
        while !message.is_char_boundary(end) {
            end -= 1;
        }
        message.truncate(end);
        message.push('…');
    }
    let mut payload = json!({
        "topic": target.topic.trim(),
        "title": n.heading(),
        "message": message,
        "priority": n.priority.clamp(1, 5),
    });
    if target.tags && !n.tags.is_empty() {
        payload["tags"] = json!(n.tags);
    }
    if target.markdown {
        payload["markdown"] = json!(true);
    }
    if let Some(url) = n.url.as_deref().filter(|u| is_http_url(u)) {
        payload["click"] = json!(url.trim());
    }
    if let Some(icon) = n.icon.as_deref() {
        payload["icon"] = json!(icon);
    }
    let mut headers = vec![("Content-Type".to_string(), "application/json".to_string())];
    let token = target.token.trim();
    if !token.is_empty() {
        headers.push(("Authorization".into(), format!("Bearer {token}")));
    }
    RenderedRequest {
        method: "POST".into(),
        url: format!("{}/", target.server.trim().trim_end_matches('/')),
        headers,
        body: payload.to_string(),
    }
}

/// The Claude Monitor's colours by priority.
const MONITOR_COLOURS: [&str; 5] = ["grey", "white", "cyan", "orange", "red"];

/// A document for the Claude Monitor's `/display`. The board has little memory, so the text is cut
/// well before it would run off its 320x240 screen anyway.
pub fn render_monitor(target: &MonitorTarget, n: &Notification) -> RenderedRequest {
    let priority = n.priority.clamp(1, 5);
    let mut lines = vec![];
    if n.title.is_some()
        && let Some(body) = n.body.as_deref()
    {
        lines.push(json!(cut(body, 600)));
    } else if n.title.is_none() {
        lines.push(json!(cut(&n.text(), 600)));
    }
    if target.show_source && n.title.is_some() {
        lines.push(json!({ "text": cut(&n.source_name, 60), "size": 1, "color": "grey" }));
    }
    let payload = json!({
        "title": cut(n.heading(), 60),
        "color": MONITOR_COLOURS[priority as usize - 1],
        "size": target.text_size.clamp(1, 4),
        "lines": lines,
    });
    let base = target.url.trim().trim_end_matches('/');
    let base = base.strip_suffix("/display").unwrap_or(base);
    RenderedRequest {
        method: "POST".into(),
        url: format!("{base}/display"),
        headers: vec![("Content-Type".into(), "application/json".into())],
        body: payload.to_string(),
    }
}

/// At most `max` characters, with an ellipsis when cut.
fn cut(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

pub async fn send(client: &reqwest::Client, target: Target<'_>, n: &Notification) -> Outcome {
    let started = Instant::now();
    let rendered = match target {
        Target::Http(t) => render(t, &n.template_value()),
        Target::Apprise(t) => render_apprise(t, &n.template_value()),
        Target::Discord(t) => Ok(render_discord(t, n)),
        Target::Ntfy(t) => Ok(render_ntfy(t, n)),
        Target::ClaudeMonitor(t) => Ok(render_monitor(t, n)),
    };
    let mut outcome = match rendered {
        Ok(request) => execute(client, request, target.timeout_secs(), started).await,
        Err(e) => failed(started, e, false, None),
    };
    if let Target::Apprise(_) = target
        && outcome.http_status == Some(424)
    {
        // Apprise answers 424 when a service it notified failed, which is usually worth retrying.
        outcome.retryable = true;
        outcome.error = Some(
            "HTTP 424: Apprise couldn't notify at least one service, or no URL matched the tag"
                .into(),
        );
    }
    outcome
}

fn failed(
    started: Instant,
    error: String,
    retryable: bool,
    request: Option<RenderedRequest>,
) -> Outcome {
    Outcome {
        ok: false,
        retryable,
        http_status: None,
        error: Some(error),
        response: None,
        duration_ms: started.elapsed().as_millis() as i64,
        retry_after: None,
        request,
    }
}

async fn execute(
    client: &reqwest::Client,
    request: RenderedRequest,
    timeout_secs: u64,
    started: Instant,
) -> Outcome {
    let method = match reqwest::Method::from_bytes(request.method.as_bytes()) {
        Ok(m) => m,
        Err(_) => {
            return failed(
                started,
                format!("bad method {}", request.method),
                false,
                Some(request),
            );
        }
    };
    let mut builder = client
        .request(method, &request.url)
        .timeout(Duration::from_secs(timeout_secs));
    let mut has_content_type = false;
    for (name, value) in &request.headers {
        has_content_type |= name.eq_ignore_ascii_case("content-type");
        builder = builder.header(name, value);
    }
    if !request.body.is_empty() {
        if !has_content_type {
            let json = serde_json::from_str::<serde_json::Value>(&request.body).is_ok();
            builder = builder.header(
                "content-type",
                if json {
                    "application/json"
                } else {
                    "text/plain; charset=utf-8"
                },
            );
        }
        builder = builder.body(request.body.clone());
    }
    let response = match builder.send().await {
        Ok(r) => r,
        Err(e) => {
            let retryable = !e.is_builder();
            return failed(started, describe(&e), retryable, Some(request));
        }
    };
    let status = response.status();
    let retry_after = response
        .headers()
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<f64>().ok())
        .map(|s| Duration::from_secs_f64(s.clamp(0.0, 86_400.0)));
    let text = response.text().await.unwrap_or_default();
    let mut text: String = text.chars().take(MAX_RESPONSE).collect();
    if text.len() == MAX_RESPONSE {
        text.push('…');
    }
    let ok = status.is_success();
    let code = status.as_u16();
    Outcome {
        ok,
        retryable: !ok && (status.is_server_error() || matches!(code, 408 | 425 | 429)),
        http_status: Some(code),
        error: (!ok).then(|| format!("HTTP {status}")),
        response: (!text.is_empty()).then_some(text),
        duration_ms: started.elapsed().as_millis() as i64,
        retry_after,
        request: Some(request),
    }
}

/// A short reason, such as "can't connect: Connection refused (os error 111)". reqwest's own text
/// repeats the URL, which the GUI already shows; the innermost cause is the useful part.
fn describe(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        return "timed out".into();
    }
    let mut cause = e.to_string();
    let mut source = std::error::Error::source(e);
    while let Some(s) = source {
        cause = s.to_string();
        source = s.source();
    }
    if e.is_connect() {
        format!("can't connect: {cause}")
    } else if e.is_redirect() {
        format!("too many redirects: {cause}")
    } else {
        cause
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_apprise_requests() {
        let mut t: AppriseTarget = serde_json::from_value(json!({
            "name": "Phone", "url": "http://apprise:8000/", "urls": ["ntfy://a", " ", "tgram://b/c"], "format": "markdown"
        }))
        .unwrap();
        let n =
            json!({"title": null, "text": "disk full", "priority": 5, "source": {"name": "NAS"}});
        let r = render_apprise(&t, &n).unwrap();
        assert_eq!(r.url, "http://apprise:8000/notify/");
        let body: serde_json::Value = serde_json::from_str(&r.body).unwrap();
        assert_eq!(
            body,
            json!({"urls": "ntfy://a, tgram://b/c", "title": "NAS", "body": "disk full", "type": "failure", "format": "markdown"})
        );

        t.urls.clear();
        t.key = "home".into();
        t.tag = "ops, admins".into();
        let r = render_apprise(&t, &json!({"title": "Hi", "text": "x", "priority": 2})).unwrap();
        assert_eq!(r.url, "http://apprise:8000/notify/home");
        let body: serde_json::Value = serde_json::from_str(&r.body).unwrap();
        assert_eq!(body["tag"], "ops, admins");
        assert_eq!(body["type"], "info");
        assert!(body.get("urls").is_none());
    }

    fn note(title: Option<&str>, body: Option<&str>, priority: i64) -> Notification {
        Notification {
            id: "n".into(),
            source_id: "src".into(),
            source_name: "NAS".into(),
            received_at: 0,
            title: title.map(Into::into),
            body: body.map(Into::into),
            priority,
            tags: vec!["disk".into()],
            url: Some("https://nas.lan/storage".into()),
            icon: Some("https://example.com/nas.png".into()),
            data: json!({}),
        }
    }

    #[test]
    fn renders_discord_messages() {
        let mut t: DiscordTarget = serde_json::from_value(json!({
            "name": "Discord", "webhookUrl": " https://discord.com/api/webhooks/1/abc "
        }))
        .unwrap();
        let r = render_discord(&t, &note(Some("Disk full"), Some("97 %"), 5));
        assert_eq!(r.url, "https://discord.com/api/webhooks/1/abc");
        let body: Value = serde_json::from_str(&r.body).unwrap();
        assert_eq!(
            body,
            json!({
                "username": "Switchboard",
                "avatar_url": "https://example.com/nas.png",
                "content": "@here",
                "embeds": [{
                    "title": "Disk full", "description": "97 %", "url": "https://nas.lan/storage",
                    "color": 0xed4245, "footer": {"text": "NAS · disk"},
                    "timestamp": "1970-01-01T00:00:00.000Z"
                }]
            })
        );

        t.icon = DiscordIcon::Thumbnail;
        t.mention_priority = None;
        t.username = String::new();
        let mut n = note(None, Some(&"x".repeat(5000)), 3);
        n.url = Some("javascript:alert(1)".into());
        let body: Value = serde_json::from_str(&render_discord(&t, &n).body).unwrap();
        let embed = &body["embeds"][0];
        assert_eq!(embed["title"], "NAS");
        assert_eq!(embed["description"].as_str().unwrap().chars().count(), 4096);
        assert_eq!(embed["thumbnail"]["url"], "https://example.com/nas.png");
        assert!(embed.get("url").is_none());
        assert!(body.get("content").is_none() && body.get("username").is_none());
        assert!(body.get("avatar_url").is_none());
    }

    #[test]
    fn renders_ntfy_messages() {
        let mut t: NtfyTarget =
            serde_json::from_value(json!({"name": "Phone", "topic": "alerts"})).unwrap();
        let r = render_ntfy(&t, &note(Some("Disk full"), None, 4));
        assert_eq!(r.url, "https://ntfy.sh/");
        assert_eq!(r.headers.len(), 1);
        let body: Value = serde_json::from_str(&r.body).unwrap();
        assert_eq!(
            body,
            json!({
                "topic": "alerts", "title": "Disk full", "message": "Disk full", "priority": 4,
                "tags": ["disk"], "click": "https://nas.lan/storage", "icon": "https://example.com/nas.png"
            })
        );

        t.server = "https://ntfy.example.com/".into();
        t.token = "tk_secret".into();
        t.tags = false;
        t.markdown = true;
        let r = render_ntfy(&t, &note(None, Some(&"é".repeat(3000)), 3));
        assert_eq!(r.url, "https://ntfy.example.com/");
        assert_eq!(
            r.headers[1],
            ("Authorization".into(), "Bearer tk_secret".into())
        );
        let shown = serde_json::to_value(&r).unwrap();
        assert_eq!(shown["headers"][1], json!(["Authorization", "Bearer •••"]));
        let body: Value = serde_json::from_str(&r.body).unwrap();
        assert!(body["message"].as_str().unwrap().len() <= 4096);
        assert_eq!(body["markdown"], true);
        assert!(body.get("tags").is_none());
    }

    #[test]
    fn renders_monitor_documents() {
        let t: MonitorTarget = serde_json::from_value(
            json!({"name": "Monitor", "url": "http://192.168.1.51/display/"}),
        )
        .unwrap();
        let r = render_monitor(&t, &note(Some("Disk full"), Some("97 %"), 4));
        assert_eq!(r.url, "http://192.168.1.51/display");
        let body: Value = serde_json::from_str(&r.body).unwrap();
        assert_eq!(
            body,
            json!({
                "title": "Disk full", "color": "orange", "size": 2,
                "lines": ["97 %", {"text": "NAS", "size": 1, "color": "grey"}]
            })
        );
        let body: Value =
            serde_json::from_str(&render_monitor(&t, &note(None, Some("hi"), 1)).body).unwrap();
        assert_eq!(body["title"], "NAS");
        assert_eq!(body["lines"], json!(["hi"]));
    }
}
