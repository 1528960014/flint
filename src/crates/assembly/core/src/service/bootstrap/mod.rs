mod bootstrap_impl;

#[cfg(feature = "agent-runtime")]
pub use bootstrap_impl::build_workspace_persona_prompt;
pub use bootstrap_impl::reset_workspace_persona_files_to_default;
pub(crate) use bootstrap_impl::{
    ensure_workspace_gitignore_ignores_openbitfun, initialize_workspace_persona_files,
    write_workspace_persona_prompt,
};
#[cfg(feature = "agent-runtime")]
pub(crate) use bootstrap_impl::{
    ensure_workspace_persona_files_for_prompt, is_workspace_bootstrap_pending,
};
