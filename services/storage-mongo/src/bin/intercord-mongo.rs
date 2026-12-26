use std::{env, io, process::ExitCode};

fn main() -> ExitCode {
    // Neither private frames nor database errors may reach the parent logs.
    std::panic::set_hook(Box::new(|_| {}));
    let mut args = env::args_os().skip(1);
    let check = match (args.next(), args.next()) {
        (None, None) => false,
        (Some(flag), None) if flag == "--check" => true,
        (Some(flag), None) if flag == "--upgrade" => return upgrade(),
        _ => return ExitCode::FAILURE,
    };
    if intercord_storage_mongo::run_port(check, io::stdin().lock(), io::stdout().lock()) {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

fn upgrade() -> ExitCode {
    if intercord_storage_mongo::run_upgrade() {
        println!("The database is ready for this version.");
        ExitCode::SUCCESS
    } else {
        // The reason can hold key material, so name only the things to check.
        eprintln!(
            "The upgrade did not finish. Check the settings, that MongoDB is running and that \
             the collections and indexes in the README exist. Then run --upgrade again."
        );
        ExitCode::FAILURE
    }
}
