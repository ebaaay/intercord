use std::{env, io, process::ExitCode};

fn main() -> ExitCode {
    // Neither private frames nor database errors may reach the parent logs.
    std::panic::set_hook(Box::new(|_| {}));
    let mut args = env::args_os().skip(1);
    let check = match (args.next(), args.next()) {
        (None, None) => false,
        (Some(flag), None) if flag == "--check" => true,
        _ => return ExitCode::FAILURE,
    };
    if intercord_storage_mongo::run_port(check, io::stdin().lock(), io::stdout().lock()) {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}
