//! switchboard: one place for all projects to send notifications, which it stores and delivers onward.

mod api;
mod config;
mod db;
mod engine;
mod graph;
mod notification;
mod quiet_hours;
mod state;
mod template;
mod util;

use anyhow::Context;
use tokio::sync::mpsc;
use tracing_subscriber::EnvFilter;

use crate::config::Config;
use crate::state::AppState;

const USAGE: &str = "usage: switchboard [serve | enroll | health]

  serve    run the server (the default)
  enroll   print a one-time link to register a passkey or link single sign-on
  health   check that the server answers (for container health checks)

Settings come from the environment; see the README.";

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let dumpable = make_undumpable();
    tracing_subscriber::fmt()
        .with_ansi(std::io::IsTerminal::is_terminal(&std::io::stdout()))
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "switchboard=info,tower_http=warn".into()),
        )
        .init();
    if let Err(e) = dumpable {
        tracing::warn!("could not mark the process non-dumpable: {e}");
    }
    // aws-lc-rs for every TLS connection: it offers the post-quantum X25519MLKEM768 first.
    rustls::crypto::aws_lc_rs::default_provider()
        .install_default()
        .ok();
    let config = Config::from_env()?;
    match std::env::args().nth(1).as_deref() {
        None | Some("serve") => serve(config).await,
        Some("enroll") => {
            let db = db::connect(&config.db_path).await?;
            api::auth::enroll_command(&db, &config.origin).await
        }
        Some("health") => health(&config.listen).await,
        Some(_) => {
            eprintln!("{USAGE}");
            std::process::exit(2);
        }
    }
}

/// No core dumps of a process holding session tokens and the OIDC client secret, and no reading its
/// memory through /proc or ptrace by other processes of the same user.
#[cfg(target_os = "linux")]
fn make_undumpable() -> std::io::Result<()> {
    // SAFETY: prctl with PR_SET_DUMPABLE takes plain integer arguments and touches no memory.
    let r = unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) };
    if r == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(not(target_os = "linux"))]
fn make_undumpable() -> std::io::Result<()> {
    Ok(())
}

async fn serve(config: Config) -> anyhow::Result<()> {
    let db = db::connect(&config.db_path)
        .await
        .with_context(|| format!("opening {}", config.db_path.display()))?;
    let (version, graph) = db::load_graph(&db).await?;
    let graph = serde_json::from_value(graph).context("the saved graph doesn't parse")?;
    let (route_tx, route_rx) = mpsc::unbounded_channel();
    let listen = config.listen.clone();
    let state = AppState::new(config, db, graph, route_tx)?;

    tokio::spawn(engine::router::run(state.clone(), route_rx));
    tokio::spawn(engine::delivery::run(state.clone()));
    tokio::spawn(engine::cleanup(state.clone()));

    let listener = tokio::net::TcpListener::bind(&listen)
        .await
        .with_context(|| format!("listening on {listen}"))?;
    tracing::info!(
        graph_version = version,
        origin = state.config.origin,
        "listening on {listen}"
    );
    if let Some(oidc) = &state.oidc {
        tracing::info!(
            issuer = oidc.issuer(),
            redirect_uri = format!("{}{}", state.config.origin, api::oidc::CALLBACK_PATH),
            passkey_login = state.config.passkey_login,
            "single sign-on is on"
        );
    }
    axum::serve(listener, api::router(state.clone()))
        .with_graceful_shutdown(async move {
            shutdown().await;
            state.stopping.send_replace(true);
        })
        .await?;
    tracing::info!("stopped");
    Ok(())
}

/// Exits 0 when the server on this machine answers /healthz.
async fn health(listen: &str) -> anyhow::Result<()> {
    let port = listen.rsplit(':').next().unwrap_or("8080");
    let url = format!("http://127.0.0.1:{port}/healthz");
    let response = reqwest::Client::new()
        .get(&url)
        .timeout(std::time::Duration::from_secs(5))
        .send()
        .await?;
    anyhow::ensure!(
        response.status().is_success(),
        "{url}: HTTP {}",
        response.status()
    );
    Ok(())
}

async fn shutdown() {
    let ctrl_c = tokio::signal::ctrl_c();
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .expect("SIGTERM handler");
    tokio::select! {
        _ = ctrl_c => {}
        _ = term.recv() => {}
    }
}
