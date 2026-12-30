//! Data Bufferer - Reduces message frequency to frontend
//!
//! This module implements data buffering to reduce the number of messages
//! sent to the frontend, improving performance.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::sync::{mpsc, oneshot, Mutex, RwLock};

use crate::config::BufferingConfig;

/// Buffered data ready to be sent
#[derive(Debug, Clone)]
pub struct BufferedData {
    /// Process ID
    pub process_id: u32,
    /// Accumulated data
    pub data: Vec<u8>,
    /// Timestamp when first data was added to buffer
    pub start_time: Instant,
}

/// Internal FIFO queue item preserving ordering between flushed output and exit barriers.
pub(crate) enum BufferQueueItem {
    Data(BufferedData),
    Barrier(oneshot::Sender<()>),
}

/// Data bufferer that accumulates PTY output before sending
pub struct DataBufferer {
    /// Buffering configuration
    config: BufferingConfig,

    /// Active buffers per process
    buffers: Arc<RwLock<HashMap<u32, ProcessBuffer>>>,

    /// Serializes take+send in `do_flush` so concurrent timer/size/resize flushes stay in order.
    flush_lock: Arc<Mutex<()>>,

    /// Channel for flushed data and ordering barriers
    output_tx: mpsc::Sender<BufferQueueItem>,

    /// Channel receiver for flushed data and ordering barriers
    output_rx: Arc<RwLock<mpsc::Receiver<BufferQueueItem>>>,
}

/// Per-process buffer
struct ProcessBuffer {
    /// Accumulated data
    data: Vec<u8>,
    /// When the first byte was added
    start_time: Instant,
    /// Flush timer handle
    flush_scheduled: bool,
}

impl ProcessBuffer {
    fn new() -> Self {
        Self {
            data: Vec::with_capacity(4096),
            start_time: Instant::now(),
            flush_scheduled: false,
        }
    }
}

impl DataBufferer {
    /// Create a new data bufferer
    pub fn new(config: BufferingConfig) -> Self {
        let (output_tx, output_rx) = mpsc::channel(1024);

        Self {
            config,
            buffers: Arc::new(RwLock::new(HashMap::new())),
            flush_lock: Arc::new(Mutex::new(())),
            output_tx,
            output_rx: Arc::new(RwLock::new(output_rx)),
        }
    }

    /// Start buffering for a process
    pub async fn start_buffering(&self, process_id: u32) {
        let mut buffers = self.buffers.write().await;
        buffers.insert(process_id, ProcessBuffer::new());
    }

    /// Stop buffering for a process
    pub async fn stop_buffering(&self, process_id: u32) {
        // Flush any remaining data
        self.flush_buffer(process_id).await;

        let mut buffers = self.buffers.write().await;
        buffers.remove(&process_id);
    }

    /// Add data to the buffer
    pub async fn buffer_data(&self, process_id: u32, data: &[u8]) {
        if !self.config.enabled {
            // Buffering disabled, send immediately under flush_lock to preserve FIFO order.
            let _flush_guard = self.flush_lock.lock().await;
            let _ = self
                .output_tx
                .send(BufferQueueItem::Data(BufferedData {
                    process_id,
                    data: data.to_vec(),
                    start_time: Instant::now(),
                }))
                .await;
            return;
        }

        let should_schedule_flush;
        let should_flush_now;

        {
            let mut buffers = self.buffers.write().await;
            let buffer = buffers.entry(process_id).or_insert_with(ProcessBuffer::new);

            // Reset start time if buffer was empty
            if buffer.data.is_empty() {
                buffer.start_time = Instant::now();
            }

            buffer.data.extend_from_slice(data);

            // Check if we should flush
            should_flush_now = buffer.data.len() >= self.config.max_buffer_size;
            should_schedule_flush = !buffer.flush_scheduled && !should_flush_now;

            if should_schedule_flush {
                buffer.flush_scheduled = true;
            }
        }

        if should_flush_now {
            self.flush_buffer(process_id).await;
        } else if should_schedule_flush {
            // Schedule a flush after the interval
            let buffers = self.buffers.clone();
            let flush_lock = self.flush_lock.clone();
            let output_tx = self.output_tx.clone();
            let flush_interval = Duration::from_millis(self.config.flush_interval_ms);

            tokio::spawn(async move {
                tokio::time::sleep(flush_interval).await;
                Self::do_flush(process_id, buffers, flush_lock, output_tx).await;
            });
        }
    }

    /// Flush the buffer for a process
    pub async fn flush_buffer(&self, process_id: u32) {
        Self::do_flush(
            process_id,
            self.buffers.clone(),
            self.flush_lock.clone(),
            self.output_tx.clone(),
        )
        .await;
    }

    /// Internal flush implementation
    async fn do_flush(
        process_id: u32,
        buffers: Arc<RwLock<HashMap<u32, ProcessBuffer>>>,
        flush_lock: Arc<Mutex<()>>,
        output_tx: mpsc::Sender<BufferQueueItem>,
    ) {
        let _flush_guard = flush_lock.lock().await;
        let data = {
            let mut buffers = buffers.write().await;
            if let Some(buffer) = buffers.get_mut(&process_id) {
                if buffer.data.is_empty() {
                    buffer.flush_scheduled = false;
                    return;
                }

                let data = std::mem::take(&mut buffer.data);
                let start_time = buffer.start_time;
                buffer.flush_scheduled = false;

                Some(BufferedData {
                    process_id,
                    data,
                    start_time,
                })
            } else {
                None
            }
        };

        if let Some(buffered_data) = data {
            let _ = output_tx.send(BufferQueueItem::Data(buffered_data)).await;
        }
    }

    /// Wait until all previously flushed items have been forwarded by the consumer task.
    pub(crate) async fn sync(&self) {
        let (tx, rx) = oneshot::channel();
        if self
            .output_tx
            .send(BufferQueueItem::Barrier(tx))
            .await
            .is_ok()
        {
            let _ = rx.await;
        }
    }

    /// Receive the next queue item (data or ordering barrier).
    pub(crate) async fn recv_item(&self) -> Option<BufferQueueItem> {
        let mut rx = self.output_rx.write().await;
        rx.recv().await
    }

    /// Receive the next batch of buffered data
    pub async fn recv(&self) -> Option<BufferedData> {
        loop {
            match self.recv_item().await? {
                BufferQueueItem::Data(data) => return Some(data),
                BufferQueueItem::Barrier(done) => {
                    let _ = done.send(());
                }
            }
        }
    }

    /// Try to receive buffered data without blocking
    pub async fn try_recv(&self) -> Option<BufferedData> {
        let mut rx = self.output_rx.write().await;
        loop {
            match rx.try_recv().ok()? {
                BufferQueueItem::Data(data) => return Some(data),
                BufferQueueItem::Barrier(done) => {
                    let _ = done.send(());
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_buffering_disabled() {
        let config = BufferingConfig {
            enabled: false,
            flush_interval_ms: 5,
            max_buffer_size: 1024,
        };

        let bufferer = DataBufferer::new(config);
        bufferer.start_buffering(1).await;

        bufferer.buffer_data(1, b"hello").await;

        let data = bufferer
            .recv()
            .await
            .expect("expected buffered data when buffering is disabled");
        assert_eq!(data.process_id, 1);
        assert_eq!(data.data, b"hello");
    }

    #[tokio::test]
    async fn test_buffering_enabled() {
        let config = BufferingConfig {
            enabled: true,
            flush_interval_ms: 10,
            max_buffer_size: 1024,
        };

        let bufferer = DataBufferer::new(config);
        bufferer.start_buffering(1).await;

        bufferer.buffer_data(1, b"hello").await;
        bufferer.buffer_data(1, b" world").await;

        // Wait for flush
        tokio::time::sleep(Duration::from_millis(20)).await;

        let data = bufferer
            .recv()
            .await
            .expect("expected buffered data after flush interval");
        assert_eq!(data.process_id, 1);
        assert_eq!(data.data, b"hello world");
    }

    #[tokio::test]
    async fn test_max_buffer_size_flush() {
        let config = BufferingConfig {
            enabled: true,
            flush_interval_ms: 1000, // Long interval
            max_buffer_size: 10,     // Small buffer
        };

        let bufferer = DataBufferer::new(config);
        bufferer.start_buffering(1).await;

        // This should trigger immediate flush
        bufferer.buffer_data(1, b"0123456789AB").await;

        let data = bufferer
            .recv()
            .await
            .expect("expected immediate flush when max buffer size is exceeded");
        assert_eq!(data.data.len(), 12);
    }

    #[tokio::test]
    async fn test_concurrent_flushes_and_sync_preserve_order() {
        let config = BufferingConfig {
            enabled: true,
            flush_interval_ms: 1000,
            max_buffer_size: 4096,
        };

        let bufferer = Arc::new(DataBufferer::new(config));
        bufferer.start_buffering(7).await;

        let expected: String = (0..40).map(|i| format!("[{i:02}]")).collect();
        for i in 0..40 {
            bufferer
                .buffer_data(7, format!("[{i:02}]").as_bytes())
                .await;
            if i % 5 == 0 {
                bufferer.flush_buffer(7).await;
            }
        }
        bufferer.stop_buffering(7).await;

        let consumer = Arc::clone(&bufferer);
        let reader = tokio::spawn(async move {
            let mut combined = Vec::new();
            while let Some(item) = consumer.recv_item().await {
                match item {
                    BufferQueueItem::Data(chunk) => combined.extend_from_slice(&chunk.data),
                    BufferQueueItem::Barrier(done) => {
                        let _ = done.send(());
                        break;
                    }
                }
            }
            combined
        });

        bufferer.sync().await;
        let received = reader.await.expect("reader task");
        assert_eq!(String::from_utf8(received).unwrap(), expected);
    }
}
