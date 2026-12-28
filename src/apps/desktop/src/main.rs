// Keep secondary launches from flashing a console window before the single-instance
// plugin redirects them back to the existing desktop process.
#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

fn main() {
    #[cfg(windows)]
    flint_kernel::browser_guard::dispatch();
    // Tokio reads this value while creating its worker threads. Setting it in
    // the async body is too late, because the runtime has already been built.
    std::env::set_var("RUST_MIN_STACK", "8388608"); // 8 MiB worker stacks
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .expect("failed to build Tokio runtime");
    #[cfg(windows)]
    flint_kernel::browser_guard::startup_sweep();
    runtime.block_on(openbitfun_desktop_lib::run());
    #[cfg(windows)]
    flint_kernel::browser_guard::retire_runtime();
}

#[cfg(test)]
mod tests {
    use openbitfun_desktop_lib::spark_protocol::{valid_spark_id, SparkProtocol};
    use openbitfun_core::spark::SparkStorageLayout;

    #[test]
    fn spark_protocol_serves_isolated_origin_and_blocks_private_files() {
        assert!(valid_spark_id("demo-spark_1"));
        assert!(!valid_spark_id("../escape"));
        let root = tempfile::tempdir().unwrap();
        let layout = SparkStorageLayout::new(root.path(), "demo-spark_1");
        std::fs::create_dir_all(layout.app_dir().join("assets")).unwrap();
        std::fs::write(
            layout.compiled_path(),
            "<!doctype html><html><body><script>localStorage.setItem('a','1')</script></body></html>",
        )
        .unwrap();
        std::fs::write(layout.app_dir().join("assets/icon.svg"), "<svg/>").unwrap();
        std::fs::write(layout.app_dir().join("data.db"), "private").unwrap();

        let protocol = SparkProtocol::new(root.path().to_path_buf());
        let ok = protocol.respond("GET", "spark://demo-spark_1.localhost/?v=1", "");
        assert_eq!(ok.status, 200);
        assert!(String::from_utf8_lossy(&ok.body).contains("localStorage.setItem"));
        assert_eq!(
            protocol
                .respond("GET", "spark://demo-spark_1.localhost/assets/icon.svg", "")
                .status,
            200
        );
        assert_eq!(
            protocol
                .respond("GET", "spark://demo-spark_1.localhost/data.db", "")
                .status,
            404
        );
        assert_eq!(
            protocol
                .respond("GET", "spark://demo-spark_1.localhost/assets/../data.db", "")
                .status,
            400
        );
    }
}
