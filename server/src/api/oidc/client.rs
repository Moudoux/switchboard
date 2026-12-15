//! The OpenID Connect client: discovery, the authorization URL, the code exchange and the ID
//! token's checks. Written by hand on reqwest and `jsonwebtoken` (as in CashPulse and Ferrofluid),
//! because the `openidconnect` crate needs an `rsa` with a known timing weakness and `chrono`.
//! `jsonwebtoken` uses aws-lc-rs, like rustls, and only verifies here.

use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use jsonwebtoken::jwk::{AlgorithmParameters, EllipticCurve, Jwk, KeyAlgorithm, PublicKeyUse};
use jsonwebtoken::{Algorithm, AlgorithmFamily, DecodingKey, Validation, decode, decode_header};
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use sha2::{Digest, Sha256, Sha384, Sha512};
use url::{Url, form_urlencoded};

use super::same;
use crate::config::OidcConfig;

/// How long the discovery document and the provider's keys are used before fetching them again.
const METADATA_TTL: Duration = Duration::from_secs(600);
const MAX_RESPONSE_BYTES: usize = 1024 * 1024;
/// A token signed with a key that isn't known fetches the provider's keys again, as it may have
/// rotated them, but no more often than this.
const KEY_REFRESH_AFTER: Duration = Duration::from_secs(60);
/// How far the provider's clock may be ahead of this one, for `iat` and `nbf`. `exp` gets none.
const CLOCK_SKEW_SECS: f64 = 60.0;

/// The signature algorithms an ID token may use, whatever the token or the provider says. `none`
/// is never one. HMAC is keyed with the client secret only (OpenID Connect Core 10.1).
const ALLOWED_ALGORITHMS: &[Algorithm] = &[
    Algorithm::RS256,
    Algorithm::RS384,
    Algorithm::RS512,
    Algorithm::PS256,
    Algorithm::PS384,
    Algorithm::PS512,
    Algorithm::ES256,
    Algorithm::ES384,
    Algorithm::EdDSA,
    Algorithm::HS256,
    Algorithm::HS384,
    Algorithm::HS512,
];

/// The parts of the discovery document that are used.
#[derive(Debug, Clone, Deserialize)]
struct Discovery {
    issuer: String,
    authorization_endpoint: Url,
    token_endpoint: Url,
    jwks_uri: Url,
    /// Names, as a provider may list algorithms that aren't supported here.
    #[serde(default = "default_algorithms")]
    id_token_signing_alg_values_supported: Vec<String>,
}

/// What OpenID Connect uses unless something else was agreed on.
fn default_algorithms() -> Vec<String> {
    vec!["RS256".into()]
}

/// The provider's discovery document and keys.
struct Provider {
    discovery: Discovery,
    keys: Vec<Jwk>,
    /// When the keys were fetched.
    keys_at: Instant,
}

/// The ID token's claims that are used. `iss`, `aud` and `exp` are checked by `jsonwebtoken` too.
#[derive(Debug, Deserialize)]
pub struct Claims {
    pub iss: String,
    pub sub: String,
    aud: Audience,
    /// Seconds since the epoch; JSON numbers, which may have a fraction.
    iat: Option<f64>,
    nbf: Option<f64>,
    nonce: Option<String>,
    at_hash: Option<String>,
    pub preferred_username: Option<String>,
    pub email: Option<String>,
    pub name: Option<String>,
    /// Not a standard claim, but what Pocket ID, Authelia, Authentik, Keycloak and others send.
    /// Kept as raw JSON, so that a provider sending something other than a list of names doesn't
    /// break signing in.
    groups: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum Audience {
    One(String),
    Many(Vec<String>),
}

impl Claims {
    /// The group names: a list of strings, or a single string.
    pub fn groups(&self) -> Vec<String> {
        match &self.groups {
            Some(Value::Array(list)) => list
                .iter()
                .filter_map(|g| g.as_str().map(str::to_string))
                .collect(),
            Some(Value::String(g)) => vec![g.clone()],
            _ => Vec::new(),
        }
    }
}

pub struct Client {
    http: reqwest::Client,
    config: OidcConfig,
    redirect_uri: String,
    provider: tokio::sync::Mutex<Option<(Instant, Arc<Provider>)>>,
    key_refresh_after: Duration,
}

impl Client {
    pub fn new(config: OidcConfig, redirect_uri: String) -> anyhow::Result<Self> {
        Url::parse(&config.issuer)
            .map_err(|e| anyhow::anyhow!("SWITCHBOARD_OIDC_ISSUER {}: {e}", config.issuer))?;
        // Its own client, apart from the one deliveries use: it trusts the extra CA, and it never
        // follows redirects, so the client secret or a code can't be sent elsewhere.
        let mut builder = reqwest::Client::builder()
            .user_agent(concat!("switchboard/", env!("CARGO_PKG_VERSION")))
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(15));
        if let Some(path) = &config.ca_file {
            let pem = std::fs::read(path)
                .map_err(|e| anyhow::anyhow!("SWITCHBOARD_OIDC_CA_FILE {}: {e}", path.display()))?;
            let certs = reqwest::Certificate::from_pem_bundle(&pem)
                .map_err(|e| anyhow::anyhow!("SWITCHBOARD_OIDC_CA_FILE {}: {e}", path.display()))?;
            anyhow::ensure!(
                !certs.is_empty(),
                "SWITCHBOARD_OIDC_CA_FILE {} has no certificates",
                path.display()
            );
            builder = builder.tls_certs_merge(certs);
        }
        Ok(Self {
            http: builder.build()?,
            config,
            redirect_uri,
            provider: tokio::sync::Mutex::new(None),
            key_refresh_after: KEY_REFRESH_AFTER,
        })
    }

    /// The discovery document with the provider's keys, fetched again once it's old.
    async fn provider(&self) -> anyhow::Result<Arc<Provider>> {
        let mut cached = self.provider.lock().await;
        if let Some((at, provider)) = cached.as_ref()
            && at.elapsed() < METADATA_TTL
        {
            return Ok(provider.clone());
        }
        let issuer = &self.config.issuer;
        let url = format!(
            "{}/.well-known/openid-configuration",
            issuer.trim_end_matches('/')
        );
        let discovery: Discovery = self.get_json("discovery", &url).await?;
        anyhow::ensure!(
            discovery.issuer == *issuer,
            "discovery: expected the issuer {issuer}, but the document says {}",
            discovery.issuer
        );
        let keys = self.fetch_keys(&discovery.jwks_uri).await?;
        let provider = Arc::new(Provider {
            discovery,
            keys,
            keys_at: Instant::now(),
        });
        *cached = Some((Instant::now(), provider.clone()));
        Ok(provider)
    }

    /// The provider's key set. Keys are read one by one, so that a kind of key that isn't known
    /// doesn't rule out the others.
    async fn fetch_keys(&self, jwks_uri: &Url) -> anyhow::Result<Vec<Jwk>> {
        #[derive(Deserialize)]
        struct Jwks {
            keys: Vec<Value>,
        }
        let jwks: Jwks = self.get_json("keys", jwks_uri.as_str()).await?;
        Ok(jwks
            .keys
            .into_iter()
            .filter_map(|k| serde_json::from_value(k).ok())
            .collect())
    }

    /// The provider with keys to check `id_token` against: the same, unless the token names a key
    /// that isn't among them and they are old enough to fetch again.
    async fn keys_for(
        &self,
        provider: Arc<Provider>,
        id_token: &str,
    ) -> anyhow::Result<Arc<Provider>> {
        let Ok(header) = decode_header(id_token) else {
            return Ok(provider);
        };
        let known = header.alg.family() == AlgorithmFamily::Hmac
            || provider.keys.iter().any(|k| {
                (header.kid.is_none() || header.kid == k.common.key_id) && usable(k, header.alg)
            });
        if known || provider.keys_at.elapsed() < self.key_refresh_after {
            return Ok(provider);
        }
        let mut cached = self.provider.lock().await;
        // Another sign-in may have fetched them meanwhile.
        if let Some((_, current)) = cached.as_ref()
            && current.keys_at > provider.keys_at
        {
            return Ok(current.clone());
        }
        tracing::info!(
            "single sign-on: an unknown signing key; fetching the provider's keys again"
        );
        let fresh = Arc::new(Provider {
            discovery: provider.discovery.clone(),
            keys: self.fetch_keys(&provider.discovery.jwks_uri).await?,
            keys_at: Instant::now(),
        });
        let since = cached.as_ref().map_or_else(Instant::now, |(at, _)| *at);
        *cached = Some((since, fresh.clone()));
        Ok(fresh)
    }

    /// Checks an ID token, with the provider's keys fetched again if it was signed with a new one.
    async fn check_id_token(
        &self,
        provider: Arc<Provider>,
        id_token: &str,
        access_token: &str,
        nonce: &str,
    ) -> anyhow::Result<Claims> {
        let provider = self.keys_for(provider, id_token).await?;
        self.verify(&provider, id_token, access_token, nonce)
    }

    /// Forgets the discovery document, so that keys the provider rotated are fetched next time.
    pub async fn forget_provider(&self) {
        *self.provider.lock().await = None;
    }

    async fn get_json<T: DeserializeOwned>(&self, what: &str, url: &str) -> anyhow::Result<T> {
        let request = self.http.get(url).header(ACCEPT, "application/json");
        let (status, body) = send(request)
            .await
            .map_err(|e| anyhow::anyhow!("{what} at {url}: {e:#}"))?;
        anyhow::ensure!(status.is_success(), "{what} at {url}: HTTP {status}");
        serde_json::from_slice(&body).map_err(|e| anyhow::anyhow!("{what} at {url}: {e}"))
    }

    /// Where to send the browser to sign in. Only the challenge of the PKCE verifier goes along.
    pub async fn authorize_url(
        &self,
        state: &str,
        nonce: &str,
        pkce_verifier: &str,
    ) -> anyhow::Result<String> {
        let provider = self.provider().await?;
        let scope = std::iter::once("openid")
            .chain(self.config.scopes.iter().map(String::as_str))
            .collect::<Vec<_>>()
            .join(" ");
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(pkce_verifier.as_bytes()));
        let mut url = provider.discovery.authorization_endpoint.clone();
        url.query_pairs_mut()
            .append_pair("response_type", "code")
            .append_pair("client_id", &self.config.client_id)
            .append_pair("redirect_uri", &self.redirect_uri)
            .append_pair("scope", &scope)
            .append_pair("state", state)
            .append_pair("nonce", nonce)
            .append_pair("code_challenge", &challenge)
            .append_pair("code_challenge_method", "S256");
        Ok(url.into())
    }

    /// Swaps the code for tokens, with the PKCE verifier, and checks the ID token.
    pub async fn exchange(
        &self,
        code: &str,
        pkce_verifier: &str,
        nonce: &str,
    ) -> anyhow::Result<Claims> {
        #[derive(Deserialize)]
        struct Tokens {
            access_token: String,
            id_token: Option<String>,
        }
        #[derive(Default, Deserialize)]
        struct Refusal {
            error: Option<String>,
            error_description: Option<String>,
        }
        let provider = self.provider().await?;
        let body = form_urlencoded::Serializer::new(String::new())
            .append_pair("grant_type", "authorization_code")
            .append_pair("code", code)
            .append_pair("code_verifier", pkce_verifier)
            .append_pair("redirect_uri", &self.redirect_uri)
            .finish();
        let request = self
            .http
            .post(provider.discovery.token_endpoint.clone())
            .header(ACCEPT, "application/json")
            .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
            .header(AUTHORIZATION, self.basic_auth())
            .body(body);
        let (status, body) = send(request)
            .await
            .map_err(|e| anyhow::anyhow!("token request: {e:#}"))?;
        if !status.is_success() {
            // Only the standard error fields are logged, never the body itself.
            let refusal: Refusal = serde_json::from_slice(&body).unwrap_or_default();
            anyhow::bail!(
                "token request: HTTP {status} {} {}",
                refusal.error.unwrap_or_default(),
                refusal.error_description.unwrap_or_default()
            );
        }
        // Without serde's message, which can quote a part of the body.
        let tokens: Tokens = serde_json::from_slice(&body)
            .map_err(|_| anyhow::anyhow!("token request: the answer doesn't parse"))?;
        let id_token = tokens
            .id_token
            .ok_or_else(|| anyhow::anyhow!("the provider sent no ID token"))?;
        self.check_id_token(provider, &id_token, &tokens.access_token, nonce)
            .await
            .map_err(|e| anyhow::anyhow!("ID token: {e:#}"))
    }

    /// HTTP Basic for the token endpoint. RFC 6749, 2.3.1 has the ID and secret form-encoded
    /// first, which ordinary Basic auth doesn't do.
    fn basic_auth(&self) -> String {
        let encode =
            |s: &str| -> String { form_urlencoded::byte_serialize(s.as_bytes()).collect() };
        let id = encode(&self.config.client_id);
        let secret = encode(self.config.client_secret.secret());
        format!("Basic {}", STANDARD.encode(format!("{id}:{secret}")))
    }

    /// Checks an ID token as OpenID Connect Core 3.1.3.7 says.
    fn verify(
        &self,
        provider: &Provider,
        id_token: &str,
        access_token: &str,
        nonce: &str,
    ) -> anyhow::Result<Claims> {
        let header = decode_header(id_token)?;
        anyhow::ensure!(
            header.typ.as_deref().is_none_or(|t| {
                t.eq_ignore_ascii_case("JWT") || t.eq_ignore_ascii_case("application/jwt")
            }),
            "unexpected type"
        );
        anyhow::ensure!(header.cty.is_none(), "unexpected content type");
        anyhow::ensure!(header.crit.is_none(), "unsupported critical header");

        // The header is the token's own word, so it only picks among what is allowed here and what
        // the provider announced.
        let alg = header.alg;
        anyhow::ensure!(
            ALLOWED_ALGORITHMS.contains(&alg),
            "the algorithm {alg:?} isn't allowed"
        );
        anyhow::ensure!(
            provider
                .discovery
                .id_token_signing_alg_values_supported
                .iter()
                .any(|name| name.parse::<Algorithm>().is_ok_and(|a| a == alg)),
            "the provider doesn't announce the algorithm {alg:?}"
        );
        let key = if alg.family() == AlgorithmFamily::Hmac {
            // A shared secret is the client secret, never anything from the public key set.
            DecodingKey::from_secret(self.config.client_secret.secret().as_bytes())?
        } else {
            let mut keys = provider
                .keys
                .iter()
                .filter(|k| header.kid.is_none() || header.kid == k.common.key_id)
                .filter(|k| usable(k, alg));
            let key = keys
                .next()
                .ok_or_else(|| anyhow::anyhow!("none of the provider's keys match"))?;
            anyhow::ensure!(
                keys.next().is_none(),
                "several of the provider's keys match"
            );
            DecodingKey::from_jwk(key)?
        };

        let mut validation = Validation::new(alg);
        validation.leeway = 0;
        validation.set_required_spec_claims(&["iss", "sub", "aud", "exp"]);
        // Checked below, with the clock skew allowed for them.
        validation.validate_nbf = false;
        validation.set_issuer(&[&self.config.issuer]);
        validation.set_audience(&[&self.config.client_id]);
        let claims = decode::<Claims>(id_token, &key, &validation)?.claims;

        anyhow::ensure!(claims.iss == self.config.issuer, "wrong issuer");
        anyhow::ensure!(!claims.sub.is_empty(), "the subject is empty");
        let now = crate::util::now_ms() as f64 / 1000.0;
        // Required by OpenID Connect Core 2, and a token from the future is a wrong clock or worse.
        let iat = claims
            .iat
            .ok_or_else(|| anyhow::anyhow!("no issue time (iat)"))?;
        anyhow::ensure!(iat <= now + CLOCK_SKEW_SECS, "issued in the future (iat)");
        if let Some(nbf) = claims.nbf {
            anyhow::ensure!(nbf <= now + CLOCK_SKEW_SECS, "not valid yet (nbf)");
        }
        // `jsonwebtoken` accepts a token that is also for others; those aren't trusted here.
        let only_us = match &claims.aud {
            Audience::One(aud) => *aud == self.config.client_id,
            Audience::Many(list) => {
                !list.is_empty() && list.iter().all(|aud| *aud == self.config.client_id)
            }
        };
        anyhow::ensure!(only_us, "it's for another audience too");
        anyhow::ensure!(
            claims
                .nonce
                .as_ref()
                .is_some_and(|n| same(n.as_bytes(), nonce.as_bytes())),
            "wrong nonce"
        );
        if let Some(expected) = &claims.at_hash {
            anyhow::ensure!(
                same(
                    expected.as_bytes(),
                    access_token_hash(alg, access_token)?.as_bytes()
                ),
                "the access token hash is wrong"
            );
        }
        Ok(claims)
    }
}

/// Whether a key from the provider's set is one to check `alg` signatures with.
fn usable(key: &Jwk, alg: Algorithm) -> bool {
    let for_signing =
        !matches!(&key.common.public_key_use, Some(u) if *u != PublicKeyUse::Signature);
    let for_alg = key
        .common
        .key_algorithm
        .is_none_or(|a| a == KeyAlgorithm::from(alg));
    let right_kind = match (&key.algorithm, alg) {
        (AlgorithmParameters::RSA(_), _) => alg.family() == AlgorithmFamily::Rsa,
        (AlgorithmParameters::EllipticCurve(p), Algorithm::ES256) => p.curve == EllipticCurve::P256,
        (AlgorithmParameters::EllipticCurve(p), Algorithm::ES384) => p.curve == EllipticCurve::P384,
        (AlgorithmParameters::OctetKeyPair(p), Algorithm::EdDSA) => {
            p.curve == EllipticCurve::Ed25519
        }
        _ => false,
    };
    for_signing && for_alg && right_kind
}

/// The `at_hash` for an access token: the left half of its hash, with the signature's hash function.
fn access_token_hash(alg: Algorithm, access_token: &str) -> anyhow::Result<String> {
    let token = access_token.as_bytes();
    let hash = match alg {
        Algorithm::HS256 | Algorithm::RS256 | Algorithm::PS256 | Algorithm::ES256 => {
            Sha256::digest(token).to_vec()
        }
        Algorithm::HS384 | Algorithm::RS384 | Algorithm::PS384 | Algorithm::ES384 => {
            Sha384::digest(token).to_vec()
        }
        Algorithm::HS512 | Algorithm::RS512 | Algorithm::PS512 | Algorithm::EdDSA => {
            Sha512::digest(token).to_vec()
        }
        _ => anyhow::bail!("no hash function is known for {alg:?}"),
    };
    Ok(URL_SAFE_NO_PAD.encode(&hash[..hash.len() / 2]))
}

/// Sends a request and reads the answer, up to `MAX_RESPONSE_BYTES`.
async fn send(request: reqwest::RequestBuilder) -> anyhow::Result<(reqwest::StatusCode, Vec<u8>)> {
    let mut response = request.send().await?;
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        anyhow::ensure!(
            body.len() + chunk.len() <= MAX_RESPONSE_BYTES,
            "the answer is over {MAX_RESPONSE_BYTES} bytes"
        );
        body.extend_from_slice(&chunk);
    }
    Ok((response.status(), body))
}

#[cfg(test)]
pub mod tests {
    use aws_lc_rs::rand::SystemRandom;
    use aws_lc_rs::rsa::KeySize;
    use aws_lc_rs::signature::{
        ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, Ed25519KeyPair, KeyPair, RSA_PKCS1_SHA256,
        RsaKeyPair,
    };
    use serde_json::json;

    use super::*;
    use crate::config::ClientSecret;
    use crate::util::now_ms;

    const ISSUER: &str = "https://auth.example.lan";
    const CLIENT_ID: &str = "switchboard";
    const SECRET: &str = "a client+secret/with: signs, long enough";

    fn b64(data: impl AsRef<[u8]>) -> String {
        URL_SAFE_NO_PAD.encode(data)
    }

    /// A provider's signing key.
    pub enum TestKey {
        Ed25519(Ed25519KeyPair),
        P256(EcdsaKeyPair),
        Rsa(RsaKeyPair),
    }

    impl TestKey {
        pub fn ed25519() -> Self {
            Self::Ed25519(Ed25519KeyPair::generate().unwrap())
        }

        pub fn alg(&self) -> &'static str {
            match self {
                Self::Ed25519(_) => "EdDSA",
                Self::P256(_) => "ES256",
                Self::Rsa(_) => "RS256",
            }
        }

        pub fn jwk(&self, kid: &str) -> Value {
            let mut jwk = match self {
                Self::Ed25519(k) => {
                    json!({ "kty": "OKP", "crv": "Ed25519", "x": b64(k.public_key()) })
                }
                Self::P256(k) => {
                    // An uncompressed point: 4, x, y.
                    let p = k.public_key().as_ref();
                    json!({ "kty": "EC", "crv": "P-256", "x": b64(&p[1..33]), "y": b64(&p[33..]) })
                }
                Self::Rsa(k) => {
                    let n = k.public_key().modulus().big_endian_without_leading_zero();
                    let e = k.public_key().exponent().big_endian_without_leading_zero();
                    json!({ "kty": "RSA", "n": b64(n), "e": b64(e) })
                }
            };
            jwk["kid"] = json!(kid);
            jwk["use"] = json!("sig");
            jwk["alg"] = json!(self.alg());
            jwk
        }

        pub fn sign(&self, kid: &str, claims: &Value) -> String {
            self.sign_with(
                &json!({ "alg": self.alg(), "kid": kid, "typ": "JWT" }),
                claims,
            )
        }

        fn sign_with(&self, header: &Value, claims: &Value) -> String {
            let input = format!("{}.{}", b64(header.to_string()), b64(claims.to_string()));
            let rng = SystemRandom::new();
            let signature = match self {
                Self::Ed25519(k) => k.sign(input.as_bytes()).as_ref().to_vec(),
                Self::P256(k) => k.sign(&rng, input.as_bytes()).unwrap().as_ref().to_vec(),
                Self::Rsa(k) => {
                    let mut signature = vec![0; k.public_modulus_len()];
                    k.sign(&RSA_PKCS1_SHA256, &rng, input.as_bytes(), &mut signature)
                        .unwrap();
                    signature
                }
            };
            format!("{input}.{}", b64(signature))
        }
    }

    /// The `at_hash` as a provider with this key would send it.
    pub fn at_hash(key: &TestKey, access_token: &str) -> String {
        access_token_hash(key.alg().parse().unwrap(), access_token).unwrap()
    }

    fn client() -> Client {
        rustls::crypto::aws_lc_rs::default_provider()
            .install_default()
            .ok();
        Client::new(
            OidcConfig {
                issuer: ISSUER.into(),
                client_id: CLIENT_ID.into(),
                client_secret: ClientSecret::new(SECRET.into()),
                scopes: vec![],
                ca_file: None,
                button_label: String::new(),
                auto_register: false,
                allowed_groups: None,
            },
            "http://localhost:8080/callback".into(),
        )
        .unwrap()
    }

    fn provider(algorithms: &[&str], keys: &[Value]) -> Provider {
        Provider {
            discovery: serde_json::from_value(json!({
                "issuer": ISSUER,
                "authorization_endpoint": format!("{ISSUER}/authorize"),
                "token_endpoint": format!("{ISSUER}/token"),
                "jwks_uri": format!("{ISSUER}/jwks"),
                "id_token_signing_alg_values_supported": algorithms,
            }))
            .unwrap(),
            keys: keys
                .iter()
                .map(|k| serde_json::from_value(k.clone()).unwrap())
                .collect(),
            keys_at: Instant::now(),
        }
    }

    fn claims() -> Value {
        json!({
            "iss": ISSUER, "sub": "user-1", "aud": CLIENT_ID, "nonce": "n1",
            "iat": now_ms() / 1000, "exp": now_ms() / 1000 + 300,
        })
    }

    #[test]
    fn accepts_each_kind_of_key() {
        let client = client();
        let keys = [
            TestKey::ed25519(),
            TestKey::P256(EcdsaKeyPair::generate(&ECDSA_P256_SHA256_FIXED_SIGNING).unwrap()),
            TestKey::Rsa(RsaKeyPair::generate(KeySize::Rsa2048).unwrap()),
        ];
        let jwks: Vec<Value> = keys.iter().map(|k| k.jwk(k.alg())).collect();
        let p = provider(&["EdDSA", "ES256", "RS256", "ES512"], &jwks);
        for key in &keys {
            let alg = key.alg();
            let mut c = claims();
            c["at_hash"] = json!(at_hash(key, "access"));
            let token = key.sign(alg, &c);
            let got = client.verify(&p, &token, "access", "n1").unwrap();
            assert_eq!(got.sub, "user-1", "{alg}");
            assert!(client.verify(&p, &token, "other", "n1").is_err(), "{alg}");
            // Without a key ID, the only key of the right kind is used.
            let token = key.sign_with(&json!({ "alg": alg }), &c);
            assert!(client.verify(&p, &token, "access", "n1").is_ok(), "{alg}");
        }
        // Once the provider stops announcing an algorithm, its tokens aren't accepted.
        let p = provider(&["RS256"], &jwks);
        let token = keys[0].sign("EdDSA", &claims());
        assert!(client.verify(&p, &token, "", "n1").is_err());
    }

    #[test]
    fn rejects_bad_tokens() {
        let client = client();
        let key = TestKey::ed25519();
        let p = provider(&["EdDSA"], &[key.jwk("k1")]);
        let check = |token: &str| client.verify(&p, token, "access", "n1");
        let with = |name: &str, value: Value| {
            let mut c = claims();
            c[name] = value;
            key.sign("k1", &c)
        };
        let without = |name: &str| {
            let mut c = claims();
            c.as_object_mut().unwrap().remove(name);
            key.sign("k1", &c)
        };
        let header = |extra: Value| {
            let mut h = json!({ "alg": "EdDSA", "kid": "k1" });
            h.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            key.sign_with(&h, &claims())
        };
        assert!(check(&key.sign("k1", &claims())).is_ok());
        assert!(check(&with("aud", json!([CLIENT_ID]))).is_ok());
        assert!(check(&header(json!({ "typ": "jwt" }))).is_ok());
        let now = now_ms() / 1000;
        // A provider's clock a little ahead is fine for `iat` and `nbf`.
        assert!(check(&with("iat", json!(now + 30))).is_ok());
        assert!(check(&with("nbf", json!(now + 30))).is_ok());
        assert!(check(&with("nbf", json!(now - 300))).is_ok());
        assert!(check(&with("iat", json!(now as f64 - 0.5))).is_ok());
        let cases = [
            ("wrong nonce", with("nonce", json!("n2"))),
            ("no nonce", without("nonce")),
            ("wrong issuer", with("iss", json!("https://evil.example"))),
            ("no issuer", without("iss")),
            ("wrong audience", with("aud", json!("other"))),
            (
                "another audience too",
                with("aud", json!([CLIENT_ID, "other"])),
            ),
            ("empty audience", with("aud", json!([]))),
            ("no audience", without("aud")),
            ("expired", with("exp", json!(now_ms() / 1000 - 5))),
            ("no expiry", without("exp")),
            ("empty subject", with("sub", json!(""))),
            ("no subject", without("sub")),
            ("no issue time", without("iat")),
            ("issued in the future", with("iat", json!(now + 3600))),
            ("iat not a number", with("iat", json!("yesterday"))),
            ("not valid yet", with("nbf", json!(now + 3600))),
            ("wrong at_hash", with("at_hash", json!("AAAA"))),
            ("unknown key", key.sign("k2", &claims())),
            ("another key", TestKey::ed25519().sign("k1", &claims())),
            ("another type", header(json!({ "typ": "at+jwt" }))),
            ("nested", header(json!({ "cty": "JWT" }))),
            ("critical header", header(json!({ "crit": ["x"], "x": 1 }))),
            ("garbage", "not.a.jwt".into()),
        ];
        for (name, token) in cases {
            assert!(check(&token).is_err(), "{name}");
        }

        // A changed payload no longer matches the signature.
        let token = key.sign("k1", &claims());
        let parts: Vec<&str> = token.split('.').collect();
        let mut c = claims();
        c["sub"] = json!("admin");
        let forged = format!("{}.{}.{}", parts[0], b64(c.to_string()), parts[2]);
        assert!(check(&forged).is_err());
        let unsigned = format!("{}.{}.", b64(r#"{"alg":"none"}"#), parts[1]);
        assert!(check(&unsigned).is_err());

        // Two keys that could have signed it: not a guess, a refusal.
        let p = provider(&["EdDSA"], &[key.jwk("k1"), TestKey::ed25519().jwk("k1")]);
        assert!(client.verify(&p, &token, "access", "n1").is_err());
        // A key meant for encryption isn't used.
        let mut jwk = key.jwk("k1");
        jwk["use"] = json!("enc");
        let p = provider(&["EdDSA"], &[jwk]);
        assert!(client.verify(&p, &token, "access", "n1").is_err());
    }

    #[test]
    fn shared_secrets_are_only_the_client_secret() {
        let client = client();
        let hs256 = |secret: &[u8]| {
            jsonwebtoken::encode(
                &jsonwebtoken::Header::new(Algorithm::HS256),
                &claims(),
                &jsonwebtoken::EncodingKey::from_secret(secret).unwrap(),
            )
            .unwrap()
        };
        let key = TestKey::ed25519();
        let public = key.jwk("k1");
        let token = hs256(SECRET.as_bytes());
        let p = provider(&["HS256"], &[]);
        assert!(client.verify(&p, &token, "", "n1").is_ok());
        assert!(client.verify(&p, &hs256(b"wrong"), "", "n1").is_err());
        let p = provider(&["EdDSA"], std::slice::from_ref(&public));
        assert!(
            client.verify(&p, &token, "", "n1").is_err(),
            "not announced"
        );
        // Signed with the public key as the secret, which anyone could do.
        let p = provider(&["EdDSA", "HS256"], std::slice::from_ref(&public));
        let x = URL_SAFE_NO_PAD
            .decode(public["x"].as_str().unwrap())
            .unwrap();
        assert!(client.verify(&p, &hs256(&x), "", "n1").is_err());
    }

    #[test]
    fn every_allowed_algorithm_has_an_access_token_hash() {
        for alg in ALLOWED_ALGORITHMS {
            assert!(access_token_hash(*alg, "access").is_ok(), "{alg:?}");
        }
    }

    /// A key set at a test URL, which counts how often it's fetched.
    struct KeyServer {
        keys: std::sync::Mutex<Vec<Value>>,
        fetches: std::sync::atomic::AtomicUsize,
    }

    async fn key_server(keys: Vec<Value>) -> (Arc<KeyServer>, String) {
        use axum::extract::State;
        let server = Arc::new(KeyServer {
            keys: std::sync::Mutex::new(keys),
            fetches: Default::default(),
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/jwks", listener.local_addr().unwrap());
        let app = axum::Router::new()
            .route(
                "/jwks",
                axum::routing::get(|State(s): State<Arc<KeyServer>>| async move {
                    s.fetches.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    axum::Json(json!({ "keys": *s.keys.lock().unwrap() }))
                }),
            )
            .with_state(server.clone());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (server, url)
    }

    #[tokio::test]
    async fn fetches_the_keys_again_for_an_unknown_key() {
        let old = TestKey::ed25519();
        let new = TestKey::ed25519();
        let (server, jwks_uri) = key_server(vec![old.jwk("k1"), new.jwk("k2")]).await;
        let fetches = || server.fetches.load(std::sync::atomic::Ordering::SeqCst);
        let cached = || {
            let mut p = provider(&["EdDSA"], &[old.jwk("k1")]);
            p.discovery.jwks_uri = jwks_uri.parse().unwrap();
            Arc::new(p)
        };
        let rotated = new.sign("k2", &claims());

        // Keys fetched a moment ago aren't fetched again: a token can't make the server hammer the
        // provider.
        let slow = client();
        assert!(
            slow.check_id_token(cached(), &rotated, "", "n1")
                .await
                .is_err()
        );
        assert_eq!(fetches(), 0);

        let mut client = client();
        client.key_refresh_after = Duration::ZERO;
        // A known key that doesn't match the signature isn't a reason to fetch.
        let forged = TestKey::ed25519().sign("k1", &claims());
        assert!(
            client
                .check_id_token(cached(), &forged, "", "n1")
                .await
                .is_err()
        );
        assert_eq!(fetches(), 0);
        // The provider rotated its key: fetched once, and the sign-in goes through.
        let got = client
            .check_id_token(cached(), &rotated, "", "n1")
            .await
            .unwrap();
        assert_eq!(got.sub, "user-1");
        assert_eq!(fetches(), 1);
        // The new keys are kept, with the discovery document.
        let (_, kept) = client.provider.lock().await.clone().unwrap();
        assert_eq!(kept.keys.len(), 2);
        // Another sign-in that started with the old keys uses the ones fetched meanwhile.
        let mut stale = provider(&["EdDSA"], &[old.jwk("k1")]);
        stale.keys_at = Instant::now() - Duration::from_secs(1);
        stale.discovery.jwks_uri = jwks_uri.parse().unwrap();
        assert!(
            client
                .check_id_token(Arc::new(stale), &rotated, "", "n1")
                .await
                .is_ok()
        );
        assert_eq!(fetches(), 1);
        // A key the provider doesn't have either is still refused.
        let unknown = TestKey::ed25519().sign("k3", &claims());
        assert!(
            client
                .check_id_token(cached(), &unknown, "", "n1")
                .await
                .is_err()
        );
        assert_eq!(fetches(), 2);
    }

    #[test]
    fn encodes_the_client_credentials() {
        let encoded = client().basic_auth();
        let decoded = STANDARD
            .decode(encoded.strip_prefix("Basic ").unwrap())
            .unwrap();
        assert_eq!(
            String::from_utf8(decoded).unwrap(),
            "switchboard:a+client%2Bsecret%2Fwith%3A+signs%2C+long+enough"
        );
    }
}
