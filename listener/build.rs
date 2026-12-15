// On Windows, give Tandem Listener.exe the same icon as Tandem Console.exe.
fn main() {
    println!("cargo:rerun-if-changed=../console/src-tauri/icons/icon.ico");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        let mut res = tauri_winres::WindowsResource::new();
        res.set_icon("../console/src-tauri/icons/icon.ico");
        res.set("FileDescription", "Tandem Listener");
        res.set("ProductName", "Tandem");
        res.compile().expect("cannot embed the icon of Tandem Listener.exe");
    }
}
