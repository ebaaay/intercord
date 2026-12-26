//! Measures how much one SFU process carries. Linux only, in a release build:
//!
//! ```sh
//! cargo build --release && cargo run --release --example load -- ROOMS SPEAKERS LISTENERS [SECONDS]
//! ```
//!
//! It starts the real program and fills the rooms with real clients that all
//! talk at the same time, 50 packets a second each. The clients share the
//! machine with the SFU, so look at the SFU's own CPU time and the loss.

#[cfg(not(target_os = "linux"))]
fn main() {
    eprintln!("this tool runs on Linux only");
}

#[cfg(target_os = "linux")]
#[path = "../tests/support/mod.rs"]
mod support;

#[cfg(target_os = "linux")]
fn main() {
    linux::main();
}

#[cfg(target_os = "linux")]
mod linux {
    use std::fs;
    use std::net::UdpSocket;
    use std::os::unix::fs::PermissionsExt;
    use std::process::{Child, Command};
    use std::sync::atomic::{AtomicU8, Ordering};
    use std::time::{Duration, Instant};

    use data_encoding::BASE64URL_NOPAD;
    use serde_json::json;

    use super::support::*;

    const RUNNING: u8 = 1;
    const DONE: u8 = 2;

    struct Program(Child);

    impl Drop for Program {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    /// CPU time in clock ticks of 10 ms, and resident memory in KB.
    fn usage(pid: u32) -> (u64, u64) {
        let stat = fs::read_to_string(format!("/proc/{pid}/stat")).unwrap();
        let fields: Vec<_> = stat
            .rsplit_once(')')
            .unwrap()
            .1
            .split_whitespace()
            .collect();
        let number = |index: usize| fields[index].parse::<u64>().unwrap();
        (number(11) + number(12), number(21) * 4)
    }

    pub fn main() {
        let numbers: Vec<usize> = std::env::args()
            .skip(1)
            .map(|text| text.parse().expect("numbers only"))
            .collect();
        let &[rooms, speakers, listeners, ref rest @ ..] = &numbers[..] else {
            panic!("usage: load ROOMS SPEAKERS LISTENERS [SECONDS]");
        };
        let seconds = Duration::from_secs(rest.first().copied().unwrap_or(10) as u64);

        let directory = std::env::temp_dir().join(format!("sfu-load-{}", std::process::id()));
        fs::create_dir(&directory).unwrap();
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
        let socket = directory.join("control.sock");
        let port = {
            let free = UdpSocket::bind("127.0.0.1:0").unwrap();
            free.local_addr().unwrap().port()
        };
        let config = json!({
            "version": 1, "socket": socket, "gateway_uid": uid(),
            "media": format!("127.0.0.1:{port}"), "relay": "127.0.0.1",
            "communities": [{
                "origin": ORIGIN, "community": "one",
                "public_key": BASE64URL_NOPAD.encode(signer().verifying_key().as_bytes())
            }],
            "limits": {"seats": 1024, "rooms": 1024}
        });
        let path = directory.join("config.json");
        fs::write(&path, config.to_string()).unwrap();
        let binary = std::env::current_exe().unwrap();
        let binary = binary
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("intercord-sfu");
        let program = Program(
            Command::new(binary)
                .arg("--same-user-for-tests")
                .arg(&path)
                .spawn()
                .unwrap(),
        );
        let stream = (0..200).find_map(|_| {
            std::thread::sleep(Duration::from_millis(25));
            Stream::connect(&socket).ok()
        });
        let mut gateway = Gateway::new(stream.expect("the program opens its socket"));
        gateway.sync("one", &json!([]));

        // One core for the SFU, the others for the clients.
        let cores = std::thread::available_parallelism().unwrap().get();
        let threads = cores.saturating_sub(1).max(1);
        let mut groups: Vec<Vec<Client>> = (0..threads).map(|_| Vec::new()).collect();
        let mut opens = Vec::new();
        for room in 0..rooms {
            for index in 0..speakers + listeners {
                let speaks = index < speakers;
                let (mut client, offer) = Client::new(index as u8, speaks);
                let role = if speaks { "publish" } else { "listen" };
                let start = Instant::now();
                let reply = gateway.open(&claims("one", &format!("room{room}"), role), &offer);
                opens.push(start.elapsed());
                client.accept(&reply);
                client.talking = speaks;
                groups[(room + index) % threads].push(client);
            }
        }
        opens.sort();

        let phase = AtomicU8::new(0);
        let mut answers = Vec::new();
        let (results, ticks, wall) = std::thread::scope(|scope| {
            let spawn = |mut clients: Vec<Client>| {
                let phase = &phase;
                scope.spawn(move || {
                    let mut started = false;
                    let mut before = 0;
                    while phase.load(Ordering::Relaxed) != DONE {
                        if !started && phase.load(Ordering::Relaxed) == RUNNING {
                            started = true;
                            before = clients.iter().map(Client::said).sum();
                            clients.iter_mut().for_each(|client| client.heard.clear());
                        }
                        clients.iter_mut().for_each(Client::pump);
                        std::thread::sleep(Duration::from_micros(500));
                    }
                    let said = clients.iter().map(Client::said).sum::<u64>() - before;
                    let heard: usize = clients.iter().map(|client| client.heard.len()).sum();
                    let connected = clients.iter().filter(|client| client.connected).count();
                    (said, heard, connected)
                })
            };
            let threads: Vec<_> = groups.into_iter().map(spawn).collect();
            // Time to connect. All the handshakes run at once.
            std::thread::sleep(Duration::from_secs(5));
            phase.store(RUNNING, Ordering::Relaxed);
            let (before, start) = (usage(program.0.id()).0, Instant::now());
            while start.elapsed() < seconds {
                let asked = Instant::now();
                gateway.ask(json!({"type": "health"}));
                answers.push(asked.elapsed());
                gateway.collect();
                std::thread::sleep(Duration::from_millis(20));
            }
            let ticks = usage(program.0.id()).0 - before;
            let wall = start.elapsed();
            phase.store(DONE, Ordering::Relaxed);
            let results: Vec<_> = threads.into_iter().map(|t| t.join().unwrap()).collect();
            (results, ticks, wall)
        });
        answers.sort();

        let said: u64 = results.iter().map(|result| result.0).sum();
        let heard: usize = results.iter().map(|result| result.1).sum();
        let connected: usize = results.iter().map(|result| result.2).sum();
        let expected = said as usize * (speakers + listeners - 1);
        let offered = rooms * speakers * 50 * (speakers + listeners - 1);
        println!(
            "{rooms} rooms of {speakers} speakers and {listeners} listeners: \
             {connected} connected, SFU at {:.0}% of one core and {} MB",
            ticks as f64 / wall.as_secs_f64(),
            usage(program.0.id()).1 / 1024
        );
        println!(
            "  sent {:.0} packets/s of {offered} in a full load, lost {:.2}%",
            heard as f64 / wall.as_secs_f64(),
            // Packets on their way at the start can make it a little negative.
            (100.0 - heard as f64 * 100.0 / expected as f64).max(0.0)
        );
        println!(
            "  open: median {:?}, worst {:?}; control answer: median {:?}, worst {:?}",
            opens[opens.len() / 2],
            opens[opens.len() - 1],
            answers[answers.len() / 2],
            answers[answers.len() - 1]
        );
        drop(program);
        fs::remove_dir_all(&directory).unwrap();
    }
}
