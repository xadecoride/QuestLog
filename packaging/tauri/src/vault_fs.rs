//! Native Vault filesystem core (atom 5.1.02).
//!
//! Security invariant: every vault-relative path is validated lexically first
//! (mirroring `normalizeVaultPath` in `frontend/src/lib/vault/fs.ts`), then the
//! resolved target is canonicalized and must remain inside the canonicalized
//! vault root. A symlink that points outside the root (including `/etc/passwd`)
//! is rejected with `VAULT_INVALID_PATH` before any byte is read or written.
//!
//! Writes never truncate in place: bytes go to `.questlog/tmp/<unique>.tmp`,
//! are flushed with `sync_all()`, then atomically `rename`d over the target and
//! the parent directory is synced. A failed write leaves the previous file
//! untouched and removes the temp file.

use std::fs;
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

pub const MAX_PATH_LENGTH: usize = 512;
pub const STALE_EDIT: &str = "STALE_EDIT";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VaultError {
    InvalidPath,
    IoError,
    PermissionDenied,
    NotOpen,
    StaleEdit,
    NotFound,
}

impl VaultError {
    /// Stable wire code shared with `frontend/src/lib/domain/errors.ts`.
    pub fn code(&self) -> &'static str {
        match self {
            VaultError::InvalidPath => "VAULT_INVALID_PATH",
            VaultError::IoError => "VAULT_IO_ERROR",
            VaultError::PermissionDenied => "VAULT_PERMISSION_DENIED",
            VaultError::NotOpen => "VAULT_NOT_OPEN",
            VaultError::StaleEdit => STALE_EDIT,
            VaultError::NotFound => "NOT_FOUND",
        }
    }
}

impl From<io::Error> for VaultError {
    fn from(error: io::Error) -> Self {
        match error.kind() {
            io::ErrorKind::PermissionDenied => VaultError::PermissionDenied,
            io::ErrorKind::NotFound => VaultError::NotFound,
            _ => VaultError::IoError,
        }
    }
}

pub type VaultResult<T> = Result<T, VaultError>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultStat {
    pub path: String,
    pub kind: VaultEntryKind,
    pub size: u64,
    pub mtime_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VaultEntryKind {
    File,
    Directory,
}

/// Lexical validation mirroring `normalizeVaultPath`: rejects empty paths, over
/// 512 chars, control characters, leading `/`, drive prefixes (`C:`),
/// backslashes, and `.` / `..` / empty segments. `""` is allowed only as the
/// directory form (vault root) via `normalize_vault_directory_path`.
pub fn normalize_vault_path(path: &str) -> VaultResult<String> {
    if path.is_empty() || path.chars().count() > MAX_PATH_LENGTH {
        return Err(VaultError::InvalidPath);
    }
    if path.trim() != path || path.chars().any(|c| (c as u32) < 0x20 || (c as u32) == 0x7f) {
        return Err(VaultError::InvalidPath);
    }
    let bytes = path.as_bytes();
    if path.starts_with('/') || path.contains('\\') {
        return Err(VaultError::InvalidPath);
    }
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(VaultError::InvalidPath);
    }
    for segment in path.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(VaultError::InvalidPath);
        }
    }
    Ok(path.to_string())
}

/// Directory form used by list operations: `""` means the vault root.
pub fn normalize_vault_directory_path(path: &str) -> VaultResult<String> {
    if path.is_empty() {
        Ok(String::new())
    } else {
        normalize_vault_path(path)
    }
}

/// Strips a UTF-8 BOM and converts CRLF / lone CR to LF (vault text format).
pub fn normalize_vault_text(content: &str) -> String {
    let without_bom = content.strip_prefix('\u{feff}').unwrap_or(content);
    let mut out = String::with_capacity(without_bom.len());
    let mut chars = without_bom.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push('\n');
        } else {
            out.push(c);
        }
    }
    out
}

fn canonical_root(root: &Path) -> VaultResult<PathBuf> {
    let canonical = fs::canonicalize(root).map_err(|_| VaultError::NotOpen)?;
    if !canonical.is_dir() {
        return Err(VaultError::NotOpen);
    }
    Ok(canonical)
}

/// Resolves a validated relative path inside the root. Existing targets (and
/// the existing parent of a not-yet-existing target) are canonicalized and
/// must stay inside the canonical root; anything else is `VAULT_INVALID_PATH`.
/// The returned path may not exist yet (write case).
fn resolve_inside_root(root: &Path, relative: &str) -> VaultResult<PathBuf> {
    let canonical_root = canonical_root(root)?;
    let mut joined = canonical_root.clone();
    for segment in relative.split('/') {
        if segment.is_empty() {
            continue;
        }
        joined.push(segment);
        // Every existing prefix component is checked: a symlink component
        // must resolve (dangling links are rejected too) to a location inside
        // the root. This catches directory-segment escapes that a plain
        // deepest-ancestor canonicalize would miss for dangling links, where
        // `create_dir_all`/`rename` could otherwise follow the link outside.
        if let Ok(metadata) = fs::symlink_metadata(&joined) {
            if metadata.file_type().is_symlink() {
                match fs::canonicalize(&joined) {
                    Ok(target) if target.starts_with(&canonical_root) => {}
                    _ => return Err(VaultError::InvalidPath),
                }
            }
        }
    }
    // Canonicalize the deepest existing ancestor: for an existing target that
    // is the target itself (symlink escape is caught here); for a new file it
    // is the parent directory chain.
    let mut probe = joined.clone();
    loop {
        match fs::canonicalize(&probe) {
            Ok(canonical) => {
                if !canonical.starts_with(&canonical_root) {
                    return Err(VaultError::InvalidPath);
                }
                break;
            }
            Err(_) => {
                if !probe.pop() {
                    return Err(VaultError::InvalidPath);
                }
            }
        }
    }
    Ok(joined)
}

fn to_vault_path(root: &Path, absolute: &Path) -> VaultResult<String> {
    let canonical_root = canonical_root(root)?;
    let relative = absolute.strip_prefix(&canonical_root).map_err(|_| VaultError::InvalidPath)?;
    let mut parts: Vec<String> = Vec::new();
    for component in relative.components() {
        match component {
            Component::Normal(part) => parts.push(part.to_string_lossy().into_owned()),
            _ => return Err(VaultError::InvalidPath),
        }
    }
    Ok(parts.join("/"))
}

fn metadata_mtime_ms(metadata: &fs::Metadata) -> i64 {
    match metadata.modified() {
        Ok(time) => match time.duration_since(UNIX_EPOCH) {
            Ok(duration) => duration.as_millis().min(i64::MAX as u128) as i64,
            Err(_) => 0,
        },
        Err(_) => 0,
    }
}

fn stat_absolute(absolute: &Path, vault_path: &str) -> VaultResult<Option<VaultStat>> {
    match fs::metadata(absolute) {
        Ok(metadata) => {
            let kind = if metadata.is_dir() {
                VaultEntryKind::Directory
            } else {
                VaultEntryKind::File
            };
            Ok(Some(VaultStat {
                path: vault_path.to_string(),
                kind,
                size: if metadata.is_file() { metadata.len() } else { 0 },
                mtime_ms: metadata_mtime_ms(&metadata),
            }))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(VaultError::from(error)),
    }
}

pub fn vault_stat(root: &Path, relative: &str) -> VaultResult<Option<VaultStat>> {
    let normalized = normalize_vault_path(relative)?;
    let absolute = resolve_inside_root(root, &normalized)?;
    stat_absolute(&absolute, &normalized)
}

pub fn vault_read_text(root: &Path, relative: &str) -> VaultResult<String> {
    let normalized = normalize_vault_path(relative)?;
    let absolute = resolve_inside_root(root, &normalized)?;
    let bytes = fs::read(&absolute).map_err(VaultError::from)?;
    let text = String::from_utf8(bytes).map_err(|_| VaultError::IoError)?;
    // `fs::read` keeps a decoded BOM as U+FEFF; normalize_vault_text strips it.
    Ok(normalize_vault_text(&text))
}

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

fn unique_temp_path(root: &Path) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let unique = format!("{:x}-{}-{}.tmp", nanos, std::process::id(), counter);
    root.join(".questlog").join("tmp").join(unique)
}

fn sync_parent_dir(path: &Path) {
    if let Some(parent) = path.parent() {
        if let Ok(dir) = fs::File::open(parent) {
            let _ = dir.sync_all();
        }
    }
}

/// Writes `content` to `tmp`, syncs, then renames over `target`. When
/// `fail_after_bytes` is set (tests only), the write is cut short after that
/// many bytes to prove the previous target stays intact.
fn write_tmp_then_rename(
    tmp: &Path,
    target: &Path,
    content: &str,
    fail_after_bytes: Option<usize>,
) -> VaultResult<()> {
    let result = (|| -> VaultResult<()> {
        let mut file = fs::File::create(tmp).map_err(VaultError::from)?;
        if let Some(limit) = fail_after_bytes {
            let cut = content[..content.len().min(limit)].to_string();
            file.write_all(cut.as_bytes()).map_err(VaultError::from)?;
            file.flush().map_err(VaultError::from)?;
            return Err(VaultError::IoError);
        }
        file.write_all(content.as_bytes()).map_err(VaultError::from)?;
        file.sync_all().map_err(VaultError::from)?;
        drop(file);
        fs::rename(tmp, target).map_err(VaultError::from)?;
        sync_parent_dir(target);
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

pub fn vault_write_atomic(
    root: &Path,
    relative: &str,
    content: &str,
    expected_mtime_ms: Option<i64>,
) -> VaultResult<VaultStat> {
    let normalized = normalize_vault_path(relative)?;
    let absolute = resolve_inside_root(root, &normalized)?;
    if let Some(expected) = expected_mtime_ms {
        match stat_absolute(&absolute, &normalized)? {
            Some(current) if current.kind == VaultEntryKind::File && current.mtime_ms == expected => {}
            _ => return Err(VaultError::StaleEdit),
        }
    }
    if let Some(parent) = absolute.parent() {
        fs::create_dir_all(parent).map_err(VaultError::from)?;
        // Re-resolve after creating parents: the newly created chain must
        // still be inside the canonical root (defense in depth).
        let absolute = resolve_inside_root(root, &normalized)?;
        return write_atomic_at(root, &absolute, &normalized, content);
    }
    write_atomic_at(root, &absolute, &normalized, content)
}

fn write_atomic_at(root: &Path, absolute: &Path, normalized: &str, content: &str) -> VaultResult<VaultStat> {
    let tmp_dir = root.join(".questlog").join("tmp");
    fs::create_dir_all(&tmp_dir).map_err(VaultError::from)?;
    let tmp = unique_temp_path(root);
    let normalized_content = normalize_vault_text(content);
    write_tmp_then_rename(&tmp, absolute, &normalized_content, None)?;
    match stat_absolute(absolute, normalized)? {
        Some(stat) => Ok(stat),
        None => Err(VaultError::IoError),
    }
}

pub fn vault_append_jsonl(root: &Path, relative: &str, line: &str) -> VaultResult<VaultStat> {
    let normalized = normalize_vault_path(relative)?;
    if line.contains('\n') {
        return Err(VaultError::IoError);
    }
    let existing = match vault_read_text(root, &normalized) {
        Ok(text) => text,
        Err(VaultError::NotFound) => String::new(),
        Err(error) => return Err(error),
    };
    let prefix = if existing.is_empty() || existing.ends_with('\n') {
        existing
    } else {
        format!("{}\n", existing)
    };
    vault_write_atomic(root, &normalized, &format!("{}{}\n", prefix, line), None)
}

pub fn vault_delete_file(root: &Path, relative: &str) -> VaultResult<()> {
    let normalized = normalize_vault_path(relative)?;
    let absolute = resolve_inside_root(root, &normalized)?;
    match fs::remove_file(&absolute) {
        Ok(()) => {
            sync_parent_dir(&absolute);
            Ok(())
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(VaultError::from(error)),
    }
}

pub fn vault_list_files(root: &Path, relative_dir: &str, recursive: bool) -> VaultResult<Vec<VaultStat>> {
    let normalized = normalize_vault_directory_path(relative_dir)?;
    let absolute = resolve_inside_root(root, &normalized)?;
    if !absolute.exists() {
        return Ok(Vec::new());
    }
    let mut out: Vec<VaultStat> = Vec::new();
    collect_files(root, &absolute, recursive, &mut out)?;
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

fn collect_files(root: &Path, dir: &Path, recursive: bool, out: &mut Vec<VaultStat>) -> VaultResult<()> {
    for entry in fs::read_dir(dir).map_err(VaultError::from)? {
        let entry = entry.map_err(VaultError::from)?;
        let path = entry.path();
        let metadata = entry.metadata().map_err(VaultError::from)?;
        if metadata.is_dir() {
            if recursive {
                collect_files(root, &path, recursive, out)?;
            }
        } else if metadata.is_file() {
            let vault_path = to_vault_path(root, &path)?;
            out.push(VaultStat {
                path: vault_path,
                kind: VaultEntryKind::File,
                size: metadata.len(),
                mtime_ms: metadata_mtime_ms(&metadata),
            });
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Tauri command wrappers (feature `tauri`, enabled by the 6.3.01 app crate).
// Arguments arrive from the TS client as { root, path, ... } where `root` is
// the absolute vault root opened by the user; every command re-validates
// containment through the std core above.
// ---------------------------------------------------------------------------

#[cfg(feature = "tauri")]
pub mod tauri_commands {
    use super::*;
    use serde::Serialize;

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct CommandStat {
        pub path: String,
        pub kind: String,
        pub size: u64,
        pub mtime_ms: i64,
    }

    impl From<VaultStat> for CommandStat {
        fn from(stat: VaultStat) -> Self {
            CommandStat {
                path: stat.path,
                kind: match stat.kind {
                    VaultEntryKind::File => "file".to_string(),
                    VaultEntryKind::Directory => "directory".to_string(),
                },
                size: stat.size,
                mtime_ms: stat.mtime_ms,
            }
        }
    }

    fn code(error: VaultError) -> String {
        error.code().to_string()
    }

    #[tauri::command]
    pub fn vault_stat(root: String, path: String) -> Result<Option<CommandStat>, String> {
        vault_fs_stat(Path::new(&root), &path).map(|opt| opt.map(CommandStat::from)).map_err(code)
    }

    #[tauri::command]
    pub fn vault_read_text(root: String, path: String) -> Result<String, String> {
        super::vault_read_text(Path::new(&root), &path).map_err(code)
    }

    #[tauri::command]
    pub fn vault_write_atomic(
        root: String,
        path: String,
        content: String,
        expected_mtime_ms: Option<i64>,
    ) -> Result<CommandStat, String> {
        super::vault_write_atomic(Path::new(&root), &path, &content, expected_mtime_ms)
            .map(CommandStat::from)
            .map_err(code)
    }

    #[tauri::command]
    pub fn vault_read_bytes(root: String, path: String) -> Result<String, String> {
        super::vault_read_bytes(Path::new(&root), &path)
            .map(|bytes| super::base64_encode(&bytes))
            .map_err(code)
    }

    #[tauri::command]
    pub fn vault_write_bytes_atomic(
        root: String,
        path: String,
        content_base64: String,
        expected_mtime_ms: Option<i64>,
    ) -> Result<CommandStat, String> {
        let data = super::base64_decode(&content_base64).map_err(code)?;
        super::vault_write_atomic_bytes(Path::new(&root), &path, &data, expected_mtime_ms)
            .map(CommandStat::from)
            .map_err(code)
    }

    #[tauri::command]
    pub fn vault_append_jsonl(root: String, path: String, line: String) -> Result<CommandStat, String> {
        super::vault_append_jsonl(Path::new(&root), &path, &line).map(CommandStat::from).map_err(code)
    }

    #[tauri::command]
    pub fn vault_delete_file(root: String, path: String) -> Result<(), String> {
        super::vault_delete_file(Path::new(&root), &path).map_err(code)
    }

    #[tauri::command]
    pub fn vault_list_files(root: String, path: String, recursive: bool) -> Result<Vec<CommandStat>, String> {
        super::vault_list_files(Path::new(&root), &path, recursive)
            .map(|stats| stats.into_iter().map(CommandStat::from).collect())
            .map_err(code)
    }

    // Local alias so the wrapper above reads naturally against the core fn.
    fn vault_fs_stat(root: &Path, path: &str) -> super::VaultResult<Option<VaultStat>> {
        super::vault_stat(root, path)
    }
}

#[cfg(feature = "tauri")]
pub use tauri_commands::*;

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TestDir {
        root: PathBuf,
    }

    impl TestDir {
        fn new() -> Self {
            let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
            let unique = DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
            let root = std::env::temp_dir().join(format!(
                "questlog-vault-fs-test-{}-{}-{}",
                std::process::id(),
                nanos,
                unique
            ));
            fs::create_dir_all(&root).expect("create temp vault root");
            TestDir { root }
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn path_validation_rejects_traversal_and_absolute() {
        for bad in ["", "../etc/passwd", "a/../b", "/etc/passwd", "C:\\evil", "a//b", "a/./b", "a/", " a/b"] {
            assert_eq!(normalize_vault_path(bad), Err(VaultError::InvalidPath), "path: {bad:?}");
        }
        assert_eq!(normalize_vault_path("tasks/a-b--12345678.md"), Ok("tasks/a-b--12345678.md".to_string()));
        let long = "a".repeat(MAX_PATH_LENGTH + 1);
        assert_eq!(normalize_vault_path(&long), Err(VaultError::InvalidPath));
    }

    #[test]
    fn write_read_roundtrip_normalizes_bom_and_crlf() {
        let dir = TestDir::new();
        let stat = vault_write_atomic(&dir.root, "tasks/one.md", "\u{feff}hello\r\nworld\ragain\r\n", None).expect("write");
        assert_eq!(stat.kind, VaultEntryKind::File);
        let text = vault_read_text(&dir.root, "tasks/one.md").expect("read");
        assert_eq!(text, "hello\nworld\nagain\n");
        // Externally written CRLF + BOM bytes are normalized on read too.
        let target = dir.root.join("tasks").join("ext.md");
        fs::write(&target, b"\xef\xbb\xbfline1\r\nline2\r\n").expect("plant external file");
        assert_eq!(vault_read_text(&dir.root, "tasks/ext.md").expect("read ext"), "line1\nline2\n");
    }

    #[test]
    fn stale_expected_mtime_leaves_file_untouched() {
        let dir = TestDir::new();
        let first = vault_write_atomic(&dir.root, "tasks/one.md", "v1\n", None).expect("write v1");
        let stale = vault_write_atomic(&dir.root, "tasks/one.md", "v2\n", Some(first.mtime_ms + 999));
        assert_eq!(stale, Err(VaultError::StaleEdit));
        assert_eq!(vault_read_text(&dir.root, "tasks/one.md").expect("read"), "v1\n");
        // Correct mtime succeeds.
        vault_write_atomic(&dir.root, "tasks/one.md", "v2\n", Some(first.mtime_ms)).expect("write v2");
        assert_eq!(vault_read_text(&dir.root, "tasks/one.md").expect("read"), "v2\n");
        // Expected mtime on a missing file is also stale (mirrors MemoryVaultFs).
        assert_eq!(vault_write_atomic(&dir.root, "tasks/new.md", "x\n", Some(0)), Err(VaultError::StaleEdit));
    }

    #[test]
    fn interrupted_write_leaves_previous_file_intact() {
        let dir = TestDir::new();
        vault_write_atomic(&dir.root, "tasks/one.md", "original\n", None).expect("seed");
        let target = dir.root.join("tasks").join("one.md");
        let tmp = dir.root.join(".questlog").join("tmp").join("partial.tmp");
        fs::create_dir_all(tmp.parent().unwrap()).expect("tmp dir");
        let result = write_tmp_then_rename(&tmp, &target, "partial replacement\n", Some(4));
        assert_eq!(result, Err(VaultError::IoError));
        assert_eq!(fs::read_to_string(&target).expect("target intact"), "original\n");
        assert!(!tmp.exists(), "temp file must be removed after failure");
    }

    #[test]
    fn append_jsonl_repairs_missing_newline() {
        let dir = TestDir::new();
        vault_write_atomic(&dir.root, ".questlog/ledger/ledger.jsonl", "{\"a\":1}", None).expect("seed");
        vault_append_jsonl(&dir.root, ".questlog/ledger/ledger.jsonl", "{\"b\":2}").expect("append");
        assert_eq!(
            vault_read_text(&dir.root, ".questlog/ledger/ledger.jsonl").expect("read"),
            "{\"a\":1}\n{\"b\":2}\n"
        );
    }

    #[test]
    fn list_files_recursive_and_flat() {
        let dir = TestDir::new();
        vault_write_atomic(&dir.root, "tasks/a.md", "a\n", None).expect("a");
        vault_write_atomic(&dir.root, "tasks/nested/b.md", "b\n", None).expect("b");
        vault_write_atomic(&dir.root, "projects/p.md", "p\n", None).expect("p");
        let flat = vault_list_files(&dir.root, "tasks", false).expect("flat");
        assert_eq!(flat.len(), 1);
        assert_eq!(flat[0].path, "tasks/a.md");
        let deep = vault_list_files(&dir.root, "tasks", true).expect("deep");
        let paths: Vec<&str> = deep.iter().map(|s| s.path.as_str()).collect();
        assert_eq!(paths, vec!["tasks/a.md", "tasks/nested/b.md"]);
        assert!(vault_list_files(&dir.root, "missing-dir", true).expect("missing").is_empty());
    }

    #[test]
    fn delete_missing_is_noop_and_stat_missing_is_none() {
        let dir = TestDir::new();
        vault_delete_file(&dir.root, "tasks/nope.md").expect("delete missing");
        assert_eq!(vault_stat(&dir.root, "tasks/nope.md"), Ok(None));
        assert_eq!(vault_read_text(&dir.root, "tasks/nope.md"), Err(VaultError::NotFound));
    }

    #[cfg(unix)]
    #[test]
    fn symlink_escape_is_invalid_path() {
        let dir = TestDir::new();
        let outside = dir.root.parent().expect("temp parent").join("questlog-outside-secret.txt");
        fs::write(&outside, "secret\n").expect("outside file");
        let link = dir.root.join("tasks").join("escape.md");
        fs::create_dir_all(link.parent().unwrap()).expect("tasks dir");
        std::os::unix::fs::symlink(&outside, &link).expect("symlink");
        let read = vault_read_text(&dir.root, "tasks/escape.md");
        assert_eq!(read, Err(VaultError::InvalidPath));
        // Writes through the symlink are rejected before touching the target.
        let write = vault_write_atomic(&dir.root, "tasks/escape.md", "pwned\n", None);
        assert_eq!(write, Err(VaultError::InvalidPath));
        assert_eq!(fs::read_to_string(&outside).expect("outside intact"), "secret\n");
        let _ = fs::remove_file(&outside);
    }

    #[cfg(unix)]
    #[test]
    fn symlink_directory_escape_is_invalid_path() {
        let dir = TestDir::new();
        let outside_dir = dir.root.parent().expect("temp parent").join("questlog-outside-dir");
        fs::create_dir_all(&outside_dir).expect("outside dir");
        fs::write(outside_dir.join("x.md"), "x\n").expect("outside file");
        std::os::unix::fs::symlink(&outside_dir, dir.root.join("linked")).expect("dir symlink");
        let read = vault_read_text(&dir.root, "linked/x.md");
        let _ = fs::remove_dir_all(&outside_dir);
        assert_eq!(read, Err(VaultError::InvalidPath));
    }
}

// --- Binary payloads (atom 6.1.01: Git objects must never be normalized) ---

const B64_ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(B64_ALPHABET[(n >> 18) as usize & 63] as char);
        out.push(B64_ALPHABET[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { B64_ALPHABET[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64_ALPHABET[n as usize & 63] as char } else { '=' });
    }
    out
}

pub fn base64_decode(text: &str) -> VaultResult<Vec<u8>> {
    let mut table = [255u8; 256];
    for (i, &c) in B64_ALPHABET.iter().enumerate() {
        table[c as usize] = i as u8;
    }
    let mut out: Vec<u8> = Vec::new();
    let mut buffer: u32 = 0;
    let mut bits = 0u32;
    for &byte in text.as_bytes() {
        if byte == b'=' {
            break;
        }
        let value = table[byte as usize];
        if value == 255 {
            return Err(VaultError::IoError);
        }
        buffer = (buffer << 6) | value as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buffer >> bits) as u8);
        }
    }
    Ok(out)
}

pub fn vault_read_bytes(root: &Path, relative: &str) -> VaultResult<Vec<u8>> {
    let normalized = normalize_vault_path(relative)?;
    let absolute = resolve_inside_root(root, &normalized)?;
    fs::read(&absolute).map_err(VaultError::from)
}

fn write_tmp_then_rename_bytes(tmp: &Path, target: &Path, data: &[u8]) -> VaultResult<()> {
    let result = (|| -> VaultResult<()> {
        let mut file = fs::File::create(tmp).map_err(VaultError::from)?;
        file.write_all(data).map_err(VaultError::from)?;
        file.sync_all().map_err(VaultError::from)?;
        drop(file);
        fs::rename(tmp, target).map_err(VaultError::from)?;
        sync_parent_dir(target);
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

pub fn vault_write_atomic_bytes(
    root: &Path,
    relative: &str,
    data: &[u8],
    expected_mtime_ms: Option<i64>,
) -> VaultResult<VaultStat> {
    let normalized = normalize_vault_path(relative)?;
    let absolute = resolve_inside_root(root, &normalized)?;
    if let Some(expected) = expected_mtime_ms {
        match stat_absolute(&absolute, &normalized)? {
            Some(current) if current.kind == VaultEntryKind::File && current.mtime_ms == expected => {}
            _ => return Err(VaultError::StaleEdit),
        }
    }
    if let Some(parent) = absolute.parent() {
        fs::create_dir_all(parent).map_err(VaultError::from)?;
    }
    let tmp_dir = root.join(".questlog").join("tmp");
    fs::create_dir_all(&tmp_dir).map_err(VaultError::from)?;
    let tmp = unique_temp_path(root);
    let absolute = resolve_inside_root(root, &normalized)?;
    write_tmp_then_rename_bytes(&tmp, &absolute, data)?;
    match stat_absolute(&absolute, &normalized)? {
        Some(stat) => Ok(stat),
        None => Err(VaultError::IoError),
    }
}
