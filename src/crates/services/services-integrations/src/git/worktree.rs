use super::types::GitWorktreeInfo;

/// Parses `git worktree list --porcelain` output.
pub fn parse_worktree_list(output: &str) -> Vec<GitWorktreeInfo> {
    let mut worktrees = Vec::new();
    let mut current_worktree: Option<GitWorktreeInfo> = None;

    for line in output.lines() {
        if line.starts_with("worktree ") {
            if let Some(wt) = current_worktree.take() {
                worktrees.push(wt);
            }
            let path = line.strip_prefix("worktree ").unwrap_or("").to_string();
            current_worktree = Some(GitWorktreeInfo {
                path,
                branch: None,
                head: String::new(),
                is_main: false,
                is_locked: false,
                is_prunable: false,
            });
        } else if let Some(ref mut wt) = current_worktree {
            if line.starts_with("HEAD ") {
                wt.head = line.strip_prefix("HEAD ").unwrap_or("").to_string();
            } else if line.starts_with("branch ") {
                let branch_ref = line.strip_prefix("branch ").unwrap_or("");
                let branch_name = branch_ref
                    .strip_prefix("refs/heads/")
                    .unwrap_or(branch_ref)
                    .to_string();
                wt.branch = Some(branch_name);
            } else if line == "bare" {
                wt.is_main = true;
            } else if line == "locked" || line.starts_with("locked ") {
                wt.is_locked = true;
            } else if line == "prunable" || line.starts_with("prunable ") {
                wt.is_prunable = true;
            }
        }
    }

    if let Some(wt) = current_worktree {
        worktrees.push(wt);
    }

    if let Some(first) = worktrees.first_mut() {
        if !first.is_main {
            first.is_main = true;
        }
    }

    worktrees
}

#[cfg(test)]
mod tests {
    use super::parse_worktree_list;
    use crate::git::{dedupe_task_branch_name, sanitize_worktree_task_slug};

    #[test]
    fn parses_lock_and_prunable_reasons() {
        let worktrees = parse_worktree_list(
            "worktree /repo\nHEAD 1111111111111111111111111111111111111111\nbranch refs/heads/main\n\n\
             worktree /repo/missing\nHEAD 2222222222222222222222222222222222222222\n\
             detached\nlocked in use\nprunable gitdir file points to non-existent location\n",
        );

        assert_eq!(worktrees.len(), 2);
        assert!(worktrees[0].is_main);
        assert!(worktrees[1].is_locked);
        assert!(worktrees[1].is_prunable);
    }

    #[test]
    fn parses_windows_paths_with_spaces() {
        let worktrees = parse_worktree_list(
            "worktree C:/Users/Dev/My Project\nHEAD 1111111111111111111111111111111111111111\n\
             branch refs/heads/feature/x\n\n\
             worktree D:/data/repos/flint wt 2\nHEAD 2222222222222222222222222222222222222222\n\
             detached\n",
        );

        assert_eq!(worktrees.len(), 2);
        assert_eq!(worktrees[0].path, "C:/Users/Dev/My Project");
        assert_eq!(worktrees[0].branch.as_deref(), Some("feature/x"));
        assert_eq!(worktrees[1].path, "D:/data/repos/flint wt 2");
        assert!(worktrees[1].branch.is_none());
    }

    #[test]
    fn parses_bare_worktrees() {
        let worktrees = parse_worktree_list(
            "worktree /srv/repo.git\nbare\n\n\
             worktree /srv/checkout\nHEAD 1111111111111111111111111111111111111111\n\
             branch refs/heads/main\n",
        );

        assert_eq!(worktrees.len(), 2);
        // A bare repository IS the main worktree; its linked checkout is not.
        assert!(worktrees[0].is_main);
        assert!(!worktrees[1].is_main);
        assert_eq!(worktrees[1].branch.as_deref(), Some("main"));
    }

    #[test]
    fn task_slugs_are_branch_safe_and_lowercased() {
        assert_eq!(
            sanitize_worktree_task_slug("Fix the Login Bug!").as_deref(),
            Some("fix-the-login-bug")
        );
        assert_eq!(
            sanitize_worktree_task_slug("  --  ").is_none(),
            true,
            "separator-only names have no slug"
        );
        assert_eq!(
            sanitize_worktree_task_slug("修复 登录 bug").as_deref(),
            Some("修复-登录-bug")
        );
        assert_eq!(
            sanitize_worktree_task_slug("multi   spaces///slashes").as_deref(),
            Some("multi-spaces-slashes")
        );
        assert_eq!(sanitize_worktree_task_slug(""), None);
    }

    #[test]
    fn task_branch_names_dedupe_with_the_first_free_suffix() {
        let taken = |branch: &str| matches!(branch, "flint/task" | "flint/task-2");
        assert_eq!(
            dedupe_task_branch_name("flint/task", &taken),
            "flint/task-3"
        );
        assert_eq!(
            dedupe_task_branch_name("flint/other", &taken),
            "flint/other"
        );
    }
}
