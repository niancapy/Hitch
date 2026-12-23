fn main() {
    println!("cargo::rustc-check-cfg=cfg(web_dist)");
    if std::path::Path::new("../../packages/web/dist/index.html").is_file() {
        println!("cargo::rerun-if-changed=../../packages/web/dist");
        println!("cargo::rerun-if-changed=../../packages/web/dist/index.html");
        println!("cargo::rustc-cfg=web_dist");
    } else {
        // Restoring an existing dist directory can preserve all its original timestamps.
        println!("cargo::rerun-if-changed=../../packages/web");
        println!("cargo::rerun-if-changed=placeholder");
    }
}
