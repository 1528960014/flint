use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::Path;

use anyhow::{anyhow, bail, ensure, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use crate::{CommentImage, ItemEvent, ItemKey, ItemStore};
use tempfile::{Builder, TempPath};
use uuid::Uuid;

pub const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;

fn stage_image(dir: &Path, image: CommentImageInput) -> Result<(CommentImage, TempPath)> {
    let source = image.image_path.as_deref().map(Path::new);
    let data = image
        .data_url
        .as_deref()
        .map(|url| {
            let (header, payload) = url
                .split_once(',')
                .ok_or_else(|| anyhow!("Invalid image data URL"))?;
            let mime = header
                .strip_prefix("data:")
                .and_then(|header| header.strip_suffix(";base64"))
                .ok_or_else(|| anyhow!("Expected a base64 image data URL"))?;
            ensure!(
                payload.len() <= MAX_IMAGE_BYTES.div_ceil(3) * 4,
                "Image exceeds 20 MB"
            );
            Ok::<_, anyhow::Error>((mime, payload))
        })
        .transpose()?;
    let mime = data.map_or(image.mime_type.as_str(), |(mime, _)| mime);
    let suffix = match mime {
        "image/png" => ".png",
        "image/jpeg" => ".jpg",
        "image/gif" => ".gif",
        "image/webp" => ".webp",
        "image/bmp" => ".bmp",
        "text/plain" => ".txt",
        _ => bail!("Unsupported comment image type: {mime}"),
    };
    fs::create_dir_all(dir)?;
    let mut file = Builder::new()
        .prefix(&Uuid::new_v4().to_string())
        .rand_bytes(0)
        .suffix(suffix)
        .tempfile_in(dir)?;
    let bytes = if let Some((_, payload)) = data {
        let decoded = STANDARD.decode(payload)?;
        ensure!(decoded.len() <= MAX_IMAGE_BYTES, "Image exceeds 20 MB");
        file.write_all(&decoded)?;
        decoded.len() as u64
    } else {
        let source = source.ok_or_else(|| anyhow!("Image requires a data URL or a stored path"))?;
        ensure!(source.is_absolute(), "Stored image path must be absolute");
        let metadata = fs::metadata(source)?;
        ensure!(metadata.is_file(), "Stored image path must point to a file");
        ensure!(
            metadata.len() <= MAX_IMAGE_BYTES as u64,
            "Image exceeds 20 MB"
        );
        let bytes = io::copy(
            &mut File::open(source)?.take(MAX_IMAGE_BYTES as u64 + 1),
            &mut file,
        )?;
        ensure!(bytes <= MAX_IMAGE_BYTES as u64, "Image exceeds 20 MB");
        bytes
    };
    ensure!(bytes > 0, "Image is empty");
    file.as_file().sync_all()?;
    let name = image
        .metadata
        .as_ref()
        .and_then(|m| {
            m["name"]
                .as_str()
                .or_else(|| m["imageName"].as_str())
                .or_else(|| m["image_name"].as_str())
        })
        .and_then(|name| Path::new(name).file_name())
        .or_else(|| source.and_then(Path::file_name))
        .unwrap_or_else(|| file.path().file_name().expect("generated image filename"));
    let saved = CommentImage {
        path: file
            .path()
            .to_str()
            .ok_or_else(|| anyhow!("Image path is not UTF-8"))?
            .to_owned(),
        name: name.to_string_lossy().into_owned(),
        bytes,
        mime: mime.to_owned(),
    };
    Ok((saved, file.into_temp_path()))
}

#[derive(Debug, serde::Deserialize)]
pub struct CommentImageInput {
    #[serde(alias = "imagePath")]
    pub image_path: Option<String>,
    #[serde(alias = "dataUrl")]
    pub data_url: Option<String>,
    #[serde(alias = "mimeType")]
    pub mime_type: String,
    pub metadata: Option<serde_json::Value>,
}

pub fn post_comment(
    store: &ItemStore, user_data_dir: &Path, item_id: &str, author: &str, body: &str,
    question_id: Option<&str>, request_id: Option<&str>, sources: Vec<CommentImageInput>,
) -> Result<ItemEvent> {
    ensure!(sources.len() <= 16, "Too many comment attachments");
    anyhow::ensure!(
        matches!(author, "owner" | "agent" | "worker" | "system"),
        "Invalid item author"
    );
    let mut files = Vec::new();
    let mut images = Vec::new();
    if !sources.is_empty() {
        // Avoid reading or copying any data again on a retry. The transaction
        // below still deduplicates concurrent requests that both stage files.
        if let Some(id) = request_id {
            if let Some(event) = store.comment_by_request(item_id, id)? {
                return Ok(event);
            }
        }
        let item_id = uuid::Uuid::parse_str(item_id)?;
        let dir = user_data_dir
            .join("flint_items")
            .join("attachments")
            .join(item_id.to_string());
        for image in sources {
            let (image, file) = stage_image(&dir, image)?;
            images.push(image);
            files.push(file);
        }
    }
    let event = store.comment(
        &ItemKey::Id(item_id.into()),
        author,
        body,
        question_id,
        request_id,
        &images,
    )?;
    if let Some(first) = images.first() {
        let committed_path = event
            .metadata
            .as_ref()
            .and_then(|m| m["images"][0]["path"].as_str());
        if committed_path == Some(first.path.as_str()) {
            for mut file in files {
                file.disable_cleanup(true);
            }
        }
    }
    Ok(event)
}
