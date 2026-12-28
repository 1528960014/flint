use super::*;

#[test]
fn shell_only_takes_ownership_of_explicit_automation() {
    for cmd in [r#""C:\Program Files\Google\Chrome\Application\chrome.exe" --headless=new --screenshot=shot.png"#,
        r#"cd dir && agent-browser --session test open about:blank"#,
        r#"Start-Process 'C:\Chrome\chrome.exe' -ArgumentList '--headless=new','--remote-debugging-port=9223'"#,
        r#"/c/x/agent-browser-win32-x64.exe open about:blank"#] {
        assert!(automation_command(cmd), "{cmd}");
    }
    for cmd in ["start chrome.exe https://example.com", "grep 'agent-browser --headless' file", "chrome.exe --new-window", "echo chrome.exe --headless", "Start-Process notepad"] {
        assert!(!automation_command(cmd), "{cmd}");
    }
}

#[test]
fn direct_shell_launch_variants_and_metadata_only() {
    for cmd in [
        "chrome-headless-shell --screenshot about:blank",
        r#""C:\Program Files\chrome-headless-shell.exe" --dump-dom about:blank"#,
        "chrome.exe --remote-debugging-port=9223 --user-data-dir=.tmp/cp4",
        "msedge --remote-debugging-port=0", "chromium --remote-debugging-port 9222",
        "npx --yes agent-browser open about:blank", "npx.cmd -y agent-browser open about:blank",
        "Start-Process -NoNewWindow -WindowStyle Hidden -Wait -PassThru -FilePath 'C:\\Apps\\chrome.exe' -ArgumentList '--remote-debugging-port=9223'",
        "Start-Process -Wait -PassThru agent-browser.exe open about:blank",
        "agent-browser --help && agent-browser open about:blank",
    ] { assert!(automation_command(cmd), "missed {cmd}"); }
    for cmd in ["agent-browser --help", "agent-browser --version", "npx --yes agent-browser --help",
        "agent-browser-win32-x64.exe --version | cat", "echo agent-browser --help",
        "chrome --remote-debugging-port=x", "chrome --new-window https://example.org/?--remote-debugging-port=9223",
        "chrome.exe --new-window; echo --headless", "Start-Process -Wait notepad.exe"] {
        assert!(!automation_command(cmd), "misclassified {cmd}");
    }
}

#[test]
fn close_is_a_subcommand_not_a_suffix_or_flag_value() {
    let classify = |args: &str| operation(&args.split_whitespace().map(Into::into).collect::<Vec<_>>());
    for cmd in ["close", "--json close", "close --json", "--session foo close --json",
        "--session space --profile abc --executable-path chrome.exe --json close", "--session=foo close"] {
        assert_eq!(classify(cmd), Operation::Close, "{cmd}");
    }
    for cmd in ["tab close", "--session close --json snapshot", "--json fill field close", "--json eval close", "--profile close open x"] {
        assert_eq!(classify(cmd), Operation::Run, "{cmd}");
    }
    assert_eq!(classify("--flint-status"), Operation::Status);
}

#[test]
fn status_is_busy_and_close_fails_for_active_or_retiring_sessions() {
    let t = tempfile::tempdir().unwrap();
    let root = t.path();
    let (mut slot, _) = reserve(root, "reader", |_| false).unwrap();
    slot.record("epoch", "old").unwrap();
    slot.record("busy", "call").unwrap();
    let busy = |epoch| {
        let check = |op| admit(root, "reader", epoch, op, |_| true, Duration::ZERO);
        assert!(matches!(check(Operation::Status), Ok(Admission::BusyStatus)));
        assert!(matches!(check(Operation::Close), Err(e) if e.kind() == io::ErrorKind::WouldBlock && e.to_string().contains("BROWSER_BUSY")));
        assert!(check(Operation::Run).is_err());
    };
    busy("old"); // real lock held by an active call
    let path = slot.path.clone();
    slot.retained = true;
    drop(slot);
    busy("old"); // interrupted call awaiting the reaper
    fs::remove_file(path.join("busy")).unwrap();
    busy("new"); // old epoch is still live
    assert!(matches!(admit(root,"reader","old",Operation::Close, |_| true, Duration::ZERO), Ok(Admission::Available(Some((_,true))))));
    assert!(matches!(admit(root,"reader","new",Operation::Close, |_| false, Duration::ZERO), Ok(Admission::Available(None))));
}

#[test]
fn shell_retries_contention_but_reports_persistent_saturation() {
    let t = tempfile::tempdir().unwrap();
    let mut slots: Vec<_> = (0..SLOTS).map(|n| reserve(t.path(), &format!("job{n}"), |_| false).unwrap().0).collect();
    let err = reserve_shell(t.path(), "full", |_| false).err().expect("no fourth slot");
    assert_eq!(err.kind(), io::ErrorKind::WouldBlock);
    assert!(err.to_string().contains("3 个槽位已满"));
    let released = slots.pop().unwrap();
    let idx = released.index;
    let worker = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(35));
        drop(released);
    });
    let slot = reserve_shell(t.path(), "after", |_| false).unwrap();
    worker.join().unwrap();
    assert_eq!(slot.index, idx);
}

#[test]
fn incomplete_job_snapshots_grow_and_real_errors_propagate() {
    let mut attempts = Vec::new();
    let ids = job_members(|size| {
        attempts.push(size);
        Ok((size >= 700).then(|| (1..=700).collect()))
    }).unwrap();
    assert_eq!(attempts, [256, 512, 1024]);
    assert_eq!(ids.last(), Some(&700));
    assert_eq!(job_members(|_| Err(io::ErrorKind::PermissionDenied.into())).unwrap_err().kind(), io::ErrorKind::PermissionDenied);
}

#[test]
fn ready_cleanup_handles_failed_start_and_only_reclaims_owned_markers() {
    let t = tempfile::tempdir().unwrap();
    let (slot, _) = reserve(t.path(), "first", |_| false).unwrap();
    let marker = slot.path.join(format!("ready-{}",uuid::Uuid::new_v4()));
    let unrelated = slot.path.join("ready-note");
    let fail = || -> io::Result<()> {
        let _ready = ReadyFile(marker.clone());
        fs::write(&marker, "")?;
        Err(io::ErrorKind::TimedOut.into())
    };
    assert!(fail().is_err());
    assert!(!marker.exists());
    fs::write(&marker, "").unwrap();
    fs::write(&unrelated, "").unwrap();
    drop(slot);
    let _new = reserve(t.path(), "next", |_| false).unwrap();
    assert!(!marker.exists());
    assert!(unrelated.exists());
}

#[test]
fn bad_session_record_is_skipped_without_touching_its_profile() {
    let t = tempfile::tempdir().unwrap();
    let (mut slot, _) = reserve(t.path(), "first", |_| false).unwrap();
    slot.retained = true;
    let path = slot.path.clone();
    drop(slot);
    for bad in [vec![0xff], vec![0;1024], b"bad record".to_vec(), b"corrupt".to_vec()] {
        fs::write(path.join("session"), bad).unwrap();
        let next = reserve(t.path(), "second", |_| false).unwrap().0;
        assert_eq!(next.index, 1);
        assert!(path.join("scratch").exists());
    }
    fs::remove_file(path.join("session")).unwrap();
    fs::create_dir(path.join("session")).unwrap();
    assert_eq!(reserve(t.path(), "third", |_| false).unwrap().0.index, 1);
}

#[test]
fn bidi_heartbeat_only_keeps_its_port_live() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("wisp-live-1234"), b"").unwrap();
    assert!(recent_bidi(dir.path(), Some(1234), 60));
    assert!(!recent_bidi(dir.path(), Some(1235), 60));
    assert!(!recent_bidi(dir.path(), Some(1234), 0));
    assert!(!recent_bidi(dir.path(), None, 60));
}

#[test]
fn orphan_timeout_or_owner_shutdown_reap_not_healthy_session() {
    let zero = Duration::ZERO;
    assert!(!expired(IDLE - Duration::from_millis(1), true, true, false));
    assert!(expired(IDLE, true, true, false));
    assert!(expired(zero, false, true, false));
    assert!(expired(zero, true, false, false));
    assert!(expired(zero, true, true, true));
}

#[cfg(unix)]
#[test]
fn lease_release_does_not_wait_for_an_inherited_descriptor_to_close() {
    let t = tempfile::tempdir().unwrap();
    let path = t.path().join("owner.lock");
    let owner = locked(&path).unwrap();
    let inherited = owner.0.try_clone().unwrap();
    assert!(locked(&path).is_err());
    drop(owner);
    let next = locked(&path).unwrap();
    drop(inherited);
    assert!(locked(&path).is_err());
    drop(next);
}

#[test]
fn repeated_launch_and_capacity_keep_a_single_generation() {
    let t = tempfile::tempdir().unwrap();
    let key = session_key("owner", "reader");
    let (mut first, reused) = reserve(t.path(), &key, |_| false).unwrap();
    assert!(!reused);
    for _ in 0..15 { assert!(reserve(t.path(), &key, |_| false).is_err()); }
    let index = first.index;
    first.retained = true;
    drop(first);
    let (session, reused) = reserve(t.path(), &key, |_| true).unwrap();
    assert!(reused);
    assert_eq!(session.index, index);
    let other: Vec<_> = (1..SLOTS).map(|n| reserve(t.path(), &format!("job{n}"), |_| false).unwrap()).collect();
    assert!(reserve(t.path(), "overflow", |_| false).is_err());
    drop(other);
    drop(session);
    let (next, reused) = reserve(t.path(), &key, |_| false).unwrap();
    assert!(!reused);
    assert_eq!(next.index, index);
}

#[test]
fn close_and_status_are_passive_and_never_relaunch() {
    let t = tempfile::tempdir().unwrap();
    let root = t.path().join("new");
    assert!(acquire_session(&root, "space", |_| false, false).unwrap().is_none());
    assert!(!root.exists());
    let (mut slot, _) = reserve(&root, "space", |_| false).unwrap();
    slot.record("busy", "1").unwrap();
    slot.retained = true;
    let path = slot.path.clone();
    drop(slot);
    assert!(acquire_session(&root, "space", |_| false, false).unwrap().is_none());
    assert!(path.join("busy").exists());
    let (next, reused) = reserve(&root, "space", |_| false).unwrap();
    assert!(!reused);
    assert!(!next.path.join("busy").exists());
}

#[test]
fn startup_and_drop_reap_only_unlocked_owned_scratch() {
    let t = tempfile::tempdir().unwrap();
    let root = t.path();
    let (mut slot, _) = reserve(root, "one", |_| false).unwrap();
    let profile = slot.path.join("scratch/agent-browser-chrome-test");
    fs::create_dir(&profile).unwrap();
    let foreign = root.join("agent-browser-chrome-foreign");
    fs::create_dir(&foreign).unwrap();
    startup(root, |_| false);
    assert!(profile.exists()); // active call
    slot.retained = true;
    drop(slot);
    startup(root, |_| true);
    assert!(profile.exists()); // live keeper
    startup(root, |_| false);
    assert!(!profile.exists());
    assert!(foreign.exists());
    let (slot, _) = reserve(root, "next", |_| false).unwrap();
    let scratch = slot.path.join("scratch");
    drop(slot);
    assert!(!scratch.exists());
    fs::create_dir(&scratch).unwrap();
    fs::remove_file(scratch.parent().unwrap().join(MARK)).unwrap();
    startup(root, |_| false);
    assert!(scratch.exists());
}

#[cfg(unix)]
#[test]
fn refuses_scratch_symlink_and_slot_symlink() {
    use std::os::unix::fs::symlink;
    let t = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let (slot, _) = reserve(t.path(), "test", |_| false).unwrap();
    let scratch = slot.path.join("scratch");
    drop(slot);
    symlink(outside.path(), &scratch).unwrap();
    symlink(outside.path(), t.path().join("1")).unwrap();
    startup(t.path(), |_| false);
    assert!(scratch.is_symlink());
    assert!(fs::read_dir(outside.path()).unwrap().next().is_none());
}

#[cfg(windows)]
#[test]
fn closing_private_job_kills_grandchild_after_parent_exits() {
    use std::io::Read;
    use std::process::Stdio;
    let mut cmd = flint_host_paths::create_command("powershell.exe");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", "$p=Start-Process powershell.exe -WindowStyle Hidden -ArgumentList '-NoProfile -Command Start-Sleep 20' -PassThru; $p.Id"]).stdout(Stdio::piped());
    let (mut child, job) = spawn_owned(&mut cmd).unwrap();
    assert!(child.wait().unwrap().success());
    let mut pid = String::new();
    child.stdout.take().unwrap().read_to_string(&mut pid).unwrap();
    let pid = pid.trim().parse::<u32>().unwrap();
    assert!(job.query_process_id_list().unwrap().contains(&(pid as usize)));
    use windows_sys::Win32::System::Threading::*;
    use std::os::windows::io::{OwnedHandle, FromRawHandle, AsRawHandle};
    // SAFETY: wait-only handle to the fixture member verified above.
    let raw = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
    assert!(!raw.is_null());
    let p = unsafe { OwnedHandle::from_raw_handle(raw) };
    drop(job);
    assert_eq!(unsafe { WaitForSingleObject(p.as_raw_handle(), 3000) }, 0);
}
