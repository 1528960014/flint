//! Engine.IO transport coordination.
//!
//! Manages the transport lifecycle: HTTP long-polling handshake, optional
//! upgrade to WebSocket, and clean shutdown via cancellation.

use crate::engine::FrameSender;
use crate::error::TransportError;
use crate::packet::{Frame, Handshake};
use crate::polling::PollingClient;
use crate::websocket::{WebSocketConnector, WebSocketStream};
use std::future::Future;
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;
use url::Url;

/// Selects which transport to use when opening an Engine.IO connection.
#[derive(Debug, Default)]
pub enum TransportStrategy {
    /// Start with HTTP long-polling, then upgrade to WebSocket when the server offers it.
    #[default]
    Polling,
    /// Connect directly over WebSocket, skipping the polling handshake.
    WebSocket,
    /// Direct WebSocket whose entire session ends when the owner sends or drops.
    WebSocketUntil(oneshot::Receiver<()>),
}

impl TransportStrategy {
    /// Scope the outer driver, not just the upgrade: the engine or manager can
    /// be blocked on a full queue even after socket I/O finishes. Returning an
    /// error makes the enclosing try_join drop its sibling futures as well.
    pub(crate) async fn with_owner<F, E>(self, run: impl FnOnce(Self) -> F) -> Result<(), E>
    where
        F: Future<Output = Result<(), E>>,
        E: From<TransportError>,
    {
        match self {
            Self::WebSocketUntil(shutdown) => tokio::select! {
                biased;
                _ = shutdown => Err(TransportError::OwnerClosed.into()),
                result = run(Self::WebSocket) => result,
            },
            strategy => run(strategy).await,
        }
    }

    /// Runs the transport lifecycle to completion.
    ///
    /// # Errors
    ///
    /// Returns an error if the transport encounters a protocol or I/O failure.
    #[allow(clippy::too_many_arguments)]
    pub async fn run<C>(
        self,
        base_url: Url,
        http_client: reqwest::Client,
        connector: C,
        handshake_tx: oneshot::Sender<Handshake>,
        frame_tx: FrameSender,
        transport_rx: mpsc::Receiver<Frame>,
        token: CancellationToken,
    ) -> Result<(), TransportError>
    where
        C: WebSocketConnector + Send + 'static,
    {
        match self {
            TransportStrategy::Polling => {
                PollingClient(http_client)
                    .transport(
                        base_url,
                        connector,
                        handshake_tx,
                        frame_tx,
                        transport_rx,
                        token,
                    )
                    .await
            }
            strategy => {
                strategy
                    .run_websocket(base_url, connector, handshake_tx, frame_tx, transport_rx)
                    .await
            }
        }
    }

    async fn run_websocket<C: WebSocketConnector + Send + 'static>(
        self,
        base_url: Url,
        connector: C,
        handshake_tx: oneshot::Sender<Handshake>,
        frame_tx: FrameSender,
        transport_rx: mpsc::Receiver<Frame>,
    ) -> Result<(), TransportError> {
        self.with_owner(|_| async move {
            WebSocketStream::connect(base_url, None, connector)
                .await?
                .transport(Some(handshake_tx), frame_tx, transport_rx)
                .await?;
            Ok(())
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::FrameSender;
    use crate::error::TransportError;
    use tokio::sync::{mpsc, oneshot};
    use tokio_tungstenite::tungstenite::Error as TungsteniteError;
    use url::Url;

    #[test]
    fn transport_strategy_default_is_polling() {
        assert!(matches!(
            TransportStrategy::default(),
            TransportStrategy::Polling
        ));
    }

    #[tokio::test]
    async fn owner_cancels_a_pending_driver_on_send_or_drop() {
        for send in [true, false] {
            let (cancel, cancelled) = oneshot::channel();
            let (started, running) = oneshot::channel();
            let (held, released) = oneshot::channel::<()>();
            let driver = tokio::spawn(TransportStrategy::WebSocketUntil(cancelled).with_owner(
                move |strategy| async move {
                    assert!(matches!(strategy, TransportStrategy::WebSocket));
                    let _held = held;
                    started.send(()).unwrap();
                    std::future::pending::<Result<(), TransportError>>().await
                },
            ));
            running.await.unwrap();
            if send {
                cancel.send(()).unwrap();
            } else {
                drop(cancel);
            }
            assert!(matches!(
                driver.await.unwrap(),
                Err(TransportError::OwnerClosed)
            ));
            assert!(released.await.is_err());
        }
    }

    #[tokio::test]
    async fn websocket_strategy_propagates_connector_error() {
        let base_url = Url::parse("ws://127.0.0.1:1/").unwrap();

        let connector = async |_| Err(TungsteniteError::ConnectionClosed);
        let (handshake_tx, _handshake_rx) = oneshot::channel();
        let (engine_tx, _engine_rx) = mpsc::channel(1);
        let frame_tx = FrameSender(engine_tx);
        let (_transport_tx, transport_rx) = mpsc::channel(1);
        // The connector fails without doing IO. No HTTP client (and no
        // process-wide TLS provider for a polling transport) is required.
        let result = TransportStrategy::WebSocket
            .run_websocket(base_url, connector, handshake_tx, frame_tx, transport_rx)
            .await;

        assert!(matches!(result, Err(TransportError::WebSocket(_))));
    }
}
