//! Daily local backup of the notes folder.
//!
//! Cheap insurance: the sync path has lost data more than once (a torn write
//! shipped by Drive, a conflict copy skipped as "stale", a silent fallback to
//! a second store). Once a day the whole notes dir — whichever one `notes_dir`
//! resolves to — is copied into `<app local data dir>\backups\YYYY-MM-DD\`,
//! and the 7 newest days are kept. Nothing here talks to Drive.
//!
//! Signed in to Drive, the app talks to Drive itself and that folder is no
//! longer where the notes live (unless it happens to be a Drive for Desktop
//! mirror of the same folder): the copy was of nothing, or of what was there
//! before the sign-in. So the app hands over the notes it holds, once a day
//! (`backup_notes`), and they go into the day's folder over whatever the
//! folder copy put there.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tauri::AppHandle;

const KEEP_DAYS: usize = 7;

/// In a day's folder once the app's own notes are in it: that day is done.
const FROM_APP: &str = "from-the-app.txt";

/// One backup at a time: the daily folder copy and the app's hand-over work
/// in the same day's folder.
static BUSY: Mutex<()> = Mutex::new(());

/// `<app local data dir>\backups`. Created on demand so the frontend can show
/// (and open) the folder before the first backup has run.
pub fn backups_root(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = crate::local_dir(app)?.join("backups");
    fs::create_dir_all(&dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    Ok(dir)
}

/// Frontend: where the daily backups live, for a "Backups" line in Settings.
#[tauri::command]
pub fn backups_dir(app: AppHandle) -> Result<String, String> {
    Ok(backups_root(&app)?.to_string_lossy().into_owned())
}

/// Today as `YYYY-MM-DD` in UTC (the local-vs-UTC hour hardly matters for a
/// daily snapshot, and it spares a chrono dependency). Civil-from-days after
/// Howard Hinnant's algorithm.
fn today() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    date_from_days((secs / 86_400) as i64)
}

fn date_from_days(days: i64) -> String {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}")
}

/// A folder name of the exact shape this module writes. Anything else under
/// `backups/` (a user's own folder, a `.partial` left by a crash) is neither
/// counted nor pruned — except that a stale `.partial` is removed by the next
/// run for the same day, see `snapshot`.
fn is_date_dir(name: &str) -> bool {
    name.len() == 10
        && name
            .char_indices()
            .all(|(i, c)| if i == 4 || i == 7 { c == '-' } else { c.is_ascii_digit() })
}

/// Copy the regular files directly under `notes` into `<backups>/<day>/`, if
/// that folder doesn't exist yet, then keep only the `KEEP_DAYS` newest
/// date folders. Pure in the sense that tests can pass temp dirs.
///
/// The copy lands in `<day>.partial` and is renamed into place at the end, so
/// a crash mid-copy never leaves a folder that looks like a complete backup.
pub(crate) fn snapshot(notes: &Path, backups: &Path, day: &str) -> Result<(), String> {
    let _one = BUSY.lock().unwrap_or_else(|e| e.into_inner());
    let target = backups.join(day);
    if target.is_dir() {
        return prune(backups);
    }
    let partial = backups.join(format!("{day}.partial"));
    if partial.exists() {
        fs::remove_dir_all(&partial).map_err(|e| format!("cannot clear {}: {e}", partial.display()))?;
    }
    fs::create_dir_all(&partial).map_err(|e| format!("cannot create {}: {e}", partial.display()))?;

    let entries = fs::read_dir(notes).map_err(|e| format!("cannot read {}: {e}", notes.display()))?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        // .tmp is an in-flight write_atomic; copying it would snapshot a
        // half-written file under a name that will never be read back.
        if path.extension().and_then(|s| s.to_str()) == Some("tmp") {
            continue;
        }
        let Some(name) = path.file_name() else { continue };
        fs::copy(&path, partial.join(name))
            .map_err(|e| format!("cannot copy {}: {e}", path.display()))?;
    }
    fs::rename(&partial, &target)
        .map_err(|e| format!("cannot finalise {}: {e}", target.display()))?;
    prune(backups)
}

/// Delete every date folder older than the `KEEP_DAYS` newest. Date names
/// sort lexically in chronological order, so no parsing is needed.
fn prune(backups: &Path) -> Result<(), String> {
    let entries = fs::read_dir(backups).map_err(|e| format!("cannot read {}: {e}", backups.display()))?;
    let mut days: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir() && p.file_name().and_then(|n| n.to_str()).is_some_and(is_date_dir))
        .collect();
    days.sort();
    let stale = days.len().saturating_sub(KEEP_DAYS);
    for old in &days[..stale] {
        if let Err(e) = fs::remove_dir_all(old) {
            eprintln!("[notezzz] backup: cannot remove {}: {e}", old.display());
        }
    }
    Ok(())
}

/// A backup file's name as the app gives it: `<note id>.json` or
/// `settings.json`, and nothing that could leave the folder.
fn safe_name(name: &str) -> Option<String> {
    let stem = name.strip_suffix(".json")?;
    let ok = !stem.is_empty() && stem.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    ok.then(|| format!("{stem}.json"))
}

/// The day's backup from the notes the app itself holds (`files`: name and
/// JSON text), once a day: `false` when the app's notes are in today's
/// folder already. What the folder copy put there today stays, under the
/// app's own files of the same name; the first hand-over of a day is the one
/// kept, so a sync gone wrong at noon cannot reach the morning's copy.
pub(crate) fn snapshot_given(files: &[(String, String)], backups: &Path, day: &str) -> Result<bool, String> {
    let _one = BUSY.lock().unwrap_or_else(|e| e.into_inner());
    let target = backups.join(day);
    if target.join(FROM_APP).is_file() {
        return Ok(false);
    }
    let partial = backups.join(format!("{day}.app.partial"));
    if partial.exists() {
        fs::remove_dir_all(&partial).map_err(|e| format!("cannot clear {}: {e}", partial.display()))?;
    }
    fs::create_dir_all(&partial).map_err(|e| format!("cannot create {}: {e}", partial.display()))?;
    if target.is_dir() {
        let entries = fs::read_dir(&target).map_err(|e| format!("cannot read {}: {e}", target.display()))?;
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name() else { continue };
            if path.is_file() {
                fs::copy(&path, partial.join(name)).map_err(|e| format!("cannot copy {}: {e}", path.display()))?;
            }
        }
    }
    let mut written = 0;
    for (name, json) in files {
        let Some(name) = safe_name(name) else { continue };
        fs::write(partial.join(&name), json).map_err(|e| format!("cannot write {name}: {e}"))?;
        written += 1;
    }
    fs::write(
        partial.join(FROM_APP),
        format!("{written} files as NotezZz held them on {day} (its copy of your Google Drive notes).\n"),
    )
    .map_err(|e| format!("cannot write {FROM_APP}: {e}"))?;
    if target.is_dir() {
        fs::remove_dir_all(&target).map_err(|e| format!("cannot replace {}: {e}", target.display()))?;
    }
    fs::rename(&partial, &target).map_err(|e| format!("cannot finalise {}: {e}", target.display()))?;
    prune(backups)?;
    Ok(true)
}

/// Frontend, signed in to Drive: here are the notes (and settings) as the
/// app holds them; keep today's copy if there is none yet.
#[tauri::command(async)]
pub fn backup_notes(app: AppHandle, files: Vec<(String, String)>) -> Result<bool, String> {
    if files.is_empty() {
        return Ok(false);
    }
    snapshot_given(&files, &backups_root(&app)?, &today())
}

/// Frontend: show the backups folder in the file manager (Settings).
#[tauri::command]
pub fn open_backups(app: AppHandle) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let dir = backups_root(&app)?;
    app.opener()
        .open_path(dir.to_string_lossy(), None::<&str>)
        .map_err(|e| e.to_string())
}

fn run_once(app: &AppHandle) {
    // Resolved on every run, not once: the sync folder can be (re)configured
    // while the app is up, and an unmounted Drive is an error here just as
    // it is for the storage commands — skip, never back up the wrong folder.
    let notes = match crate::notes_dir(app) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("[notezzz] backup skipped: {e}");
            return;
        }
    };
    let backups = match backups_root(app) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("[notezzz] backup skipped: {e}");
            return;
        }
    };
    if let Err(e) = snapshot(&notes, &backups, &today()) {
        eprintln!("[notezzz] backup failed: {e}");
    }
}

/// Back up now, then once every 24 h for as long as the app runs.
pub fn start(app: AppHandle) {
    thread::spawn(move || loop {
        run_once(&app);
        thread::sleep(Duration::from_secs(24 * 60 * 60));
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn date_from_days_matches_known_dates() {
        assert_eq!(date_from_days(0), "1970-01-01");
        assert_eq!(date_from_days(19_723), "2024-01-01");
        assert_eq!(date_from_days(20_000), "2024-10-04");
        assert_eq!(date_from_days(20_711), "2026-09-15");
    }

    #[test]
    fn is_date_dir_accepts_only_the_written_shape() {
        assert!(is_date_dir("2026-09-15"));
        assert!(!is_date_dir("2026-09-15.partial"));
        assert!(!is_date_dir("2026-9-15"));
        assert!(!is_date_dir("mine"));
    }

    #[test]
    fn snapshot_copies_once_per_day_and_skips_tmp() {
        let tmp = tempfile::tempdir().unwrap();
        let notes = tmp.path().join("notes");
        let backups = tmp.path().join("backups");
        fs::create_dir_all(&notes).unwrap();
        fs::create_dir_all(&backups).unwrap();
        fs::write(notes.join("a.json"), "{\"id\":\"a\"}").unwrap();
        fs::write(notes.join("a.json.bak"), "old").unwrap();
        fs::write(notes.join("b.json.tmp"), "half").unwrap();

        snapshot(&notes, &backups, "2026-09-15").unwrap();
        let day = backups.join("2026-09-15");
        assert_eq!(fs::read_to_string(day.join("a.json")).unwrap(), "{\"id\":\"a\"}");
        assert!(day.join("a.json.bak").is_file(), "parked losers are worth keeping too");
        assert!(!day.join("b.json.tmp").exists());
        assert!(!backups.join("2026-09-15.partial").exists());

        // Same day again: the existing folder is left alone.
        fs::write(notes.join("c.json"), "{\"id\":\"c\"}").unwrap();
        snapshot(&notes, &backups, "2026-09-15").unwrap();
        assert!(!day.join("c.json").exists());
    }

    #[test]
    fn the_apps_own_notes_go_in_once_a_day_over_the_folder_copy() {
        let tmp = tempfile::tempdir().unwrap();
        let notes = tmp.path().join("notes");
        let backups = tmp.path().join("backups");
        fs::create_dir_all(&notes).unwrap();
        fs::create_dir_all(&backups).unwrap();
        // The local folder: a note from before the sign-in, and a parked loser.
        fs::write(notes.join("a.json"), "{\"id\":\"a\",\"v\":\"old\"}").unwrap();
        fs::write(notes.join("a.json.bak"), "older").unwrap();
        snapshot(&notes, &backups, "2026-12-16").unwrap();

        let given = vec![
            ("a.json".to_string(), "{\"id\":\"a\",\"v\":\"new\"}".to_string()),
            ("b.json".to_string(), "{\"id\":\"b\"}".to_string()),
            ("settings.json".to_string(), "{}".to_string()),
            ("..\\evil.json".to_string(), "x".to_string()),
            ("../evil.json".to_string(), "x".to_string()),
            ("notes.txt".to_string(), "x".to_string()),
        ];
        assert!(snapshot_given(&given, &backups, "2026-12-16").unwrap());
        let day = backups.join("2026-12-16");
        assert_eq!(fs::read_to_string(day.join("a.json")).unwrap(), "{\"id\":\"a\",\"v\":\"new\"}");
        assert_eq!(fs::read_to_string(day.join("b.json")).unwrap(), "{\"id\":\"b\"}");
        assert!(day.join("settings.json").is_file());
        assert!(day.join("a.json.bak").is_file(), "what the folder copy had stays");
        assert!(fs::read_to_string(day.join(FROM_APP)).unwrap().starts_with("3 files"));
        assert!(!tmp.path().join("evil.json").exists() && !backups.join("evil.json").exists());
        assert!(!day.join("notes.txt").exists());
        assert!(!backups.join("2026-12-16.app.partial").exists());

        // Later the same day (a sync gone wrong, say): the morning's copy stays.
        let later = vec![("a.json".to_string(), "{\"id\":\"a\",\"v\":\"wrecked\"}".to_string())];
        assert!(!snapshot_given(&later, &backups, "2026-12-16").unwrap());
        assert_eq!(fs::read_to_string(day.join("a.json")).unwrap(), "{\"id\":\"a\",\"v\":\"new\"}");
        assert!(day.join("b.json").is_file());

        // A day with no folder copy before it: the app's notes alone.
        assert!(snapshot_given(&given, &backups, "2026-12-17").unwrap());
        assert!(backups.join("2026-12-17").join("b.json").is_file());
        assert!(!backups.join("2026-12-17").join("a.json.bak").exists());
    }

    #[test]
    fn the_apps_backups_are_pruned_like_the_rest() {
        let tmp = tempfile::tempdir().unwrap();
        let backups = tmp.path().join("backups");
        fs::create_dir_all(&backups).unwrap();
        let given = vec![("a.json".to_string(), "{}".to_string())];
        for d in 1..=9 {
            assert!(snapshot_given(&given, &backups, &format!("2026-12-{d:02}")).unwrap());
        }
        let mut names: Vec<String> = fs::read_dir(&backups)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(names.len(), KEEP_DAYS);
        assert_eq!(names[0], "2026-12-03");
    }

    #[test]
    fn snapshot_keeps_the_seven_newest_days() {
        let tmp = tempfile::tempdir().unwrap();
        let notes = tmp.path().join("notes");
        let backups = tmp.path().join("backups");
        fs::create_dir_all(&notes).unwrap();
        fs::create_dir_all(&backups).unwrap();
        for d in 1..=9 {
            fs::create_dir_all(backups.join(format!("2026-09-{d:02}"))).unwrap();
        }
        fs::create_dir_all(backups.join("keep-me")).unwrap();

        snapshot(&notes, &backups, "2026-09-10").unwrap();
        let mut names: Vec<String> = fs::read_dir(&backups)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(
            names,
            vec![
                "2026-09-04",
                "2026-09-05",
                "2026-09-06",
                "2026-09-07",
                "2026-09-08",
                "2026-09-09",
                "2026-09-10",
                "keep-me",
            ]
        );
    }
}
