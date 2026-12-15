// On Windows, give Tandem Listener.exe the same icon as Tandem Console.exe, and
// the application manifest that asks for Common Controls 6.
//
// The manifest is not optional. The tray menu (muda, through tray-icon) imports
// TaskDialogIndirect from comctl32.dll, which only Common Controls 6 has.
// Without the manifest Windows loads the old comctl32 and refuses to start the
// exe: "The procedure entry point TaskDialogIndirect could not be located"
// (Tandem 1.6.0). Tandem Console.exe gets the same manifest from tauri-build.
// scripts/check-windows-exes.sh fails the build if an exe lacks it.
const MANIFEST: &str = r#"<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <dependency>
    <dependentAssembly>
      <assemblyIdentity
        type="win32"
        name="Microsoft.Windows.Common-Controls"
        version="6.0.0.0"
        processorArchitecture="*"
        publicKeyToken="6595b64144ccf1df"
        language="*"
      />
    </dependentAssembly>
  </dependency>
</assembly>
"#;

fn main() {
    println!("cargo:rerun-if-changed=../console/src-tauri/icons/icon.ico");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        let mut res = tauri_winres::WindowsResource::new();
        res.set_icon("../console/src-tauri/icons/icon.ico");
        res.set("FileDescription", "Tandem Listener");
        res.set("ProductName", "Tandem");
        res.set_manifest(MANIFEST);
        res.compile().expect("cannot embed the icon and manifest of Tandem Listener.exe");
    }
}
