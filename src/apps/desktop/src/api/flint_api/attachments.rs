use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::Path;

use anyhow::{anyhow, bail, ensure, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use openbitfun_core::agentic::image_analysis::ImageContextData;
use openbitfun_core::flint_items::CommentImage;
use tempfile::{Builder, TempPath};
use uuid::Uuid;

pub(super) const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;

pub(super) fn stage_image(dir: &Path, image: ImageContextData) -> Result<(CommentImage, TempPath)> {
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
