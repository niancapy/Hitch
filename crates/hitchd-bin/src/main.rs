use std::{env, process::ExitCode};

const USAGE: &str =
    "Usage: hitchd <daemon|stdio-bridge|promote|self-test|peer|service> | --version";

fn main() -> ExitCode {
    let mut args = env::args().skip(1);
    match args.next().as_deref() {
        Some("--version" | "-V") if args.next().is_none() => {
            println!("hitchd {}", env!("CARGO_PKG_VERSION"));
        }
        Some("--help" | "-h") => {
            println!("{USAGE}\nDefault port: {}", hitchd_protocol::DEFAULT_PORT)
        }
        Some(
            command @ ("daemon" | "stdio-bridge" | "promote" | "self-test" | "peer" | "service"),
        ) => {
            eprintln!("hitchd {command} is not implemented yet");
            return ExitCode::FAILURE;
        }
        _ => {
            eprintln!("{USAGE}");
            return ExitCode::from(2);
        }
    }
    ExitCode::SUCCESS
}
