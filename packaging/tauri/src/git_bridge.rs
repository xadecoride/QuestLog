//! Native Git bridge (atom 6.1.01): git2 commands behind the `git2` feature
//! plus a std-only secret scanner that is always compiled and tested.
//!
//! The scanner mirrors `scanStagedForSecrets` in
//! `frontend/src/lib/git/client.ts` (sk-, ghp_/github_pat_, PEM private
//! keys, AKIA, glpat-) without a regex dependency.

/// Returns the secret kinds present in `content`.
pub fn scan_for_secrets(content: &str) -> Vec<&'static str> {
    let mut kinds: Vec<&'static str> = Vec::new();
    let mut push = |kind: &'static str, found: bool| {
        if found && !kinds.contains(&kind) {
            kinds.push(kind);
        }
    };

    // sk- style API keys: require a long token tail to avoid matching words
    // like "task-occurrence".
    let bytes = content.as_bytes();
    let mut i = 0;
    while i + 3 < bytes.len() {
        if &bytes[i..i + 3] == b"sk-" {
            let mut j = i + 3;
            let prefixes = ["proj-", "ant-", "live_", "test_"];
            for prefix in prefixes {
                if content[i + 3..].starts_with(prefix) {
                    j = i + 3 + prefix.len();
                    break;
                }
            }
            let mut count = 0usize;
            while j + count < bytes.len() {
                let b = bytes[j + count];
                if b.is_ascii_alphanumeric() || b == b'_' || b == b'-' {
                    count += 1;
                } else {
                    break;
                }
            }
            if count >= 16 {
                push("openai-api-key", true);
                break;
            }
        }
        i += 1;
    }

    if content.contains("ghp_") || content.contains("github_pat_") {
        let has_long = content
            .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
            .any(|token| {
                (token.starts_with("ghp_") && token.len() >= 24)
                    || (token.starts_with("github_pat_") && token.len() >= 31)
            });
        push("github-token", has_long);
    }
    if content.contains("PRIVATE KEY-----") {
        push("private-key", true);
    }
    if content.split_whitespace().any(|token| {
        token.len() == 20
            && token.starts_with("AKIA")
            && token.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
    }) {
        push("aws-access-key", true);
    }
    if content.split_whitespace().any(|token| token.starts_with("glpat-") && token.len() >= 22) {
        push("gitlab-token", true);
    }
    kinds
}

pub fn contains_secrets(content: &str) -> bool {
    !scan_for_secrets(content).is_empty()
}

#[cfg(feature = "git2")]
mod commands {
    use super::*;
    #[allow(unused_imports)]
    use git2::{Commit, Cred, CredentialType, DiffFormat, Oid, RemoteCallbacks, Repository, Signature};
    use std::path::Path;

    type CmdResult<T> = Result<T, String>;

    fn code(error: &git2::Error) -> String {
        use git2::ErrorCode;
        match error.code() {
            ErrorCode::NotFound => "GIT_NOT_REPO".to_string(),
            ErrorCode::Auth => "GIT_AUTH_REQUIRED".to_string(),
            ErrorCode::Conflict => "GIT_CONFLICT".to_string(),
            _ => "GIT_IO_ERROR".to_string(),
        }
    }

    fn open(root: &str) -> CmdResult<Repository> {
        Repository::discover(root).map_err(|e| code(&e))
    }

    fn signature(repo: &Repository, name: &str, email: &str) -> CmdResult<Signature<'static>> {
        Signature::now(name, email).map_err(|e| code(&e)).map(|sig| {
            let _ = repo;
            sig
        })
    }

    fn head_oid(repo: &Repository) -> Option<String> {
        repo.head().ok().and_then(|h| h.target()).map(|oid| oid.to_string())
    }

    fn current_branch(repo: &Repository) -> Option<String> {
        let head = repo.head().ok()?;
        let name = head.shorthand()?;
        Some(name.to_string())
    }

    fn ensure_gitignore(root: &Path) {
        let path = root.join(".gitignore");
        let wanted = [".questlog/staging/", ".questlog/tmp/"];
        let mut content = std::fs::read_to_string(&path).unwrap_or_default();
        for entry in wanted {
            if !content.lines().any(|line| line.trim() == entry) {
                if !content.is_empty() && !content.ends_with('\n') {
                    content.push('\n');
                }
                content.push_str(entry);
                content.push('\n');
            }
        }
        let _ = std::fs::write(&path, content);
    }

    #[cfg_attr(feature = "tauri", tauri::command)]
    pub fn git_init(root: String) -> CmdResult<Option<String>> {
        let repo = Repository::init(&root).map_err(|e| code(&e))?;
        ensure_gitignore(Path::new(&root));
        Ok(head_oid(&repo))
    }

    #[cfg_attr(feature = "tauri", tauri::command)]
    pub fn git_clone(root: String, url: String, reference: Option<String>) -> CmdResult<String> {
        let sanitized = sanitize_remote_url(&url);
        let mut builder = git2::build::RepoBuilder::new();
        if let Some(r) = &reference {
            builder.branch(r);
        }
        let repo = builder.clone(&sanitized, Path::new(&root)).map_err(|e| code(&e))?;
        ensure_gitignore(Path::new(&root));
        head_oid(&repo).ok_or_else(|| "GIT_IO_ERROR".to_string())
    }

    #[cfg_attr(feature = "tauri", tauri::command)]
    pub fn git_status(root: String) -> CmdResult<serde_json::Value> {
        let repo = open(&root)?;
        let mut opts = git2::StatusOptions::new();
        opts.include_untracked(true).recurse_untracked_dirs(true);
        let statuses = repo.statuses(Some(&mut opts)).map_err(|e| code(&e))?;
        let mut staged: Vec<String> = Vec::new();
        let mut unstaged: Vec<String> = Vec::new();
        let mut untracked: Vec<String> = Vec::new();
        let mut conflicts: Vec<String> = Vec::new();
        for entry in statuses.iter() {
            let Some(path) = entry.path().map(str::to_string) else { continue };
            let status = entry.status();
            if status.contains(git2::Status::CONFLICTED) {
                conflicts.push(path);
                continue;
            }
            if status.contains(git2::Status::INDEX_NEW)
                || status.contains(git2::Status::INDEX_MODIFIED)
                || status.contains(git2::Status::INDEX_DELETED)
                || status.contains(git2::Status::INDEX_RENAMED)
            {
                staged.push(path.clone());
            }
            if status.contains(git2::Status::WT_NEW) {
                untracked.push(path);
            } else if status.contains(git2::Status::WT_MODIFIED)
                || status.contains(git2::Status::WT_DELETED)
                || status.contains(git2::Status::WT_RENAMED)
            {
                unstaged.push(path);
            }
        }
        let (ahead, behind) = ahead_behind(&repo);
        Ok(serde_json::json!({
            "branch": current_branch(&repo),
            "headOid": head_oid(&repo),
            "staged": staged,
            "unstaged": unstaged,
            "untracked": untracked,
            "conflicts": conflicts,
            "ahead": ahead,
            "behind": behind,
        }))
    }

    fn ahead_behind(repo: &Repository) -> (usize, usize) {
        let Ok(head) = repo.head() else { return (0, 0) };
        let Some(local) = head.target() else { return (0, 0) };
        let branch = current_branch(repo).unwrap_or_else(|| "main".to_string());
        let remote_ref = format!("refs/remotes/origin/{branch}");
        let Ok(remote) = repo.find_reference(&remote_ref) else { return (0, 0) };
        let Some(remote_oid) = remote.target() else { return (0, 0) };
        repo.graph_ahead_behind(local, remote_oid).unwrap_or((0, 0))
    }

    #[cfg_attr(feature = "tauri", tauri::command)]
    pub fn git_diff(root: String, path: Option<String>) -> CmdResult<serde_json::Value> {
        let repo = open(&root)?;
        let mut opts = git2::DiffOptions::new();
        if let Some(p) = &path {
            opts.pathspec(p);
        }
        let diff = repo.diff_index_to_workdir(None, Some(&mut opts)).map_err(|e| code(&e))?;
        let mut out: Vec<serde_json::Value> = Vec::new();
        diff.print(DiffFormat::Patch, |delta, _hunk, line| {
            let file_path = delta.new_file().path().or_else(|| delta.old_file().path()).map(|p| p.to_string_lossy().into_owned());
            if let Some(file_path) = file_path {
                if !out.iter().any(|v| v["path"] == file_path) {
                    let status = if delta.status() == git2::Delta::Added {
                        "added"
                    } else if delta.status() == git2::Delta::Deleted {
                        "deleted"
                    } else {
                        "modified"
                    };
                    out.push(serde_json::json!({
                        "path": file_path, "status": status,
                        "before": serde_json::Value::Null,
                        "after": serde_json::Value::Null,
                    }));
                }
            }
            let _ = line;
            true
        }).map_err(|e| code(&e))?;
        // Fill before/after text from HEAD/workdir for modified/added files.
        let head = head_oid(&repo);
        for entry in out.iter_mut() {
            let file_path = entry["path"].as_str().unwrap_or("").to_string();
            if entry["status"] != "added" {
                if let Some(head_text) = head.as_ref().and_then(|oid| read_blob_text(&repo, oid, &file_path)) {
                    entry["before"] = serde_json::Value::String(head_text);
                }
            }
            if entry["status"] != "deleted" {
                if let Ok(text) = std::fs::read_to_string(Path::new(&root).join(&file_path)) {
                    entry["after"] = serde_json::Value::String(text);
                }
            }
        }
        out.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
        Ok(serde_json::Value::Array(out))
    }

    fn read_blob_text(repo: &Repository, ref_oid: &str, path: &str) -> Option<String> {
        let oid: Oid = ref_oid.parse().ok()?;
        let commit = repo.find_commit(oid).ok()?;
        let tree = commit.tree().ok()?;
        let entry = tree.get_path(Path::new(path)).ok()?;
        let blob = repo.find_blob(entry.id()).ok()?;
        String::from_utf8(blob.content().to_vec()).ok()
    }

    #[cfg_attr(feature = "tauri", tauri::command)]
    pub fn git_list_branches(root: String) -> CmdResult<Vec<String>> {
        let repo = open(&root)?;
        let mut names = Vec::new();
        for branch in repo.branches(Some(git2::BranchType::Local)).map_err(|e| code(&e))? {
            let (branch, _) = branch.map_err(|e| code(&e))?;
            if let Some(name) = branch.get().name() {
                names.push(name.trim_start_matches("refs/heads/").to_string());
            }
        }
        names.sort();
        Ok(names)
    }

    #[cfg_attr(feature = "tauri", tauri::command)]
    pub fn git_checkout_branch(root: String, name: String) -> CmdResult<()> {
        let repo = open(&root)?;
        let object = repo.revparse_single(&format!("refs/heads/{name}")).map_err(|e| code(&e))?;
        repo.checkout_tree(&object, None).map_err(|e| code(&e))?;
        repo.set_head(&format!("refs/heads/{name}")).map_err(|e| code(&e))?;
        Ok(())
    }

    #[cfg_attr(feature = "tauri", tauri::command)]
    pub fn git_commit(
        root: String,
        message: String,
        author_name: String,
        author_email: String,
    ) -> CmdResult<String> {
        let repo = open(&root)?;
        // Secret scan over every file that would enter the commit.
        let mut opts = git2::StatusOptions::new();
        opts.include_untracked(true).recurse_untracked_dirs(true);
        let statuses = repo.statuses(Some(&mut opts)).map_err(|e| code(&e))?;
        for entry in statuses.iter() {
            let Some(path) = entry.path() else { continue };
            if entry.status().contains(git2::Status::WT_DELETED) {
                continue;
            }
            if let Ok(content) = std::fs::read_to_string(Path::new(&root).join(path)) {
                if contains_secrets(&content) {
                    return Err("GIT_SECRET_DETECTED".to_string());
                }
            }
        }
        let mut index = repo.index().map_err(|e| code(&e))?;
        index.add_all(["*"].iter(), git2::IndexAddOption::DEFAULT, None).map_err(|e| code(&e))?;
        index.update_all(["*"].iter(), None).map_err(|e| code(&e))?;
        index.write().map_err(|e| code(&e))?;
        let tree_oid = index.write_tree().map_err(|e| code(&e))?;
        let tree = repo.find_tree(tree_oid).map_err(|e| code(&e))?;
        let sig = signature(&repo, &author_name, &author_email)?;
        let parent: Option<Commit> = repo.head().ok().and_then(|h| h.target()).and_then(|oid| repo.find_commit(oid).ok());
        let parents: Vec<&Commit> = parent.iter().collect();
        let oid = repo.commit(Some("HEAD"), &sig, &sig, &message, &tree, &parents).map_err(|e| code(&e))?;
        Ok(oid.to_string())
    }

    #[allow(unused_variables)]
    fn credentials_callback(credential_ref: Option<&str>) -> RemoteCallbacks<'static> {
        let mut callbacks = RemoteCallbacks::new();
        let owned = credential_ref.map(str::to_string);
        callbacks.credentials(move |_url, username_from_url, allowed| {
            let Some(credential_ref) = owned.as_deref() else {
                return Err(git2::Error::from_str("GIT_AUTH_REQUIRED"));
            };
            #[cfg(feature = "os-secrets")]
            {
                use crate::keyring_store::CredentialStore;
                let store = crate::keyring_store::OsKeyringStore;
                if let Ok(secret) = store.get(credential_ref) {
                    if allowed.contains(CredentialType::USER_PASS_PLAINTEXT) {
                        return Cred::userpass_plaintext(username_from_url.unwrap_or("oauth2"), &secret);
                    }
                    if allowed.contains(CredentialType::SSH_KEY) {
                        return Cred::ssh_key_from_memory("git", None, &secret, None);
                    }
                }
            }
            #[cfg(not(feature = "os-secrets"))]
            {
                let _ = credential_ref;
            }
            Err(git2::Error::from_str("GIT_AUTH_REQUIRED"))
        });
        callbacks
    }

    #[cfg_attr(feature = "tauri", tauri::command)]
    pub fn git_pull(root: String, credential_ref: Option<String>) -> CmdResult<serde_json::Value> {
        let repo = open(&root)?;
        let branch = current_branch(&repo).unwrap_or_else(|| "main".to_string());
        let callbacks = credentials_callback(credential_ref.as_deref());
        let mut fetch_opts = git2::FetchOptions::new();
        fetch_opts.remote_callbacks(callbacks);
        let mut remote = repo.find_remote("origin").map_err(|e| code(&e))?;
        remote.fetch(&[&branch], Some(&mut fetch_opts), None).map_err(|e| code(&e))?;
        drop(remote);
        // Fast-forward or merge via annotated commit analysis.
        let local_oid = repo.head().ok().and_then(|h| h.target()).ok_or("GIT_NOT_REPO")?;
        let remote_ref = format!("refs/remotes/origin/{branch}");
        let remote_oid = repo.revparse_single(&remote_ref).map_err(|e| code(&e))?.id();
        let conflicts: Vec<serde_json::Value> = Vec::new();
        if local_oid == remote_oid {
            return Ok(serde_json::json!({ "oid": local_oid.to_string(), "conflicts": conflicts }));
        }
        let (ahead, _behind) = repo.graph_ahead_behind(local_oid, remote_oid).map_err(|e| code(&e))?;
        if ahead == 0 {
            let obj = repo.find_object(remote_oid, None).map_err(|e| code(&e))?;
            repo.checkout_tree(&obj, None).map_err(|e| code(&e))?;
            repo.set_head(&remote_ref).map_err(|e| code(&e))?;
            // Point local branch at remote tip.
            repo.reference(&format!("refs/heads/{branch}"), remote_oid, true, "pull fast-forward").map_err(|e| code(&e))?;
            repo.checkout_tree(&obj, None).map_err(|e| code(&e))?;
        } else {
            return Err("GIT_CONFLICT".to_string());
        }
        let oid = head_oid(&repo).ok_or("GIT_IO_ERROR")?;
        Ok(serde_json::json!({ "oid": oid, "conflicts": conflicts }))
    }

    #[cfg_attr(feature = "tauri", tauri::command)]
    pub fn git_push(root: String, credential_ref: Option<String>) -> CmdResult<String> {
        let repo = open(&root)?;
        let branch = current_branch(&repo).unwrap_or_else(|| "main".to_string());
        let callbacks = credentials_callback(credential_ref.as_deref());
        let mut opts = git2::PushOptions::new();
        opts.remote_callbacks(callbacks);
        let mut remote = repo.find_remote("origin").map_err(|e| code(&e))?;
        let refspec = format!("refs/heads/{branch}:refs/heads/{branch}");
        remote.push(&[&refspec], Some(&mut opts)).map_err(|e| code(&e))?;
        head_oid(&repo).ok_or_else(|| "GIT_IO_ERROR".to_string())
    }

    #[cfg_attr(feature = "tauri", tauri::command)]
    pub fn git_resolve_conflict(
        root: String,
        path: String,
        resolution: String,
        content: Option<String>,
    ) -> CmdResult<()> {
        let repo = open(&root)?;
        let file = Path::new(&root).join(&path);
        match resolution.as_str() {
            "ours" => {}
            "theirs" => {
                let branch = current_branch(&repo).unwrap_or_else(|| "main".to_string());
                let remote_oid = repo.revparse_single(&format!("refs/remotes/origin/{branch}")).map_err(|e| code(&e))?.id();
                match read_blob_text(&repo, &remote_oid.to_string(), &path) {
                    Some(text) => std::fs::write(&file, text).map_err(|e| code(&git2::Error::from_str(&e.to_string())))?,
                    None => {
                        let _ = std::fs::remove_file(&file);
                    }
                }
            }
            "manual" => {
                let text = content.ok_or("GIT_IO_ERROR")?;
                std::fs::write(&file, text).map_err(|e| code(&git2::Error::from_str(&e.to_string())))?;
            }
            _ => return Err("GIT_IO_ERROR".to_string()),
        }
        let mut index = repo.index().map_err(|e| code(&e))?;
        if file.exists() {
            index.add_path(Path::new(&path)).map_err(|e| code(&e))?;
        } else {
            index.remove_path(Path::new(&path)).map_err(|e| code(&e))?;
        }
        index.write().map_err(|e| code(&e))?;
        Ok(())
    }

    /// Strips userinfo (credentials) from a remote URL before it is stored.
    pub fn sanitize_remote_url(url: &str) -> String {
        if let Some(scheme_end) = url.find("://") {
            let rest = &url[scheme_end + 3..];
            if let Some(at) = rest.find('@') {
                let host_and_path = &rest[at + 1..];
                if !host_and_path.contains('/') || url[..scheme_end].contains("ssh") || url.starts_with("git@") {
                    // keep as-is for ssh-style scp urls handled below
                }
                if url.starts_with("http://") || url.starts_with("https://") {
                    return format!("{}{}", &url[..scheme_end + 3], host_and_path);
                }
            }
        }
        url.to_string()
    }
}

#[cfg(feature = "git2")]
pub use commands::*;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_scan_detects_tokens_and_keys() {
        assert!(contains_secrets("api_key = \"sk-proj-1234567890abcdef1234\""));
        assert!(contains_secrets("token ghp_1234567890abcdefghijklmnopqrstuv"));
        assert!(contains_secrets("-----BEGIN OPENSSH PRIVATE KEY-----"));
        assert!(contains_secrets("AKIA1234567890ABCDEF"));
        assert!(contains_secrets("glpat-1234567890abcdefg"));
        assert_eq!(scan_for_secrets("normal task-occurrence text"), Vec::<&str>::new());
        assert_eq!(scan_for_secrets("sk-short"), Vec::<&str>::new());
    }
}
