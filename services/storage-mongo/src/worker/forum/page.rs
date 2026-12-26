//! One thread in pages, newest replies first. The starter comes with every
//! page, so a reader always sees what the replies answer.
use super::{
    corrupt, doc, json, Access, ClientSession, Document, MongoResult, Reply, Store, ThreadRow,
};

const PAGE: usize = 50;

impl Store<'_> {
    /// Replies strictly older than `before`, or the newest ones without it.
    /// The caller gets `before` from an earlier page. It only marks a position,
    /// so the thread and channel are checked again for every page.
    pub(in super::super) fn forum_thread_page(
        &self,
        session: &mut ClientSession,
        access: &Access<'_>,
        thread_id: &str,
        before: Option<i64>,
    ) -> MongoResult<Reply> {
        let thread = match self.visible_thread(session, access, thread_id)? {
            Ok(thread) => thread,
            Err(error) => return Ok(Err(error)),
        };
        if let Err(error) = self.found_channel(access.config, &thread.channel, access, false)? {
            return Ok(Err(error));
        }
        let _ = self.counter(session)?;
        let starter = self.starter(session, &thread)?;
        let mut replies = self.newest_replies(session, &thread, before)?;
        let more = replies.len() > PAGE;
        replies.truncate(PAGE);
        let next_before = replies.last().filter(|_| more).map(|(seq, _)| *seq);
        let messages: Vec<_> = replies.into_iter().rev().map(|(_, value)| value).collect();
        Ok(Ok(json!({
            "ok": true,
            "thread": self.thread_value(&thread)?,
            "starter": self.message_value(&starter)?,
            "messages": messages,
            "nextBefore": next_before
        })))
    }

    /// Newest first, with one row more than a page. The range is over the whole
    /// `_id`, because the `_id` index cannot serve filters on its fields.
    fn newest_replies(
        &self,
        session: &mut ClientSession,
        thread: &ThreadRow,
        before: Option<i64>,
    ) -> MongoResult<Vec<(i64, serde_json::Value)>> {
        let mut range = doc! {"$gt": self.forum_message_key(&thread.id, thread.starter_seq)};
        match before {
            Some(before) => range.insert("$lt", self.forum_message_key(&thread.id, before)),
            None => range.insert("$lte", self.forum_message_key(&thread.id, i64::MAX)),
        };
        let mut cursor = self
            .db
            .collection::<Document>("forum_messages")
            .find(doc! {"_id": range})
            .sort(doc! {"_id": -1})
            .limit(i64::try_from(PAGE + 1).map_err(|_| corrupt())?)
            .session(&mut *session)
            .run()?;
        let mut replies: Vec<(i64, serde_json::Value)> = Vec::new();
        for row in cursor.iter(session) {
            let row = row?;
            let seq = row
                .get_document("_id")
                .and_then(|key| key.get_i64("seq"))
                .map_err(|_| corrupt())?;
            if replies.last().is_some_and(|(last, _)| seq >= *last) {
                return Err(corrupt());
            }
            let message = self.parse_message(&row, thread, seq, false)?;
            replies.push((seq, self.message_value(&message)?));
        }
        Ok(replies)
    }
}
