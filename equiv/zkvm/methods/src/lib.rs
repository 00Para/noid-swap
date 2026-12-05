include!(concat!(env!("OUT_DIR"), "/methods.rs"));

/// `true` iff this crate was compiled with `EQUIV_REPRODUCIBLE=1` (Docker guest builder).
pub const REPRODUCIBLE_BUILD: bool = match option_env!("EQUIV_REPRODUCIBLE_BUILD") {
    Some(s) => s.len() == 1 && s.as_bytes()[0] == b'1',
    None => false,
};
