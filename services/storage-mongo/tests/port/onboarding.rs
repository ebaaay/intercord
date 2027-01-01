//! The questions for new members: rights, limits, what is left out, repeats and
//! two changes at once.
use super::{discord_guild::id as guild, *};

pub fn read(seed: &str) -> Value {
    json!({"op":"onboarding","session":hash(seed),"guild":guild(COMMUNITY)})
}
