use intercord_storage_mongo::Verdict;
use std::{env, io, process::ExitCode};

fn main() -> ExitCode {
    // Neither private frames nor database errors may reach the parent logs.
    std::panic::set_hook(Box::new(|_| {}));
    let mut args = env::args_os().skip(1);
    let done = match args.next() {
        Some(flag) if flag == "--init" => {
            intercord_storage_mongo::run_init(args, io::stdout().lock(), io::stderr().lock())
        }
        Some(flag) if flag == "--owner-invite" => intercord_storage_mongo::run_owner_invite(
            args,
            io::stdout().lock(),
            io::stderr().lock(),
        ),
        Some(flag) if flag == "--verify" => {
            let verdict =
                intercord_storage_mongo::run_verify(args, io::stdout().lock(), io::stderr().lock());
            return ExitCode::from(verdict as u8);
        }
        flag => {
            let check = match (flag, args.next()) {
                (None, None) => false,
                (Some(flag), None) if flag == "--check" => true,
                // 1 would look like damage to a script that runs --verify.
                _ => {
                    intercord_storage_mongo::explain_usage(io::stderr().lock());
                    return ExitCode::from(Verdict::Unchecked as u8);
                }
            };
            intercord_storage_mongo::run_port(check, io::stdin().lock(), io::stdout().lock())
        }
    };
    if done {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}
