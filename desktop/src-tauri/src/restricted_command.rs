use std::{
    env,
    io::{Read, Write},
    path::PathBuf,
    process::{Command, Stdio},
    sync::mpsc::{self, TryRecvError},
    thread,
    time::{Duration, Instant},
};

/// Start an executable directly. On Windows, shell shims would interpret
/// metacharacters in command arguments, so only use native executables.
pub fn executable(name: &str) -> Result<PathBuf, String> {
    let file = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_owned()
    };
    env::var_os("PATH")
        .into_iter()
        .flat_map(|path| env::split_paths(&path).collect::<Vec<_>>())
        .filter(|directory| directory.is_absolute())
        .map(|directory| directory.join(&file))
        .find(|path| path.is_file())
        .ok_or_else(|| {
            format!("{name} is unavailable. Install it and restart FocusLock and your browser.")
        })
}

pub fn run(
    mut command: Command,
    input: Option<&[u8]>,
    timeout: Duration,
    max_output: usize,
) -> Result<Vec<u8>, String> {
    command
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    let job = {
        use std::os::windows::process::CommandExt;
        use windows::Win32::System::Threading::CREATE_NO_WINDOW;
        command.creation_flags(CREATE_NO_WINDOW.0);
        ProcessJob::new()?
    };
    let deadline = Instant::now() + timeout;
    let mut child = command
        .spawn()
        .map_err(|_| "Could not start the local CLI.")?;
    #[cfg(windows)]
    if let Err(error) = job.attach(&child) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }

    if let (Some(mut stdin), Some(input)) = (child.stdin.take(), input) {
        let input = input.to_vec();
        thread::spawn(move || {
            let _ = stdin.write_all(&input);
        });
    }
    let stdout = child.stdout.take().expect("stdout was piped");
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut bytes = Vec::new();
        let result = stdout
            .take(max_output as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "Could not read the local CLI response.")
            .and_then(|_| {
                if bytes.len() > max_output {
                    return Err("The local CLI response exceeded its limit.");
                }
                Ok(bytes)
            });
        let _ = tx.send(result);
    });
    let result = (|| {
        let mut output = None;
        let mut exited = false;
        while Instant::now() < deadline {
            if output.is_none() {
                match rx.try_recv() {
                    Ok(bytes) => output = Some(bytes?),
                    Err(TryRecvError::Disconnected) => {
                        return Err("Could not read the local CLI response.")
                    }
                    Err(TryRecvError::Empty) => {}
                }
            }
            if !exited {
                if let Some(status) = child
                    .try_wait()
                    .map_err(|_| "Could not check the local CLI.")?
                {
                    if !status.success() {
                        return Err("The local CLI returned an error.");
                    }
                    exited = true;
                }
            }
            if exited && output.is_some() {
                return output.ok_or("Could not read the local CLI response.");
            }
            thread::sleep(Duration::from_millis(25));
        }
        Err("The local CLI timed out.")
    })();
    if result.is_err() {
        #[cfg(windows)]
        drop(job);
        let _ = child.kill();
        let _ = child.wait();
    }
    result.map_err(str::to_owned)
}

#[cfg(windows)]
struct ProcessJob(windows::Win32::Foundation::HANDLE);

#[cfg(windows)]
impl ProcessJob {
    fn new() -> Result<Self, String> {
        use windows::Win32::System::JobObjects::*;
        unsafe {
            let job = Self(
                CreateJobObjectW(None, None)
                    .map_err(|_| "Could not contain the local CLI process.")?,
            );
            let limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
                BasicLimitInformation: JOBOBJECT_BASIC_LIMIT_INFORMATION {
                    LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                    ..Default::default()
                },
                ..Default::default()
            };
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                &limits as *const _ as *const _,
                std::mem::size_of_val(&limits) as u32,
            )
            .map_err(|_| "Could not set the local CLI process limits.")?;
            Ok(job)
        }
    }

    fn attach(&self, child: &std::process::Child) -> Result<(), String> {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::{Foundation::HANDLE, System::JobObjects::AssignProcessToJobObject};
        unsafe { AssignProcessToJobObject(self.0, HANDLE(child.as_raw_handle())) }
            .map_err(|_| "Could not contain the local CLI process.".to_owned())
            .map(|_| ())
    }
}

#[cfg(windows)]
impl Drop for ProcessJob {
    fn drop(&mut self) {
        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(self.0);
        }
    }
}
