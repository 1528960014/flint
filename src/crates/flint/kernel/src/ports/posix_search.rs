//! Shared command construction for the two authenticated SSH workspace adapters.
use std::path::Path;

use super::{glob_denied, validate_glob_pattern, WorkspaceError, MAX_GREP_BYTES};

const EXCLUDES: &str = "-g '!.git/' -g '!.svn/' -g '!.hg/' -g '!node_modules/' -g '!target/'";
const PRUNE: &str = r"-type d \( -name .git -o -name .svn -o -name .hg -o -name node_modules -o -name target \) -prune -o";

/// Dedicated exit code emitted by `confined_glob` when a path component fails
/// workspace confinement (missing entry, symlink component, or physical escape).
pub const CONFINED_DENIED_EXIT: i32 = 64;

fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

// Keep path handling on the remote POSIX side, even when the client is Windows.
pub fn result_path(root: &str, base: &str, file: &str) -> String {
    let path = if file.starts_with('/') {
        file.to_owned()
    } else {
        format!("{}/{}", base.trim_end_matches('/'), file.strip_prefix("./").unwrap_or(file))
    };
    let prefix = format!("{}/", root.trim_end_matches('/'));
    path.strip_prefix(&prefix).unwrap_or(&path).to_owned()
}

/// Drain the producer even after the output limit: `head` can cause SIGPIPE and
/// hide late traversal errors. POSIX sh lacks pipefail, so send the producer's
/// status through fd 4 (command substitution), and results through fd 3 (SSH).
fn bounded_search(producer: &str, limit: usize) -> String {
    format!(
        r#"(
exec 3>&1
search_rc=$(
    {{
        {{ ( {producer} ); printf '%s' "$?" >&4; }} | awk 'NR <= {limit}' >&3
    }} 4>&1
) || exit $?
exit "${{search_rc:-125}}"
)"#
    )
}

// Only rg and grep use 1 for no matches. Normalize at the call site, never
// around cd, find, or the pipeline (all of which may fail with status 1).
const MATCH_STATUS: &str = r#"rc=$?; if [ "$rc" -eq 1 ]; then exit 0; fi; exit "$rc""#;

/// Check the SSH response before consuming even a partial result set.
pub fn checked_output(
    operation: &str,
    base: &str,
    (stdout, stderr, code): (String, String, i32),
) -> Result<String, WorkspaceError> {
    let diagnostic = stderr.trim();
    if code == 0 && diagnostic.is_empty() {
        return Ok(stdout);
    }
    let detail = if diagnostic.is_empty() {
        "no stderr".to_owned()
    } else {
        diagnostic.chars().take(2048).collect()
    };
    Err(WorkspaceError::Remote(format!(
        "SSH {operation} at {base} failed (exit {code}): {detail}"
    )))
}

/// Check the SSH response from `confined_glob`, distinguishing confinement
/// rejection from remote search/transport errors and clean empty matches.
pub fn checked_confined_output(
    base: &str,
    (stdout, stderr, code): (String, String, i32),
) -> Result<String, WorkspaceError> {
    if code == CONFINED_DENIED_EXIT && stderr.trim().is_empty() {
        return Err(glob_denied());
    }
    checked_output("glob", base, (stdout, stderr, code))
}

fn glob_dir_search(pat: &str, fallback: &str) -> String {
    format!(
        "if command -v rg >/dev/null 2>&1; then \
         rg --files --hidden -g {pat} {EXCLUDES} .; {MATCH_STATUS}; \
         else find . {PRUNE} -type f {fallback} -print; fi"
    )
}

pub fn glob(base: &str, pattern: &str, limit: usize) -> Result<String, WorkspaceError> {
    validate_glob_pattern(pattern).map_err(|e| WorkspaceError::InvalidPath(e.into()))?;
    let base = quote(base);
    let pat = quote(pattern);
    let name = quote(pattern.strip_prefix("**/").unwrap_or(pattern));
    let fallback = if pattern.starts_with("**/") {
        format!(r"\( -path './'{pat} -o -path './'{name} \)")
    } else {
        format!("-path './'{pat}")
    };
    let dir_search = glob_dir_search(&pat, &fallback);
    let producer = format!(
        "if [ -f {base} ]; then find {base} -type f -name {name} -print; \
         else cd {base} || exit $?; {dir_search}; fi"
    );
    Ok(bounded_search(&producer, limit))
}

/// Validate POSIX workspace confinement and build a single remote command that
/// atomically verifies each component (no symlinks, physical `pwd -P` stays
/// under `root`) and executes the glob search in the same shell process.
/// Eliminates the TOCTOU window of separate check + search SSH calls.
pub fn confined_glob(
    root: &Path,
    subdir: &Path,
    pattern: &str,
    limit: usize,
) -> Result<(String, String), WorkspaceError> {
    validate_glob_pattern(pattern).map_err(|e| WorkspaceError::InvalidPath(e.into()))?;
    let root_raw = root.to_str().ok_or_else(glob_denied)?;
    if !root_raw.starts_with('/') || root_raw.contains('\\') || root_raw.trim() != root_raw {
        return Err(glob_denied());
    }
    let root_trimmed = root_raw.trim_end_matches('/');
    let root_dir = if root_trimmed.is_empty() { "/" } else { root_trimmed };

    let raw = subdir.to_str().ok_or_else(glob_denied)?;
    if raw.contains(['\\', ':'])
        || raw.chars().any(char::is_control)
        || raw.starts_with("//")
    {
        return Err(glob_denied());
    }
    let relative = if raw == root_dir || (!root_trimmed.is_empty() && raw == root_trimmed) {
        ""
    } else if raw.starts_with('/') {
        if root_trimmed.is_empty() {
            raw.strip_prefix('/').ok_or_else(glob_denied)?
        } else {
            raw.strip_prefix(root_trimmed)
                .and_then(|s| s.strip_prefix('/'))
                .ok_or_else(glob_denied)?
        }
    } else {
        raw
    };

    let mut base = root_trimmed.to_owned();
    let mut parts: Vec<&str> = Vec::new();
    for part in relative.split('/') {
        match part {
            "" | "." => continue,
            ".." => return Err(glob_denied()),
            _ => {}
        }
        base.push('/');
        base.push_str(part);
        parts.push(part);
    }
    if base.is_empty() {
        base.push('/');
    }
    if base.trim_end() != base {
        return Err(glob_denied());
    }

    let pat = quote(pattern);
    let name = quote(pattern.strip_prefix("**/").unwrap_or(pattern));
    let fallback = if pattern.starts_with("**/") {
        format!(r"\( -path './'{pat} -o -path './'{name} \)")
    } else {
        format!("-path './'{pat}")
    };
    let dir_search = glob_dir_search(&pat, &fallback);
    let root_q = quote(root_dir);
    let base_q = quote(&base);
    let denied = CONFINED_DENIED_EXIT;

    let mut producer = format!(
        "cd {root_q} || exit $?; \
         root_real=$(pwd -P) || exit $?; \
         if [ \"$root_real\" = / ]; then root_prefix=/; else root_prefix=\"$root_real/\"; fi; "
    );

    if let Some((last, intermediate)) = parts.split_last() {
        for part in intermediate {
            let p_q = quote(part);
            producer.push_str(&format!(
                "p='./'{p_q}; \
                 [ ! -L \"$p\" ] && [ -d \"$p\" ] && cd -P -- \"$p\" || exit {denied}; \
                 cur=$(pwd -P) || exit {denied}; \
                 cur_slash=\"$cur/\"; if [ \"${{cur_slash#\"$root_prefix\"}}\" = \"$cur_slash\" ]; then exit {denied}; fi; "
            ));
        }
        let last_q = quote(last);
        producer.push_str(&format!(
            "last='./'{last_q}; \
             [ ! -L \"$last\" ] && [ -e \"$last\" ] || exit {denied}; \
             if [ -f \"$last\" ]; then \
               find \"$last\" -type f -name {name} -exec printf '%s\\n' {base_q} \\; ; \
             elif [ -d \"$last\" ]; then \
               cd -P -- \"$last\" || exit {denied}; \
               cur=$(pwd -P) || exit {denied}; \
               cur_slash=\"$cur/\"; if [ \"${{cur_slash#\"$root_prefix\"}}\" = \"$cur_slash\" ]; then exit {denied}; fi; \
               {dir_search}; \
             else exit {denied}; fi"
        ));
    } else {
        producer.push_str(&dir_search);
    }

    Ok((base, bounded_search(&producer, limit)))
}

pub fn grep(base: &str, pattern: &str, limit: usize) -> String {
    let base = quote(base);
    let pat = quote(pattern);
    let over = MAX_GREP_BYTES + 1;
    // Normalize each grep batch before find aggregates -exec failures. Pass
    // the pattern as an argument, never as part of the nested shell script.
    let batch = quote(&format!(r#"grep -IHnE -e "$@"; {MATCH_STATUS}"#));
    let fallback = format!(
        "-type f -size -{over}c -exec sh -c {batch} grep {pat} {{}} +"
    );
    let producer = format!(
        "if [ -f {base} ]; then find {base} {fallback}; \
         else cd {base} || exit $?; if command -v rg >/dev/null 2>&1; then \
         rg --hidden {EXCLUDES} --max-filesize {MAX_GREP_BYTES} -n -H --no-heading --color=never -e {pat} .; {MATCH_STATUS}; \
         else sh -c {batch} grep {pat} /dev/null || exit $?; find . {PRUNE} {fallback}; fi; fi"
    );
    bounded_search(&producer, limit)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn run(script: &str) -> (String, String, i32) {
        let output = std::process::Command::new("/bin/sh")
            .args(["-c", script])
            .output()
            .unwrap();
        (
            String::from_utf8_lossy(&output.stdout).into_owned(),
            String::from_utf8_lossy(&output.stderr).into_owned(),
            output.status.code().unwrap(),
        )
    }

    #[cfg(unix)]
    #[test]
    fn preserves_producer_errors_after_limit_and_distinguishes_empty_rg() {
        for cmd in [glob("/", "**/*.rs", 1).unwrap(), grep("/", "needle", 1)] {
            let empty = run(&format!("rg() {{ return 1; }}; find() {{ return 9; }}; {cmd}"));
            assert_eq!(checked_output("search", "/", empty).unwrap(), "");

            let partial = run(&format!(
                "rg() {{ echo first; echo second; echo denied >&2; return 2; }}; {cmd}"
            ));
            assert_eq!(partial, ("first\n".into(), "denied\n".into(), 2));
            assert!(checked_output("search", "/", partial).is_err());

            let failed = run(&format!(
                "command() {{ return 1; }}; find() {{ return 1; }}; {cmd}"
            ));
            assert_eq!(failed.2, 1);
            assert!(checked_output("search", "/", failed).is_err());
        }
    }

    #[cfg(unix)]
    #[test]
    fn failed_cd_and_invalid_fallback_regex_are_not_empty_searches() {
        let missing = "/dev/null/not-a-directory";
        for cmd in [glob(missing, "**/*.rs", 1).unwrap(), grep(missing, "x", 1)] {
            let result = run(&cmd);
            assert_ne!(result.2, 0);
            assert!(!result.1.is_empty());
        }
        let file = concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml");
        let empty = run(&grep(file, "^flint-no-such-line$", 1));
        assert_eq!(checked_output("grep", file, empty).unwrap(), "");
        let invalid = run(&grep(file, "[", 1));
        assert!(checked_output("grep", file, invalid).is_err());
    }

    #[test]
    fn scoped_ssh_search_quotes_arguments_and_never_retries_empty_rg() {
        let base = "/repo/a'b";
        for cmd in [glob(base, "**/*.rs", 4).unwrap(), grep(base, "it's", 4)] {
            assert!(cmd.contains(r"cd '/repo/a'\''b'"));
            assert!(cmd.contains("-prune"));
            assert!(cmd.contains(EXCLUDES));
            assert_eq!(cmd.matches("command -v rg").count(), 1);
            assert!(cmd.contains("awk 'NR <= 4'"));
            assert!(!cmd.contains("| head"));
        }
        assert_eq!(result_path("/repo", base, "./lib.rs"), "a'b/lib.rs");
        assert_eq!(result_path("/repo", base, base), "a'b");
        assert_eq!(result_path("/repo", "/repo2", "a"), "/repo2/a");
    }

    #[test]
    fn confined_glob_validates_posix_components_and_builds_single_command() {
        let root = Path::new("/srv/repo");
        for bad in [
            "/srv/repo2",
            "../other",
            "/srv/repo/../other",
            r"..\other",
            "C:/repo",
            "//host/share",
            "link /.",
        ] {
            assert!(confined_glob(root, Path::new(bad), "**/*.rs", 10).is_err(), "{bad}");
        }
        for path in ["./src/a'b", "/srv/repo/src/a'b"] {
            let (base, cmd) = confined_glob(root, Path::new(path), "**/*.rs", 10).unwrap();
            assert_eq!(base, "/srv/repo/src/a'b");
            assert!(cmd.contains("cd '/srv/repo'"));
            assert!(cmd.contains("p='./''src'"));
            assert!(cmd.contains("last='./''a'\\''b'"));
            assert!(cmd.contains("pwd -P"));
            assert_eq!(cmd.matches("command -v rg").count(), 1);
        }
        assert!(matches!(
            checked_confined_output("/srv/repo/link", (String::new(), String::new(), CONFINED_DENIED_EXIT)),
            Err(WorkspaceError::InvalidPath(_))
        ));
        assert!(matches!(
            checked_confined_output("/srv/repo/src", (String::new(), "denied".into(), CONFINED_DENIED_EXIT)),
            Err(WorkspaceError::Remote(msg)) if msg.contains("denied")
        ));
    }

    #[cfg(unix)]
    #[test]
    fn confined_glob_atomically_denies_symlinks_and_searches_valid_targets_in_one_call() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("repo");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(root.join("src/nested")).unwrap();
        std::fs::create_dir_all(outside.join("nested")).unwrap();
        std::fs::write(root.join("src/nested/lib.rs"), "fn main() {}\n").unwrap();
        std::fs::write(outside.join("nested/secret.rs"), "secret\n").unwrap();
        symlink(&outside, root.join("link")).unwrap();
        symlink(outside.join("nested/secret.rs"), root.join("file_link.rs")).unwrap();

        for denied_path in ["link", "link/nested", "file_link.rs", "missing"] {
            let (base, cmd) = confined_glob(&root, Path::new(denied_path), "**/*.rs", 10).unwrap();
            let err = checked_confined_output(&base, run(&cmd)).unwrap_err();
            assert!(
                matches!(err, WorkspaceError::InvalidPath(_)),
                "expected InvalidPath for {denied_path}, got {err:?}"
            );
        }

        // Valid directory target: check + search in one single sh invocation.
        let (base, cmd) = confined_glob(&root, Path::new("src"), "**/*.rs", 10).unwrap();
        let out = checked_confined_output(&base, run(&cmd)).unwrap();
        let found: Vec<String> = out
            .lines()
            .map(|f| result_path(root.to_str().unwrap(), &base, f.trim()))
            .collect();
        assert_eq!(found, vec!["src/nested/lib.rs"]);

        // Valid directory with zero matches succeeds cleanly.
        let (base, cmd) = confined_glob(&root, Path::new("src"), "**/*.nomatch", 10).unwrap();
        let out = checked_confined_output(&base, run(&cmd)).unwrap();
        assert_eq!(out, "");

        // Valid file target returns workspace-relative path in one single sh invocation.
        let (base, cmd) = confined_glob(&root, Path::new("src/nested/lib.rs"), "**/*.rs", 10).unwrap();
        let out = checked_confined_output(&base, run(&cmd)).unwrap();
        let found: Vec<String> = out
            .lines()
            .map(|f| result_path(root.to_str().unwrap(), &base, f.trim()))
            .collect();
        assert_eq!(found, vec!["src/nested/lib.rs"]);
    }
}
