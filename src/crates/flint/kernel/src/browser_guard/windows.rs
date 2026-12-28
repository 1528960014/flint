//! The CLI is short-lived. A separate, hidden keeper owns the non-inheritable
//! Job while a reusable agent-browser daemon has clients. No RPC server: callers
//! can only assign their own suspended children, never kill by a recovered PID.
use super::*;
use std::ffi::OsStr;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::os::windows::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::time::Instant;
use windows_sys::Win32::{
    Foundation::{ERROR_ALREADY_EXISTS, ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA, GetLastError, WAIT_TIMEOUT},
    System::{JobObjects::*, Threading::*},
};

pub const SUSPENDED_HIDDEN: u32 = CREATE_NO_WINDOW | CREATE_SUSPENDED;
const CALL: &str = "--flint-browser-call";
const WATCH: &str = "--flint-browser-watch";
const JOB_ASSIGN_QUERY: u32 = 1 | 4;
const POLL: Duration = Duration::from_millis(250);

fn root() -> PathBuf { std::env::temp_dir().join("flint-browser-v1") }

pub(crate) async fn shell_slot(cmd: &mut tokio::process::Command) -> io::Result<impl Drop> {
    let id = uuid::Uuid::new_v4().simple().to_string();
    let key = id.clone();
    let slot = tokio::task::spawn_blocking(move || reserve_shell(&root(), &key, live))
        .await.map_err(io::Error::other)??;
    let scratch = slot.path.join("scratch");
    cmd.env("TEMP", &scratch).env("TMP", &scratch).env("TMPDIR", &scratch)
        .env("AGENT_BROWSER_SOCKET_DIR", &scratch)
        .env("AGENT_BROWSER_NAMESPACE", format!("flint-{id}"))
        .env("AGENT_BROWSER_IDLE_TIMEOUT_MS", IDLE.as_millis().to_string());
    Ok(slot)
}

fn handle(raw: RawHandle) -> io::Result<OwnedHandle> {
    if raw.is_null() { return Err(io::Error::last_os_error()); }
    // SAFETY: only called for new non-inheritable kernel handles.
    Ok(unsafe { OwnedHandle::from_raw_handle(raw) })
}

fn name(id: uuid::Uuid) -> Vec<u16> {
    format!("Local\\Flint.Browser.{}\0", id.simple()).encode_utf16().collect()
}

pub fn startup_sweep() {
    let _ = std::thread::Builder::new().name("browser-sweep".into())
        .spawn(|| startup(&root(), live));
}

// A host-owned manual-reset event retires jobs on disable/restart, without
// affecting other Flint instances. A pinned process handle covers crashes.
const EPOCH: &str = "SLIPWING_GUARD_EPOCH";
static CURRENT: std::sync::Mutex<Option<(uuid::Uuid, OwnedHandle)>> = std::sync::Mutex::new(None);

fn event_name(id: uuid::Uuid) -> Vec<u16> {
    format!("Local\\Flint.Browser.Owner.{}\0", id.simple()).encode_utf16().collect()
}

pub fn retire_runtime() {
    let mut current = CURRENT.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((_, event)) = current.take() {
        // SAFETY: borrowed handle to the manual-reset event we created.
        unsafe { SetEvent(event.as_raw_handle()); }
    }
}

pub fn runtime_epoch() -> io::Result<(String, String)> {
    let mut current = CURRENT.lock().unwrap_or_else(|e| e.into_inner());
    if current.is_none() {
        let id = uuid::Uuid::new_v4();
        let name = event_name(id);
        // SAFETY: null security attributes, manual reset, initially nonsignalled.
        let raw = unsafe { CreateEventW(std::ptr::null(), 1, 0, name.as_ptr()) };
        let last = unsafe { GetLastError() };
        let event = handle(raw)?;
        if last == ERROR_ALREADY_EXISTS { return Err(io::ErrorKind::AlreadyExists.into()); }
        *current = Some((id, event));
    }
    Ok((EPOCH.into(), current.as_ref().unwrap().0.to_string()))
}

fn active_epoch() -> io::Result<OwnedHandle> {
    let id = std::env::var(EPOCH).ok().and_then(|s| s.parse().ok()).ok_or(io::ErrorKind::InvalidInput)?;
    let name = event_name(id);
    // SAFETY: SYNCHRONIZE only; callers cannot reset the retirement event.
    let event = handle(unsafe { OpenEventW(0x0010_0000, 0, name.as_ptr()) })?;
    if !running(&event) { return Err(io::Error::other("browser owner retired")); }
    Ok(event)
}

#[cfg(test)]
#[test]
fn retirement_invalidates_previous_epoch_only() {
    let (_, old) = runtime_epoch().unwrap();
    assert_eq!(runtime_epoch().unwrap().1, old);
    let name = event_name(old.parse().unwrap());
    // SAFETY: SYNCHRONIZE only, wait on our own test event.
    let waiter = handle(unsafe { OpenEventW(0x0010_0000, 0, name.as_ptr()) }).unwrap();
    assert!(running(&waiter));
    retire_runtime();
    assert!(!running(&waiter));
    assert_ne!(runtime_epoch().unwrap().1, old);
    retire_runtime();
}

fn job(id: uuid::Uuid) -> io::Result<OwnedHandle> {
    // SAFETY: NUL-terminated name, null attributes prevent handle inheritance.
    let name = name(id);
    let raw = unsafe { CreateJobObjectW(std::ptr::null(), name.as_ptr()) };
    let last = unsafe { GetLastError() };
    let job = handle(raw)?;
    if last == ERROR_ALREADY_EXISTS { return Err(io::ErrorKind::AlreadyExists.into()); }
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: matching class, structure and size; the Job is owned above.
    if unsafe { SetInformationJobObject(raw, JobObjectExtendedLimitInformation,
        (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(), std::mem::size_of_val(&limits) as u32) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(job)
}

fn open(id: uuid::Uuid) -> io::Result<OwnedHandle> {
    // SAFETY: borrowed name; never request permission to terminate a named job.
    let name = name(id);
    handle(unsafe { OpenJobObjectW(JOB_ASSIGN_QUERY, 0, name.as_ptr()) })
}

fn generation(path: &Path) -> Option<uuid::Uuid> {
    fs::read_to_string(path.join("generation")).ok()?.parse().ok()
}

fn live(slot: &Slot) -> bool {
    generation(&slot.path).is_some_and(|id| match open(id) {
        Ok(_) => true,
        Err(e) => e.raw_os_error() != Some(ERROR_FILE_NOT_FOUND as i32),
    })
}

fn process(pid: u32) -> io::Result<OwnedHandle> {
    // SAFETY: wait/query only. PID reuse cannot redirect an acquired handle.
    handle(unsafe { OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) })
}

fn running(object: &OwnedHandle) -> bool {
    // SAFETY: process or event remains owned throughout this non-blocking poll.
    unsafe { WaitForSingleObject(object.as_raw_handle(), 0) == WAIT_TIMEOUT }
}

/// `child` must be a just-created suspended child, never a user-supplied PID.
pub(crate) fn assign(job: RawHandle, child: RawHandle) -> io::Result<()> {
    #[link(name = "ntdll")]
    unsafe extern "system" { fn NtResumeProcess(process: RawHandle) -> i32; }
    // SAFETY: both handles are borrowed from live owners. No user code runs
    // until assignment succeeds, including when nesting is disallowed.
    if unsafe { AssignProcessToJobObject(job, child) } == 0 { return Err(io::Error::last_os_error()); }
    if unsafe { NtResumeProcess(child) } < 0 { return Err(io::Error::other("resume browser child failed")); }
    Ok(())
}

fn spawn(cmd: &mut Command, job: RawHandle) -> io::Result<Child> {
    let mut child = cmd.creation_flags(SUSPENDED_HIDDEN).spawn()?;
    if let Err(error) = assign(job, child.as_raw_handle()) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }
    Ok(child)
}

pub fn strict_job() -> io::Result<win32job::Job> {
    let mut limits = win32job::ExtendedLimitInfo::new();
    limits.limit_kill_on_job_close();
    win32job::Job::create_with_limit_info(&limits).map_err(io::Error::other)
}

pub type BrowserTree = win32job::Job;

pub fn spawn_owned(cmd: &mut Command) -> io::Result<(Child, BrowserTree)> {
    let tree = strict_job()?;
    Ok((spawn(cmd, tree.handle() as RawHandle)?, tree))
}

// Query only members of this Job. A Chrome renderer surviving the daemon
// is NOT proof that the session is alive. Pin the daemon by handle once seen.
fn daemon(job: &OwnedHandle, binary: &Path) -> Option<OwnedHandle> {
    let ids = job_members(|capacity| {
        // Two DWORD counters followed by a variable-length ULONG_PTR array.
        const HEADER: usize = std::mem::offset_of!(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList)
            / std::mem::size_of::<usize>();
        let mut data = vec![0usize; HEADER + capacity];
        let list = data.as_mut_ptr().cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>();
        // SAFETY: usize-aligned storage covers both counters and capacity PIDs.
        // The bounded allocation fits DWORD and outlives the kernel call.
        if unsafe { QueryInformationJobObject(job.as_raw_handle(), JobObjectBasicProcessIdList,
            list.cast(), std::mem::size_of_val(&data[..]) as u32, std::ptr::null_mut()) } == 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() == Some(ERROR_MORE_DATA as i32) { return Ok(None); }
            return Err(error);
        }
        // SAFETY: read the fixed header only after successful initialization.
        let (assigned, count) = unsafe {
            ((*list).NumberOfAssignedProcesses as usize, (*list).NumberOfProcessIdsInList as usize)
        };
        if assigned > count || count > capacity { return Ok(None); }
        Ok(Some(data[HEADER..HEADER + count].to_vec()))
    }).map_err(|e| tracing::warn!(%e, "Job process query failed")).ok()?;
    let binary = binary.canonicalize().ok()?;
    for pid in ids {
        let Ok(p) = process(pid as u32) else { continue };
        let mut member = 0;
        let mut image = [0u16; 1024];
        let mut size = image.len() as u32;
        // SAFETY: verify membership on the same process handle as the image query.
        if unsafe { IsProcessInJob(p.as_raw_handle(), job.as_raw_handle(), &mut member) } != 0 && member != 0
            && unsafe { QueryFullProcessImageNameW(p.as_raw_handle(), 0, image.as_mut_ptr(), &mut size) } != 0
            && Path::new(&String::from_utf16_lossy(&image[..size as usize])).canonicalize().ok().as_ref() == Some(&binary)
            && running(&p) { return Some(p); }
    }
    None
}

fn watch(index: usize, id: uuid::Uuid, owner: u32, binary: &Path) -> io::Result<()> {
    let owner = process(owner)?;
    let epoch = active_epoch()?;
    let root = root();
    let path = root.join(index.to_string());
    if index >= SLOTS || !plain(&root, true) || !plain(&path, true) || generation(&path) != Some(id) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let tree = job(id)?;
    File::create_new(path.join(format!("ready-{id}")))?;
    let mut pinned: Option<OwnedHandle> = None;
    let mut touched = Instant::now();
    let mut last = String::new();
    let mut blocked = Instant::now();
    let mut active_call = None;
    loop {
        std::thread::sleep(POLL);
        let alive = running(&owner) && running(&epoch);
        let Ok(mut slot) = Slot::acquire(&root, index) else {
            // Active command, or the caller vanished before launch. A dead
            // owner must not keep an in-flight call alive indefinitely.
            // Very short calls may keep winning the slot between polls. The
            // watchdog is for one wedged call, not 160s of healthy activity.
            let tick = fs::read_to_string(path.join("busy")).ok();
            if tick != active_call {
                active_call = tick;
                blocked = Instant::now();
            }
            if !alive || blocked.elapsed() > Duration::from_secs(160) { return Ok(()); }
            continue;
        };
        blocked = Instant::now();
        if generation(&path) != Some(id) { return Ok(()); }
        let tick = fs::read_to_string(path.join("touch")).unwrap_or_default();
        if tick != last { last = tick; touched = Instant::now(); }
        if pinned.is_none() { pinned = daemon(&tree, binary); }
        if expired(touched.elapsed(), alive, pinned.as_ref().is_some_and(running), path.join("busy").exists()) {
            drop(tree); // last handle closes BEFORE the scratch lease
            slot.retained = false;
            return Ok(());
        }
    }
}

fn start(slot: &Slot, binary: &Path, owner: u32) -> io::Result<(uuid::Uuid, OwnedHandle)> {
    let id = uuid::Uuid::new_v4();
    slot.record("generation", &id.to_string())?;
    let ready = ReadyFile(slot.path.join(format!("ready-{id}")));
    let mut keeper = flint_host_paths::create_command(std::env::current_exe()?)
        .arg(WATCH).arg(slot.index.to_string()).arg(id.to_string()).arg(owner.to_string()).arg(binary)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn()?;
    let deadline = Instant::now() + Duration::from_secs(4);
    let outcome = (|| {
        while Instant::now() < deadline && keeper.try_wait()?.is_none() {
            if ready.0.is_file() { return open(id).map(|tree| (id, tree)); }
            std::thread::sleep(Duration::from_millis(10));
        }
        Err(io::Error::other("browser keeper unavailable"))
    })();
    if outcome.is_err() {
        // Ensure no late writer can recreate the marker after ReadyFile drops.
        let _ = keeper.kill();
        let _ = keeper.wait();
    }
    outcome
}

fn call(owner: u32, caller: u32, session: &str, binary: &Path, args: &[std::ffi::OsString]) -> io::Result<i32> {
    let caller = process(caller)?;
    let epoch = active_epoch()?;
    let scope = std::env::var("AGENT_DESKTOP_HOME").unwrap_or_default();
    let token = std::env::var(EPOCH).map_err(io::Error::other)?;
    // Serialize restart against the previous generation for the same scope.
    let key = session_key(&scope, session);
    let root = root();
    let op = operation(args);
    let close = op == Operation::Close;
    let lease = match admit(&root, &key, &token, op, live, Duration::from_millis(500))? {
        Admission::Available(lease) => lease,
        Admission::BusyStatus => {
            println!(r#"{{"ok":true,"data":{{"running":true,"busy":true}}}}"#);
            return Ok(0);
        }
    };
    if op == Operation::Status || (close && lease.is_none()) {
        let active = lease.as_ref().is_some_and(|(slot, _)| {
            !slot.path.join("busy").exists() && generation(&slot.path).and_then(|id| open(id).ok())
                .and_then(|tree| daemon(&tree, binary)).is_some()
        });
        println!("{{\"ok\":true,\"data\":{{\"running\":{active}}}}}");
        return Ok(0);
    }
    let (mut slot, reuse) = lease.ok_or(io::ErrorKind::NotFound)?;
    let (id, tree) = if reuse {
        let id = generation(&slot.path).ok_or(io::ErrorKind::InvalidData)?;
        (id, open(id)?)
    } else {
        slot.record("epoch", &token)?;
        start(&slot, binary, owner)?
    };
    slot.retained = true;
    slot.record("busy", &uuid::Uuid::new_v4().to_string())?;
    if !running(&epoch) || !running(&caller) { return Err(io::ErrorKind::Interrupted.into()); }
    if reuse && daemon(&tree, binary).is_none() {
        // Don't let a retry start another daemon alongside an orphaned renderer.
        return Err(io::Error::other("browser exited; retiring generation"));
    }
    let scratch = slot.path.join("scratch");
    let mut cmd = flint_host_paths::create_command(binary);
    cmd.args(args).env("TEMP", &scratch).env("TMP", &scratch).env("TMPDIR", &scratch)
        .env("AGENT_BROWSER_SOCKET_DIR", &scratch)
        .env("AGENT_BROWSER_NAMESPACE", format!("flint-{}", id.simple()))
        .env("AGENT_BROWSER_IDLE_TIMEOUT_MS", IDLE.as_millis().to_string());
    let mut child = spawn(&mut cmd, tree.as_raw_handle())?;
    drop(tree); // keeper alone owns the job even if this wrapper is killed
    let deadline = Instant::now() + Duration::from_secs(150);
    loop {
        if let Some(status) = child.try_wait()? {
            // Leave busy set on close, failed opens and owner loss. The
            // keeper retires the entire generation before another can start.
            if close || !running(&caller) || (!status.success() && (!reuse || daemon(&open(id)?, binary).is_none())) {
                return Ok(status.code().unwrap_or(1));
            }
            slot.record("touch", &uuid::Uuid::new_v4().to_string())?;
            fs::remove_file(slot.path.join("busy"))?;
            return Ok(status.code().unwrap_or(1));
        }
        if !running(&caller) || !running(&epoch) || Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(io::Error::other("browser command interrupted"));
        }
        std::thread::sleep(Duration::from_millis(15));
    }
}

/// Called before constructing either host's runtime. Never boot a second
/// daemon, updater, or Tauri instance to run a helper.
pub fn dispatch() {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let result: io::Result<i32> = match args.first().and_then(|v| v.to_str()) {
        Some(CALL) | Some(WATCH) => (|| {
            let text = |i: usize| args.get(i).and_then(|a| a.to_str()).ok_or(io::ErrorKind::InvalidInput);
            let number = |i| text(i)?.parse::<u32>().map_err(|_| io::ErrorKind::InvalidInput);
            let binary = Path::new(args.get(4).ok_or(io::ErrorKind::InvalidInput)?);
            if !binary.is_absolute() || !binary.file_name().and_then(OsStr::to_str).is_some_and(|n| n.starts_with("agent-browser") && n.ends_with(".exe")) {
                return Err(io::ErrorKind::InvalidInput.into());
            }
            if args[0] == WATCH {
                watch(number(1)? as usize, text(2)?.parse().map_err(|_| io::ErrorKind::InvalidInput)?, number(3)?, binary)?;
                Ok(0)
            } else { call(number(1)?, number(2)?, text(3)?, binary, &args[5..]) }
        })(),
        _ => return,
    };
    std::process::exit(result.unwrap_or_else(|e| { eprintln!("Flint browser guard: {e}"); 1 }));
}
