//! Human-side lifecycle hooks (`on_session_start`, `pre_bash`, `post_bash`, `post_turn`).
//!
//! Each hook receives a JSON event object on stdin. A non-zero exit from `pre_bash` blocks the
//! command and returns stderr (or stdout) to the model as the refusal reason; observational hooks
//! never fail a turn.

use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use crate::config::{HookSpec, HooksConfig};
use crate::shell::{detect_shell, ShellFlavor};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HookEvent {
    OnSessionStart,
    PreBash,
    PostBash,
    PostTurn,
}

impl HookEvent {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::OnSessionStart => "on_session_start",
            Self::PreBash => "pre_bash",
            Self::PostBash => "post_bash",
            Self::PostTurn => "post_turn",
        }
    }
}

/// Run all configured hooks for `event`.
/// When `blocking` is true (`pre_bash`), returns `Some(reason)` on the first non-zero exit/error.
pub async fn run_hooks(
    hooks: &HooksConfig,
    event: HookEvent,
    mut payload: serde_json::Map<String, Value>,
    cwd: Option<&Path>,
    blocking: bool,
) -> Option<String> {
    let specs: &[HookSpec] = match event {
        HookEvent::OnSessionStart => &hooks.on_session_start,
        HookEvent::PreBash => &hooks.pre_bash,
        HookEvent::PostBash => &hooks.post_bash,
        HookEvent::PostTurn => &hooks.post_turn,
    };
    if specs.is_empty() {
        return None;
    }

    payload.insert("event".to_string(), json!(event.as_str()));
    let body = format!(
        "{}\n",
        serde_json::to_string(&Value::Object(payload)).unwrap_or_else(|_| "{}".to_string())
    );
    let shell = detect_shell(None);

    for spec in specs {
        let cmd_str = spec.command();
        if cmd_str.is_empty() {
            continue;
        }
        let mut cmd = Command::new(&shell.program);
        match shell.flavor {
            ShellFlavor::Bash => {
                cmd.arg("-lc").arg(cmd_str);
            }
            ShellFlavor::PowerShell => {
                cmd.args(["-NoProfile", "-NonInteractive", "-Command", cmd_str]);
            }
        }
        if let Some(dir) = cwd.filter(|d| d.is_dir()) {
            cmd.current_dir(dir);
        }
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(err) => {
                if blocking {
                    return Some(format!("hook could not run ({err})"));
                }
                continue;
            }
        };

        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(body.as_bytes()).await;
            let _ = stdin.shutdown().await;
        }

        let timeout = Duration::from_secs_f64(spec.timeout_s());
        match tokio::time::timeout(timeout, child.wait_with_output()).await {
            Ok(Ok(output)) => {
                if blocking && !output.status.success() {
                    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
                    let msg = if !stderr.is_empty() { stderr } else { stdout };
                    if !msg.is_empty() {
                        let truncated: String = msg.chars().take(1000).collect();
                        return Some(truncated);
                    }
                    return Some(format!(
                        "hook exited with status {}",
                        output.status.code().unwrap_or(-1)
                    ));
                }
            }
            Ok(Err(err)) => {
                if blocking {
                    return Some(format!("hook could not run ({err})"));
                }
            }
            Err(_) => {
                if blocking {
                    return Some(format!("hook timed out after {:.0}s", spec.timeout_s()));
                }
            }
        }
    }
    None
}
