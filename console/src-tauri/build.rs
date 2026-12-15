use std::path::Path;
use std::process::Command;

fn main() {
    commit();
    tauri_build::build()
}

/// Hands the commit the console is built from to the code as TANDEM_COMMIT, so
/// the window can say which build it is. Left out when git or the repository
/// is not there; the window then shows the version alone.
fn commit() {
    let git = |args: &[&str]| {
        Command::new("git")
            .args(args)
            .output()
            .ok()
            .filter(|out| out.status.success())
            .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
            .filter(|text| !text.is_empty())
    };
    if let Some(hash) = git(&["rev-parse", "--short=7", "HEAD"]) {
        println!("cargo:rustc-env=TANDEM_COMMIT={hash}");
    }
    // Look again after a commit or a checkout. A path that is not there would
    // make every build run this again, so only existing ones are named.
    let branch = git(&["symbolic-ref", "-q", "HEAD"]);
    let mut watch = vec![git(&["rev-parse", "--git-path", "HEAD"]), git(&["rev-parse", "--git-path", "packed-refs"])];
    if let Some(branch) = branch {
        watch.push(git(&["rev-parse", "--git-path", &branch]));
    }
    for path in watch.into_iter().flatten() {
        if Path::new(&path).exists() {
            println!("cargo:rerun-if-changed={path}");
        }
    }
}
