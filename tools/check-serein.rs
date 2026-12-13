use discord_protocol::MessageDto;
use serde_json::Value;
use std::{env, error::Error, fs};

fn main() -> Result<(), Box<dyn Error>> {
    let bytes = fs::read(env::args_os().nth(1).expect("history file"))?;
    let page: Vec<MessageDto> = serde_json::from_slice(&bytes)?;
    let rows: Vec<Value> = serde_json::from_slice(&bytes)?;
    if !(1..=50).contains(&page.len()) {
        return Err("Supply a populated history page of 1 to 50 messages".into());
    }

    let mut edits = 0;
    let mut replies = 0;
    let mut deleted = 0;
    for (index, (dto, row)) in page.into_iter().zip(&rows).enumerate() {
        let message = dto.into_model();
        if message.unsupported
            || row["id"] != message.id.to_string()
            || row["channel_id"] != message.channel.to_string()
            || row["author"]["id"] != message.author.id.to_string()
            || row["content"] != message.content
            || message.edited != !row["edited_timestamp"].is_null()
        {
            return Err(format!("Unsupported or changed message at index {index}").into());
        }
        if row["type"] == 19 {
            let target = message.reply_to.map(|id| id.to_string());
            if target.is_none()
                || target.as_deref() != row["message_reference"]["message_id"].as_str()
                || message.reply_deleted != (row.get("referenced_message") == Some(&Value::Null))
            {
                return Err(format!("Reply metadata lost at index {index}").into());
            }
            replies += 1;
        }
        edits += usize::from(message.edited);
        deleted += usize::from(message.reply_deleted);
    }
    println!(
        "Serein decoded {} messages ({edits} edited, {replies} replies, {deleted} deleted parents)",
        rows.len()
    );
    Ok(())
}
