//! The WebSocket connection to the relay.

use futures_util::{SinkExt, StreamExt};
use std::fmt;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

pub type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// The relay closes a connection with this code when a newer one for the same client took over.
pub const CLOSE_REPLACED: u16 = 4001;
/// The relay closes a connection with this code when it stopped hearing heartbeats.
pub const CLOSE_NO_HEARTBEAT: u16 = 4002;

#[derive(Debug)]
pub enum ConnectError {
    /// HTTP 401: wrong secret, or this client's fingerprint is not enrolled on the relay.
    Unauthorized,
    /// The relay answered with some other HTTP status instead of a WebSocket.
    Refused(u16),
    /// The relay could not be reached at all.
    Unreachable(String),
}

impl fmt::Display for ConnectError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ConnectError::Unauthorized => write!(f, "the relay refused this PC's secret (HTTP 401)"),
            ConnectError::Refused(code) => write!(f, "the relay answered HTTP {code}"),
            ConnectError::Unreachable(why) => write!(f, "the relay could not be reached: {why}"),
        }
    }
}

impl std::error::Error for ConnectError {}

/// Open a connection as `client`. `mode` is `listen` or `send` for a Claude and `None` for the console.
pub async fn connect(relay: &str, client: &str, mode: Option<&str>, secret: &str) -> Result<Socket, ConnectError> {
    connect_session(relay, client, mode, None, secret).await
}

/// Like `connect`, naming the Claude session that is connecting (see `crate::is_session`).
pub async fn connect_session(
    relay: &str,
    client: &str,
    mode: Option<&str>,
    session: Option<&str>,
    secret: &str,
) -> Result<Socket, ConnectError> {
    connect_with(relay, client, mode, session, &[], secret).await
}

/// Like `connect_session`, with more query parameters. Their names and values
/// must be plain letters, digits and hyphens.
pub async fn connect_with(
    relay: &str,
    client: &str,
    mode: Option<&str>,
    session: Option<&str>,
    extra: &[(&str, &str)],
    secret: &str,
) -> Result<Socket, ConnectError> {
    // One TLS provider, chosen explicitly. Installing it twice is harmless.
    // rustls marks ring as deprecated only because it has no post-quantum key
    // exchange; it builds without a C toolchain beyond the compiler, which is
    // what lets the Windows exe be cross-compiled.
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();

    let mut url = format!("{relay}/ws?client={client}");
    if let Some(mode) = mode {
        url.push_str("&mode=");
        url.push_str(mode);
    }
    if let Some(session) = session.filter(|s| crate::is_session(s)) {
        // Only letters, digits, spaces, dots, underscores and hyphens: a space is all that needs escaping.
        url.push_str("&session=");
        url.push_str(&session.replace(' ', "%20"));
    }
    for (name, value) in extra {
        url.push('&');
        url.push_str(name);
        url.push('=');
        url.push_str(value);
    }
    let mut request = url
        .into_client_request()
        .map_err(|e| ConnectError::Unreachable(e.to_string()))?;
    let mut bearer = HeaderValue::from_str(&format!("Bearer {secret}")).map_err(|_| ConnectError::Unauthorized)?;
    bearer.set_sensitive(true);
    request.headers_mut().insert("Authorization", bearer);

    match tokio::time::timeout(Duration::from_secs(20), tokio_tungstenite::connect_async(request)).await {
        Err(_) => Err(ConnectError::Unreachable("no answer within 20 seconds".into())),
        Ok(Ok((socket, _response))) => Ok(socket),
        Ok(Err(WsError::Http(response))) => match response.status().as_u16() {
            401 | 403 => Err(ConnectError::Unauthorized),
            code => Err(ConnectError::Refused(code)),
        },
        Ok(Err(e)) => Err(ConnectError::Unreachable(e.to_string())),
    }
}

/// What the relay sent.
#[derive(Debug)]
pub enum Incoming {
    /// A protocol message.
    Json(serde_json::Value),
    /// The answer to our heartbeat.
    Pong,
    /// The connection ended. 1006 means it dropped without a close frame.
    Closed { code: u16, reason: String },
    /// Anything else (control frames, binary): ignore.
    Other,
}

pub async fn next(socket: &mut Socket) -> Incoming {
    match socket.next().await {
        None => Incoming::Closed { code: 1006, reason: "connection lost".into() },
        Some(Err(e)) => Incoming::Closed { code: 1006, reason: e.to_string() },
        Some(Ok(Message::Text(text))) => {
            if text.as_str() == "pong" {
                Incoming::Pong
            } else {
                match serde_json::from_str(text.as_str()) {
                    Ok(value) => Incoming::Json(value),
                    Err(_) => Incoming::Other,
                }
            }
        }
        Some(Ok(Message::Close(frame))) => match frame {
            Some(frame) => Incoming::Closed { code: u16::from(frame.code), reason: frame.reason.to_string() },
            None => Incoming::Closed { code: 1005, reason: String::new() },
        },
        Some(Ok(_)) => Incoming::Other,
    }
}

pub async fn send_json(socket: &mut Socket, value: &serde_json::Value) -> Result<(), String> {
    send_text(socket, value.to_string()).await
}

/// Send a message that is already serialized.
pub async fn send_text(socket: &mut Socket, text: String) -> Result<(), String> {
    socket.send(Message::text(text)).await.map_err(|e| e.to_string())
}

/// Heartbeat. The relay answers `pong` and uses the time of the last one to decide whether we are still here.
pub async fn send_ping(socket: &mut Socket) -> Result<(), String> {
    socket.send(Message::text("ping")).await.map_err(|e| e.to_string())
}

/// Close politely and do not wait long for the other side.
pub async fn close(socket: &mut Socket) {
    let _ = tokio::time::timeout(Duration::from_secs(2), socket.close(None)).await;
}
