fn main() {
    let manifest = tauri_build::AppManifest::new().commands(&[
        "gateway_request",
        "choose_folder",
        "notify_attention",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("build Tenvyr desktop permissions");
}
