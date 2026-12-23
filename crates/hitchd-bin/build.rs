fn main() {
    println!("cargo::rustc-check-cfg=cfg(web_dist)");
    println!("cargo::rerun-if-changed=../../packages/web/dist");
    if std::path::Path::new("../../packages/web/dist").is_dir() {
        println!("cargo::rustc-cfg=web_dist");
    }
}
