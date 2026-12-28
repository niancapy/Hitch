use nix::{errno::Errno, libc, unistd::Pid};

// XNU can still enumerate exiting members after they stop accepting signals.
pub(super) fn exited(group: Pid) -> bool {
    const PROC_PGRP_ONLY: u32 = 2;
    let mut pids = vec![0i32; 32];
    loop {
        let Ok(capacity) = i32::try_from(size_of_val(pids.as_slice())) else {
            return false;
        };
        Errno::clear();
        let bytes = unsafe {
            libc::proc_listpids(
                PROC_PGRP_ONLY,
                group.as_raw() as u32,
                pids.as_mut_ptr().cast(),
                capacity,
            )
        };
        if bytes == 0 {
            return matches!(Errno::last_raw(), 0 | libc::ESRCH);
        }
        if bytes < 0 || bytes % size_of::<libc::pid_t>() as i32 != 0 {
            return false;
        }
        if bytes < capacity {
            pids.truncate(bytes as usize / size_of::<libc::pid_t>());
            break;
        }
        pids.resize(pids.len() * 2, 0);
    }
    pids.into_iter().all(|pid| {
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let size = size_of_val(&info) as i32;
        // arg=0 excludes zombies. Never infer exit from a denied or short read.
        let read = unsafe {
            libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&raw mut info).cast(), size)
        };
        (read == 0 && Errno::last() == Errno::ESRCH)
            || (read == size && info.pbi_status == libc::SZOMB)
    })
}

#[test]
fn live_group_is_not_treated_as_exited() {
    assert!(!exited(nix::unistd::getpgrp()));
}
