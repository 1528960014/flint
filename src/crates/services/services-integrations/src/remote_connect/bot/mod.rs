//! Pure IM protocol provider layer for Remote Connect.
//!
//! Currently exposes only the zero-engine-coupling Weixin iLink protocol client.
//! Product orchestration, single-owner isolation, and session routing live in
//! `flint-daemon-rpc`.

pub mod weixin;

pub use super::detect_remote_mime_type;
pub use weixin::{
    sanitize_text_for_weixin, weixin_qr_poll, weixin_qr_start, weixin_reply_count, TypingHandle,
    WeixinConfig, WeixinFileContent, WeixinInboundFile, WeixinIncomingImage, WeixinProviderClient,
    WeixinPushQuotaLedger, WeixinQrPollResponse, WeixinQrPollStatus, WeixinQrStartResponse,
    WeixinSendFailure, MAX_INBOUND_FILES, MAX_INBOUND_IMAGES, MAX_TEXT_CHUNK,
    MAX_WEIXIN_FILE_BYTES, WEIXIN_PROACTIVE_QUOTA_ERRCODE, WEIXIN_PROACTIVE_QUOTA_MAX,
    WEIXIN_SESSION_EXPIRED_ERRCODE,
};
