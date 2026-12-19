use axum::{
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};

include!(concat!(env!("OUT_DIR"), "/embedded_assets.rs"));

pub const STRICT_CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

pub fn harden(mut response: Response, cache_immutable: bool) -> Response {
    let headers = response.headers_mut();
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(if cache_immutable {
            "private, max-age=31536000, immutable"
        } else {
            "no-store"
        }),
    );
    headers.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    headers.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    headers.insert("x-frame-options", HeaderValue::from_static("DENY"));
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(STRICT_CSP),
    );
    response
}

pub fn lookup(path: &str) -> Option<&'static EmbeddedAsset> {
    if path.contains("..") || path.contains('\0') || path.contains('\\') {
        return None;
    }
    let normalized = if path == "/" { "/index.html" } else { path };
    EMBEDDED_ASSETS
        .iter()
        .find(|asset| asset.path == normalized)
}

pub fn serve_embedded(path: &str) -> Option<Response> {
    let asset = lookup(path)?;
    let immutable = asset.path.starts_with("/assets/");
    let response = (
        StatusCode::OK,
        [(header::CONTENT_TYPE, asset.content_type)],
        asset.bytes,
    )
        .into_response();
    Some(harden(response, immutable))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_traversal_paths() {
        assert!(lookup("/../etc/passwd").is_none());
        assert!(lookup("/assets/../../secret").is_none());
        assert!(lookup("/.vite/manifest.json").is_none());
    }
}
