use reqwest::{Client, Method};
use std::{env, time::Duration};
use tauri::{webview::NewWindowResponse, AppHandle, State, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;

struct Gateway {
    client: Client,
    token: String,
}

#[derive(serde::Serialize)]
struct Reply {
    status: u16,
    body: String,
}

// The renderer supplies a relative Workbench path, never an origin, headers or credentials.
// The paired Java listener checks the method against the authoritative route table.
fn allowed(path: &str, method: &str, body: Option<&str>) -> bool {
    if !matches!(method, "GET" | "POST" | "PATCH" | "DELETE")
        || (method == "GET" && body.is_some())
        || body.is_some_and(|s| s.len() > 102_400)
        || path.len() > 4096
        || path.contains(['#', '\\'])
        || path.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return false;
    }
    if path == "/health" {
        return method == "GET";
    }
    let route = path.split('?').next().unwrap_or_default();
    let Some(api) = route.strip_prefix("/api/") else {
        return false;
    };
    let mut parts = api.split('/');
    matches!(
        parts.next(),
        Some(
            "workbench"
                | "connections"
                | "model-sources"
                | "provider-discovery"
                | "executions"
                | "pipelines"
        )
    ) && parts.all(|s| {
        !matches!(s, "" | "." | "..")
            && s.replace("%3A", ":")
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._:@-".contains(&b))
    })
}

#[tauri::command]
async fn gateway_request(
    gateway: State<'_, Gateway>,
    path: String,
    method: String,
    body: Option<String>,
) -> Result<Reply, &'static str> {
    if !allowed(&path, &method, body.as_deref()) {
        return Err("Unsupported Workbench request");
    }
    let method = Method::from_bytes(method.as_bytes()).map_err(|_| "Invalid method")?;
    let mut request = gateway
        .client
        .request(method, format!("http://127.0.0.1:7315/desktop{path}"))
        .header("Origin", "tauri://localhost")
        .bearer_auth(&gateway.token);
    if let Some(json) = body {
        request = request
            .header("Content-Type", "application/json")
            .body(json);
    }
    let mut response = request
        .send()
        .await
        .map_err(|_| "Desktop gateway unavailable")?;
    let status = response.status().as_u16();
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "Gateway read failed")? {
        if bytes.len() + chunk.len() > 8 * 1024 * 1024 {
            return Err("Gateway response too large");
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(Reply {
        status,
        body: String::from_utf8(bytes).map_err(|_| "Invalid gateway response")?,
    })
}

#[tauri::command]
async fn choose_folder(app: AppHandle) -> Result<Option<String>, &'static str> {
    let selection =
        tauri::async_runtime::spawn_blocking(move || app.dialog().file().blocking_pick_folder())
            .await
            .map_err(|_| "Folder picker unavailable")?;
    selection
        .map(|file| {
            file.into_path()
                .ok()
                .filter(|p| p.is_absolute())
                .and_then(|p| p.into_os_string().into_string().ok())
                .ok_or("Invalid folder path")
        })
        .transpose()
}

#[tauri::command]
fn notify_attention(window: WebviewWindow) -> Result<(), &'static str> {
    if !window.is_focused().unwrap_or(true) {
        window
            .notification()
            .builder()
            .title("Tenvyr")
            .body("A run is waiting for your decision.")
            .show()
            .map_err(|_| "Notifications unavailable")?;
    }
    Ok(())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let token = env::var("TENVYR_DESKTOP_TOKEN").unwrap_or_default();
    if token.len() != 64
        || !token
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(
            "Set TENVYR_DESKTOP_TOKEN to the paired gateway's 32-byte lowercase hex token".into(),
        );
    }
    // Keep the credential out of child processes such as WebKit.
    env::remove_var("TENVYR_DESKTOP_TOKEN");
    let client = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(35))
        .build()?;
    tauri::Builder::default()
        .manage(Gateway { client, token })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![
            gateway_request,
            choose_folder,
            notify_attention
        ])
        .setup(|app| {
            WebviewWindowBuilder::from_config(app, &app.config().app.windows[0])?
                .on_navigation(|url| {
                    url.scheme() == "tauri"
                        && url.host_str() == Some("localhost")
                        && url.port().is_none()
                        && matches!(url.path(), "/" | "/index.html")
                })
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restrict_renderer_requests() {
        for path in [
            "/health",
            "/api/workbench/executions?page=1",
            "/api/connections/conn%3Aworker",
        ] {
            assert!(allowed(path, "GET", None));
        }
        assert!(allowed(
            "/api/workbench/commands/create-workspace",
            "POST",
            Some("{}")
        ));
        for path in [
            "https://example.org/",
            "//example.org",
            "/api/fs/dirs",
            "/api/webhooks/execution-update",
            "/socket.io/",
            "/api/workbench/../fs",
            "/api/workbench/%2E%2E",
            "/api/executions/x%2Fy",
            "/api/workbench#x",
        ] {
            assert!(!allowed(path, "GET", None));
        }
        assert!(!allowed("/health", "POST", None));
        assert!(!allowed("/api/connections", "GET", Some("{}")));
        assert!(!allowed("/api/connections", "TRACE", None));
        assert!(!allowed(
            "/api/connections",
            "POST",
            Some(&"x".repeat(102_401))
        ));
    }
}
