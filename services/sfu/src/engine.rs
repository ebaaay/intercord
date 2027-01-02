//! Seats, rooms and forwarding.

use std::net::SocketAddr;
use std::rc::Rc;
use std::time::{Duration, Instant};

use str0m::format::detect_vp8_keyframe;
use str0m::rtp::RtpPacket;

use crate::config::{Community, Limits};
use crate::contract::{LARGEST_DATAGRAM, MAX_PUBLISHERS, SLOTS};
use crate::ended::Ended;
use crate::grant::{self, Binding, Grant, Role, Room, SeatId};
use crate::meter::{Allowance, Voice};
use crate::offer;
use crate::peer::{self, Net, Peer};
use crate::slots::{self, Position, Slot};
use crate::video::Picture;
use crate::wire::{Event, Open, Place, Reason, Refusal, Reply, Request};

/// A transport that has not connected by then never will.
const CONNECT_WITHIN: Duration = Duration::from_secs(20);
/// How long seats outlive the gateway connection. A short interruption drops
/// nobody, and a kick during a longer one still takes effect soon.
const CONFIRM_WITHIN: Duration = Duration::from_secs(10);

#[derive(Clone, Copy)]
pub struct Clock {
    pub mono: Instant,
    /// Unix milliseconds.
    pub wall: u64,
}

pub struct Engine {
    communities: Vec<Community>,
    limits: Limits,
    net: Net,
    /// Oldest first.
    seats: Vec<Seat>,
    /// The communities that the current connection has closed or confirmed.
    synced: Vec<bool>,
    ended: Ended,
    events: Vec<Event>,
}

struct Seat {
    binding: Binding,
    community: usize,
    channel: Rc<str>,
    issued_at: u64,
    expires_at: u64,
    /// The same moment on the monotonic clock, in case the wall clock is set back.
    deadline: Instant,
    connect_by: Instant,
    /// Set when the gateway is lost, until a later connection keeps the seat.
    confirm_by: Option<Instant>,
    announced: bool,
    muted: bool,
    deafened: bool,
    voice: Voice,
    allowance: Allowance,
    peer: Peer,
    slots: [Slot; SLOTS],
    /// Speakers without a slot, because the free ones are resting.
    waiting: Vec<SeatId>,
    /// For a camera or screen, which uses none of the voice fields above.
    picture: Option<Picture>,
}

impl Seat {
    fn new(open: &Open, community: usize, grant: Grant, peer: Peer, now: Clock) -> Self {
        Self {
            binding: grant.binding,
            community,
            channel: open.channel.as_str().into(),
            issued_at: grant.issued_at,
            expires_at: grant.expires_at,
            deadline: now.mono + Duration::from_millis(grant.expires_at - now.wall),
            connect_by: now.mono + CONNECT_WITHIN,
            confirm_by: None,
            announced: false,
            muted: open.muted,
            deafened: open.deafened,
            voice: Voice::default(),
            allowance: Allowance::new(now.mono),
            peer,
            slots: Default::default(),
            waiting: Vec::new(),
            picture: None,
        }
    }

    /// Whether this is a voice seat of that room.
    fn is_in(&self, community: usize, channel: &str) -> bool {
        self.picture.is_none() && self.community == community && *self.channel == *channel
    }

    fn needs(&self, seat: SeatId) -> bool {
        let picture = self.picture.as_ref();
        picture.is_some_and(|picture| picture.needs.contains(&seat))
    }

    fn wake(&self) -> Instant {
        let mut wake = self.peer.wake().min(self.deadline);
        if let Some(at) = self.picture.as_ref().and_then(|p| p.keys.wake()) {
            wake = wake.min(at);
        }
        if !self.peer.is_ready() {
            wake = wake.min(self.connect_by);
        }
        if let Some(at) = self.confirm_by {
            wake = wake.min(at);
        }
        if !self.waiting.is_empty() {
            let rested = slots::next_rested(&self.slots);
            wake = rested.map_or(wake, |at| wake.min(at));
        }
        self.voice.wake().map_or(wake, |end| wake.min(end))
    }

    /// A deafened seat counts as muted.
    fn is_silent(&self) -> bool {
        self.muted || self.deafened
    }

    fn slot_of(&self, speaker: SeatId) -> Option<usize> {
        self.slots.iter().position(|slot| slot.holds(speaker))
    }

    /// Give `speaker` a slot now, or as soon as one has rested.
    fn place(&mut self, speaker: SeatId, now: Instant) -> Option<usize> {
        let slot = slots::available(&self.slots, now);
        match slot {
            Some(slot) => self.slots[slot].give(speaker),
            None => self.waiting.push(speaker),
        }
        slot
    }
}

impl Engine {
    pub fn new(communities: Vec<Community>, limits: Limits, net: Net, now: Instant) -> Self {
        Self {
            synced: vec![false; communities.len()],
            ended: Ended::new(communities.len(), now),
            communities,
            limits,
            net,
            seats: Vec::new(),
            events: Vec::new(),
        }
    }

    pub fn net(&mut self) -> &mut Net {
        &mut self.net
    }

    pub fn seat_ids(&self) -> Vec<String> {
        let ids = self.seats.iter().map(|s| s.binding.seat_id.to_string());
        ids.collect()
    }

    #[cfg(test)]
    pub fn note(&mut self, event: Event) {
        self.events.push(event);
    }

    pub fn take_events(&mut self) -> Vec<Event> {
        std::mem::take(&mut self.events)
    }

    pub fn wake(&self) -> Option<Instant> {
        self.seats.iter().map(Seat::wake).min()
    }

    /// The reply is final: when a close returns, the seat is gone, and what it
    /// said before has been sent. So nothing of it can follow the reply.
    pub fn handle(&mut self, request: Request, now: Clock) -> Reply {
        for seat in &mut self.seats {
            if seat.peer.has_queued() {
                seat.peer.advance(&self.net, now.mono);
            }
        }
        let result = match request {
            Request::Open(open) => self.open(&open, now),
            Request::Restart { seat, sdp } => self.restart(seat, &sdp, now),
            Request::Renew { seat, grant } => self.renew(seat, &grant, now),
            Request::Set {
                seat,
                muted,
                deafened,
            } => self.set(seat, muted, deafened),
            Request::Close { seat } => {
                if let Some(index) = self.find(seat) {
                    self.remove(index, now);
                } else {
                    // Its grant may still be on the way.
                    self.ended.end_seat(seat, now);
                }
                Ok(Reply::Done)
            }
            Request::CloseCommunity {
                origin,
                community,
                before,
                keep,
            } => self.close_community(&origin, &community, before, &keep, now),
            Request::Health => Ok(self.health()),
        };
        result.unwrap_or_else(|code| Reply::Refused { code })
    }

    fn open(&mut self, open: &Open, now: Clock) -> Result<Reply, Refusal> {
        let community = self.community(&open.origin, &open.community)?;
        if !self.synced[community] {
            return Err(Refusal::Unsynced);
        }
        if !grant::is_channel(&open.channel) {
            return Err(Refusal::Grant);
        }
        let grant = self
            .verify(community, &open.channel, &open.grant, now)
            .ok_or(Refusal::Grant)?;
        let binding = &grant.binding;
        if self.find(binding.seat_id).is_some()
            || self
                .ended
                .refuses(community, binding.seat_id, grant.issued_at)
        {
            return Err(Refusal::Ended);
        }

        if binding.role.is_picture() {
            return self.open_picture(open, community, grant, now);
        }

        let in_room = |s: &&Seat| s.is_in(community, &open.channel);
        let same_member = |s: &&Seat| {
            s.picture.is_none() && s.community == community && s.binding.member == binding.member
        };
        let room = self.seats.iter().filter(in_room).count();
        if self.voices() >= self.limits.seats
            || room >= self.limits.seats_per_room
            || (room == 0 && self.rooms() >= self.limits.rooms)
            || self.seats.iter().filter(same_member).count() >= self.limits.seats_per_member
            || !self.ended.has_room(self.seats.len())
        {
            return Err(Refusal::Limit);
        }

        // Every listener has a slot for every speaker, even if not at once.
        let publishes = binding.role == Role::Publish;
        let speakers: Vec<SeatId> = self
            .seats
            .iter()
            .filter(|s| s.is_in(community, &open.channel) && s.binding.role == Role::Publish)
            .map(|s| s.binding.seat_id)
            .collect();
        if publishes && speakers.len() >= MAX_PUBLISHERS {
            return Err(Refusal::Limit);
        }

        let plan = offer::check(&open.sdp, binding.role).ok_or(Refusal::Offer)?;
        let (peer, sdp) =
            Peer::open(&plan, binding.role, self.net.local, now.mono).ok_or(Refusal::Offer)?;

        let mut slots: [Slot; SLOTS] = Default::default();
        let mut hears = Vec::new();
        for (slot, speaker) in speakers.into_iter().enumerate() {
            slots[slot].give(speaker);
            hears.push(Place {
                seat_id: speaker.to_string(),
                slot: Some(slot),
            });
        }
        let mut heard_by = Vec::new();
        for listener in &mut self.seats {
            if publishes && listener.is_in(community, &open.channel) {
                heard_by.push(Place {
                    seat_id: listener.binding.seat_id.to_string(),
                    slot: listener.place(binding.seat_id, now.mono),
                });
            }
        }
        let reply = Reply::Answer {
            seat_id: binding.seat_id.to_string(),
            expires_at: grant.expires_at,
            sdp,
            hears,
            heard_by,
        };
        let mut seat = Seat::new(open, community, grant, peer, now);
        seat.slots = slots;
        self.seats.push(seat);
        Ok(reply)
    }

    /// Open a seat for one camera or screen, beside the voice seat of the member.
    fn open_picture(
        &mut self,
        open: &Open,
        community: usize,
        grant: Grant,
        now: Clock,
    ) -> Result<Reply, Refusal> {
        let binding = &grant.binding;
        let role = binding.role;
        // There is nothing to mute. Closing the seat stops the picture.
        if open.muted || open.deafened {
            return Err(Refusal::Grant);
        }
        // The newest one, because the gateway may be about to close an older one.
        let voice = self.seats.iter().rev().find(|s| {
            s.is_in(community, &open.channel)
                && s.binding.member == binding.member
                && s.binding.generation == binding.generation
                && s.binding.session == binding.session
        });
        let mut needs = vec![voice.ok_or(Refusal::Unknown)?.binding.seat_id];

        let pictures = || {
            let all = self.seats.iter().filter(|s| s.picture.is_some());
            all.filter(|s| s.community == community && *s.channel == *open.channel)
        };
        let source = match role {
            Role::Send(source) | Role::Watch(source) => source,
            Role::Listen | Role::Publish => return Err(Refusal::Grant),
        };
        let sender = pictures().find(|s| s.binding.role == Role::Send(source));
        let full = match (role, sender) {
            (Role::Watch(_), None) => return Err(Refusal::Unknown),
            (Role::Watch(_), Some(sender)) => {
                needs.push(sender.binding.seat_id);
                let viewers = pictures().filter(|s| s.binding.role == role);
                viewers.count() >= self.limits.viewers_per_picture
            }
            (_, sender) => sender.is_some(),
        };
        if full
            || pictures().any(|s| s.binding.role == role && s.binding.member == binding.member)
            || self.seats.len() - self.voices() >= self.limits.pictures
            || !self.ended.has_room(self.seats.len())
        {
            return Err(Refusal::Limit);
        }

        let plan = offer::check(&open.sdp, role).ok_or(Refusal::Offer)?;
        let (peer, sdp) =
            Peer::open(&plan, role, self.net.local, now.mono).ok_or(Refusal::Offer)?;
        let reply = Reply::Answer {
            seat_id: binding.seat_id.to_string(),
            expires_at: grant.expires_at,
            sdp,
            hears: Vec::new(),
            heard_by: Vec::new(),
        };
        let mut seat = Seat::new(open, community, grant, peer, now);
        seat.picture = Some(Picture::new(role, needs, now.mono));
        self.seats.push(seat);
        Ok(reply)
    }

    /// A new offer on a live seat is an ICE restart. The grant stays the same.
    fn restart(&mut self, seat: SeatId, sdp: &str, now: Clock) -> Result<Reply, Refusal> {
        let index = self.find(seat).ok_or(Refusal::Unknown)?;
        let held = &mut self.seats[index];
        let role = held.binding.role;
        let plan = offer::check(sdp, role).ok_or(Refusal::Offer)?;
        let sdp = held
            .peer
            .restart(&plan, role, now.mono)
            .ok_or(Refusal::Offer)?;
        held.connect_by = now.mono + CONNECT_WITHIN;
        Ok(Reply::Restarted { sdp })
    }

    fn renew(&mut self, seat: SeatId, token: &str, now: Clock) -> Result<Reply, Refusal> {
        let index = self.find(seat).ok_or(Refusal::Unknown)?;
        let held = &self.seats[index];
        let (community, channel) = (held.community, held.channel.clone());
        let grant = self
            .verify(community, &channel, token, now)
            .ok_or(Refusal::Grant)?;

        let held = &mut self.seats[index];
        // The same seat, membership, session and role, and not an older grant.
        if grant.binding != held.binding
            || grant.issued_at < held.issued_at
            || grant.expires_at < held.expires_at
        {
            return Err(Refusal::Grant);
        }
        held.issued_at = grant.issued_at;
        held.expires_at = grant.expires_at;
        held.deadline = now.mono + Duration::from_millis(grant.expires_at - now.wall);
        Ok(Reply::Renewed {
            expires_at: grant.expires_at,
        })
    }

    fn set(&mut self, seat: SeatId, muted: bool, deafened: bool) -> Result<Reply, Refusal> {
        let index = self.find(seat).ok_or(Refusal::Unknown)?;
        let held = &mut self.seats[index];
        if held.picture.is_some() {
            let plain = !muted && !deafened;
            return plain.then_some(Reply::Done).ok_or(Refusal::Unknown);
        }
        held.muted = muted;
        held.deafened = deafened;
        if held.is_silent() {
            held.voice.silence();
        }
        if deafened {
            held.slots.iter_mut().for_each(Slot::interrupt);
        }
        if held.is_silent() {
            self.at_listeners(seat, Slot::interrupt);
        }
        Ok(Reply::Done)
    }

    fn close_community(
        &mut self,
        origin: &str,
        community: &str,
        before: u64,
        keep: &[SeatId],
        now: Clock,
    ) -> Result<Reply, Refusal> {
        let community = self.community(origin, community)?;
        self.synced[community] = true;
        self.ended.end_community(community, before, now);
        for index in (0..self.seats.len()).rev() {
            let seat = &mut self.seats[index];
            if seat.community != community {
                continue;
            }
            if keep.contains(&seat.binding.seat_id) {
                seat.confirm_by = None;
                // An event may have been lost with the last connection.
                if seat.announced {
                    self.events.push(Event::Connected {
                        seat_id: seat.binding.seat_id.to_string(),
                    });
                }
                if seat.announced && seat.picture.is_none() {
                    self.events.push(Event::Speaking {
                        seat_id: seat.binding.seat_id.to_string(),
                        speaking: seat.voice.is_speaking(),
                    });
                }
            } else {
                self.remove(index, now);
            }
        }
        Ok(Reply::Done)
    }

    fn health(&self) -> Reply {
        Reply::Health {
            seats: self.voices(),
            connected: self
                .seats
                .iter()
                .filter(|s| s.announced && s.picture.is_none())
                .count(),
            rooms: self.rooms(),
            max_seats: self.limits.seats,
        }
    }

    /// A new connection starts from what the SFU holds, not from old events.
    pub fn gateway_connected(&mut self) -> Event {
        self.events.clear();
        self.synced.fill(false);
        Event::Hello {
            seats: self.seat_ids(),
        }
    }

    /// No later connection has asked for any seat yet. One that was already
    /// waiting to be confirmed gets no more time.
    pub fn gateway_lost(&mut self, now: Instant) {
        for seat in &mut self.seats {
            seat.confirm_by.get_or_insert(now + CONFIRM_WITHIN);
        }
    }

    /// Take one datagram from the media socket. The next `tick` sends what it
    /// leads to.
    pub fn datagram(&mut self, bytes: &[u8], source: SocketAddr, now: Clock) {
        if source.ip() != self.net.relay || bytes.len() > LARGEST_DATAGRAM {
            return;
        }
        let Some(input) = peer::parse(bytes, source, self.net.local, now.mono) else {
            return;
        };
        // Newest first: the relay may give a new client the address of an old one.
        let owner = self.seats.iter().rposition(|s| s.peer.accepts(&input));
        let Some(index) = owner else { return };
        let seat = &mut self.seats[index];
        if let Some(picture) = &mut seat.picture
            && !picture
                .intake
                .take(peer::is_rtp(bytes), bytes.len(), now.mono)
        {
            return;
        }
        let packet = seat.peer.receive(input, source, bytes, &self.net, now.mono);
        match (packet, seat.binding.role) {
            (Some(packet), Role::Send(_)) => self.show(index, &packet, now),
            (Some(packet), _) => self.forward(index, &packet, now),
            (None, _) => {}
        }
    }

    fn forward(&mut self, from: usize, packet: &RtpPacket, now: Clock) {
        let seat = &mut self.seats[from];
        // The offer rules already leave a listener no section to send in.
        if seat.binding.role != Role::Publish || seat.is_silent() || now.mono >= seat.deadline {
            return;
        }
        let speaker = seat.binding.seat_id;
        let position = Position {
            ssrc: *packet.header.ssrc,
            seq: *packet.seq_no,
            time: packet.header.timestamp,
        };
        if packet.payload.is_empty() {
            self.at_listeners(speaker, |slot| slot.skip(position));
            return;
        }
        let seat = &mut self.seats[from];
        if !seat.allowance.take(packet.payload.len(), now.mono) {
            return;
        }
        let level = packet.header.ext_vals.audio_level;
        seat.voice.hear(level, packet.payload.len(), now.mono);
        let (community, channel) = (seat.community, seat.channel.clone());

        for listener in &mut self.seats {
            if !listener.is_in(community, &channel) || !listener.announced || listener.deafened {
                continue;
            }
            // The speaker has no slot for itself.
            let Some(slot) = listener.slot_of(speaker) else {
                continue;
            };
            if let Some(rewritten) = listener.slots[slot].rewrite(position, now.mono) {
                listener.peer.write(slot, &rewritten, packet, now.mono);
            }
        }
    }

    /// Pass one packet of a camera or screen on to everybody who watches it.
    fn show(&mut self, from: usize, packet: &RtpPacket, now: Clock) {
        let seat = &mut self.seats[from];
        let Some(picture) = &mut seat.picture else {
            return;
        };
        if now.mono >= seat.deadline {
            return;
        }
        let position = Position {
            ssrc: *packet.header.ssrc,
            seq: *packet.seq_no,
            time: packet.header.timestamp,
        };
        let key = detect_vp8_keyframe(&packet.payload);
        if key {
            picture.keys.arrived();
        }
        let sender = seat.binding.seat_id;
        for viewer in self.seats.iter_mut().filter(|s| s.announced) {
            if let Some(picture) = &mut viewer.picture
                && picture.watches(sender)
                && let empty = packet.payload.is_empty()
                && let Some(rewritten) = picture.follow.rewrite(position, key, empty)
            {
                viewer.peer.write(0, &rewritten, packet, now.mono);
            }
        }
    }

    /// Collect what viewers need and ask the senders, each at most once a second.
    fn ask_for_keys(&mut self, now: Instant) {
        let mut wishes: Vec<(SeatId, bool)> = Vec::new();
        for seat in &mut self.seats {
            let wish = seat.peer.take_key_wish();
            if let Some(picture) = &seat.picture
                && let Some(sender) = picture.needs.get(1)
            {
                let blind = seat.announced && picture.follow.is_waiting();
                if wish || blind {
                    wishes.push((*sender, blind));
                }
            }
        }
        for seat in self.seats.iter_mut().filter(|s| s.announced) {
            let Some(picture) = &mut seat.picture else {
                continue;
            };
            let id = seat.binding.seat_id;
            let mut mine = wishes.iter().filter(|(sender, _)| *sender == id);
            if mine.clone().next().is_some() {
                picture.keys.want();
            }
            if picture.keys.due(mine.any(|(_, blind)| *blind), now) {
                seat.peer.ask_for_key(now);
            }
        }
    }

    /// Run timers, close what has ended and note what changed.
    pub fn tick(&mut self, now: Clock) {
        for index in (0..self.seats.len()).rev() {
            let seat = &mut self.seats[index];
            if now.mono >= seat.deadline || now.wall >= seat.expires_at {
                self.end(index, Reason::Expired, now);
                continue;
            }
            if seat.confirm_by.is_some_and(|at| now.mono >= at) {
                self.end(index, Reason::Unconfirmed, now);
                continue;
            }
            if now.mono >= seat.peer.wake() {
                seat.peer.advance(&self.net, now.mono);
            }
            if seat.peer.has_failed() || (!seat.peer.is_ready() && now.mono >= seat.connect_by) {
                self.end(index, Reason::Media, now);
                continue;
            }
            let seat_id = seat.binding.seat_id;
            if !seat.announced && seat.peer.is_ready() {
                seat.announced = true;
                self.events.push(Event::Connected {
                    seat_id: seat_id.to_string(),
                });
            }
            while !seat.waiting.is_empty()
                && let Some(slot) = slots::available(&seat.slots, now.mono)
            {
                let speaker = seat.waiting.remove(0);
                seat.slots[slot].give(speaker);
                self.events.push(Event::Slot {
                    seat_id: seat_id.to_string(),
                    speaker_id: speaker.to_string(),
                    slot,
                });
            }
            if let Some(speaking) = seat.voice.change(now.mono) {
                let seat_id = seat_id.to_string();
                self.events.push(Event::Speaking { seat_id, speaking });
            }
        }
        self.ask_for_keys(now.mono);
        self.ended.prune(now.mono);
    }

    fn end(&mut self, index: usize, reason: Reason, now: Clock) {
        let seat_id = self.seats[index].binding.seat_id.to_string();
        self.remove(index, now);
        self.events.push(Event::SeatClosed { seat_id, reason });
    }

    fn remove(&mut self, index: usize, now: Clock) {
        let seat = self.seats.remove(index);
        self.ended.end_seat(seat.binding.seat_id, now);
        seat.peer.close(&self.net, now.mono);
        let gone = seat.binding.seat_id;
        self.at_listeners(gone, |slot| slot.free(now.mono));
        for listener in &mut self.seats {
            listener.waiting.retain(|speaker| *speaker != gone);
        }
        // They are newer, so they come after it in the list, and whoever goes
        // through the list backwards is not disturbed.
        while let Some(index) = self.seats.iter().rposition(|s| s.needs(gone)) {
            self.end(index, Reason::Media, now);
        }
    }

    /// The seats that are not for a camera or screen.
    fn voices(&self) -> usize {
        self.seats.iter().filter(|s| s.picture.is_none()).count()
    }

    /// Change the slot that `speaker` holds at every listener.
    fn at_listeners(&mut self, speaker: SeatId, change: impl Fn(&mut Slot)) {
        for listener in &mut self.seats {
            if let Some(slot) = listener.slot_of(speaker) {
                change(&mut listener.slots[slot]);
            }
        }
    }

    fn verify(
        &self,
        community: usize,
        channel: &str,
        token: &str,
        now: Clock,
    ) -> Option<grant::Grant> {
        let Community {
            origin,
            community,
            key,
        } = &self.communities[community];
        let room = Room {
            origin,
            community,
            channel,
        };
        grant::verify(key, room, token, now.wall)
    }

    fn community(&self, origin: &str, community: &str) -> Result<usize, Refusal> {
        self.communities
            .iter()
            .position(|c| c.origin == origin && c.community == community)
            .ok_or(Refusal::Unknown)
    }

    fn find(&self, seat: SeatId) -> Option<usize> {
        self.seats.iter().position(|s| s.binding.seat_id == seat)
    }

    fn rooms(&self) -> usize {
        let first_of_room = |(index, seat): &(usize, &Seat)| {
            !self.seats[..*index]
                .iter()
                .any(|s| s.is_in(seat.community, &seat.channel))
        };
        let voices = self.seats.iter().enumerate();
        let voices = voices.filter(|(_, s)| s.picture.is_none());
        voices.filter(first_of_room).count()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use data_encoding::BASE64URL_NOPAD;
    use ed25519_dalek::{Signer, SigningKey};
    use serde_json::json;

    use crate::support::{self, Client, ORIGIN, claims, now_ms, signer};

    const OFFER: &str = include_str!("../tests/fixtures/chromium_publish.sdp");

    fn grant(signer: &SigningKey, now: Clock) -> String {
        let claims = json!({
            "version": 2, "audience": "intercord-sfu", "origin": "o", "community": "c",
            "member": format!("m_{}", BASE64URL_NOPAD.encode(&[1; 32])), "generation": 1,
            "session": BASE64URL_NOPAD.encode(&[2; 32]),
            "seat_id": BASE64URL_NOPAD.encode(&[3; 16]), "channel_id": "v", "seat": "publish",
            "issued_at": now.wall, "expires_at": now.wall + 60_000
        });
        let payload = BASE64URL_NOPAD.encode(claims.to_string().as_bytes());
        let signed = format!("icvg2.{payload}");
        let signature = signer.sign(signed.as_bytes()).to_bytes();
        format!("{signed}.{}", BASE64URL_NOPAD.encode(&signature))
    }

    fn open(engine: &mut Engine, signer: &SigningKey, now: Clock) -> Reply {
        let request = Request::Open(Open {
            origin: "o".into(),
            community: "c".into(),
            channel: "v".into(),
            grant: grant(signer, now),
            muted: false,
            deafened: false,
            sdp: OFFER.into(),
        });
        engine.handle(request, now)
    }

    fn engine(signer: &SigningKey, now: Instant) -> Engine {
        let socket = mio::net::UdpSocket::bind("127.0.0.1:0".parse().unwrap()).unwrap();
        let net = Net {
            local: socket.local_addr().unwrap(),
            relay: "127.0.0.1".parse().unwrap(),
            socket,
        };
        let community = Community {
            origin: "o".into(),
            community: "c".into(),
            key: signer.verifying_key(),
        };
        let mut engine = Engine::new(vec![community], Limits::default(), net, now);
        engine.synced[0] = true;
        engine
    }

    fn closed(engine: &mut Engine) -> Vec<Reason> {
        let events = engine.take_events().into_iter();
        let reasons = events.filter_map(|event| match event {
            Event::SeatClosed { reason, .. } => Some(reason),
            _ => None,
        });
        reasons.collect()
    }

    #[test]
    fn a_seat_that_never_connects_is_closed() {
        let signer = SigningKey::from_bytes(&[5; 32]);
        let start = Clock {
            mono: Instant::now(),
            wall: 1_000_000,
        };
        let mut engine = engine(&signer, start.mono);
        assert!(matches!(
            open(&mut engine, &signer, start),
            Reply::Answer { .. }
        ));
        let after = |ms: u64| Clock {
            mono: start.mono + Duration::from_millis(ms),
            wall: start.wall + ms,
        };
        engine.tick(after(19_999));
        assert_eq!(engine.seats.len(), 1);
        assert!(engine.wake().unwrap() <= after(20_000).mono);
        engine.tick(after(20_000));
        assert_eq!(engine.seats.len(), 0);
        assert_eq!(closed(&mut engine), [Reason::Media]);
    }

    #[test]
    fn a_seat_expires_on_whichever_clock_is_first() {
        let signer = SigningKey::from_bytes(&[5; 32]);
        let start = Clock {
            mono: Instant::now(),
            wall: 1_000_000,
        };
        for (mono, wall) in [(60_000, 0), (0, 60_000)] {
            let mut engine = engine(&signer, start.mono);
            open(&mut engine, &signer, start);
            engine.tick(Clock {
                mono: start.mono + Duration::from_millis(mono),
                wall: start.wall + wall,
            });
            assert_eq!(closed(&mut engine), [Reason::Expired]);
        }
    }

    #[test]
    fn seats_outlive_the_gateway_by_ten_seconds_unless_kept() {
        let signer = SigningKey::from_bytes(&[5; 32]);
        let start = Clock {
            mono: Instant::now(),
            wall: 1_000_000,
        };
        let after = |ms: u64| Clock {
            mono: start.mono + Duration::from_millis(ms),
            wall: start.wall + ms,
        };
        let seat = SeatId::parse(&BASE64URL_NOPAD.encode(&[3; 16])).unwrap();
        let sync = |engine: &mut Engine, keep: Vec<SeatId>, now: Clock| {
            let request = Request::CloseCommunity {
                origin: "o".into(),
                community: "c".into(),
                before: now.wall,
                keep,
            };
            assert_eq!(engine.handle(request, now), Reply::Done);
        };

        // Lost twice, but the first loss counts.
        let mut unconfirmed = engine(&signer, start.mono);
        open(&mut unconfirmed, &signer, start);
        unconfirmed.gateway_lost(after(1_000).mono);
        unconfirmed.gateway_lost(after(9_000).mono);
        unconfirmed.tick(after(10_999));
        assert_eq!(unconfirmed.seats.len(), 1);
        assert!(unconfirmed.wake().unwrap() <= after(11_000).mono);
        unconfirmed.tick(after(11_000));
        assert_eq!(closed(&mut unconfirmed), [Reason::Unconfirmed]);

        // Kept in time. The next loss starts another ten seconds.
        let mut kept = engine(&signer, start.mono);
        open(&mut kept, &signer, start);
        kept.gateway_lost(after(1_000).mono);
        sync(&mut kept, vec![seat], after(5_000));
        kept.tick(after(11_000));
        assert_eq!(kept.seats.len(), 1);
        kept.gateway_lost(after(12_000).mono);
        kept.tick(after(19_999));
        assert_eq!(kept.seats.len(), 1);
        // Left out, it ends before the reply, without an event.
        sync(&mut kept, vec![], after(19_999));
        assert_eq!(kept.seats.len(), 0);
        assert_eq!(closed(&mut kept), []);

        // An expiry that comes first still counts.
        let mut expired = engine(&signer, start.mono);
        open(&mut expired, &signer, start);
        expired.gateway_lost(after(55_000).mono);
        expired.seats[0].connect_by = after(90_000).mono;
        expired.tick(after(60_000));
        assert_eq!(closed(&mut expired), [Reason::Expired]);
    }

    fn after(start: Clock, ms: u64) -> Clock {
        Clock {
            mono: start.mono + Duration::from_millis(ms),
            wall: start.wall + ms,
        }
    }

    /// One connected seat, its ID and the time it was opened.
    fn connected() -> (Engine, SigningKey, SeatId, Clock) {
        let signer = SigningKey::from_bytes(&[5; 32]);
        let start = Clock {
            mono: Instant::now(),
            wall: 1_000_000,
        };
        let mut engine = engine(&signer, start.mono);
        open(&mut engine, &signer, start);
        engine.seats[0].peer.pretend_ready();
        engine.tick(start);
        engine.take_events();
        let seat = engine.seats[0].binding.seat_id;
        (engine, signer, seat, start)
    }

    #[test]
    fn only_new_credentials_put_a_seat_on_a_new_deadline() {
        let (mut engine, _, seat, start) = connected();
        let offer = |engine: &mut Engine, sdp: String, ms| {
            let reply = engine.handle(Request::Restart { seat, sdp }, after(start, ms));
            assert!(matches!(reply, Reply::Restarted { .. }));
        };
        // The same offer again is not a restart, so nothing has to reconnect.
        offer(&mut engine, OFFER.into(), 5_000);
        engine.tick(after(start, 26_000));
        assert_eq!(engine.seats.len(), 1);

        let old = OFFER.lines().find(|line| line.starts_with("a=ice-ufrag:"));
        let restart = OFFER.replace(old.unwrap(), "a=ice-ufrag:abcd");
        offer(&mut engine, restart, 26_000);
        engine.tick(after(start, 45_999));
        assert_eq!(engine.seats.len(), 1, "a restart gets its own 20 seconds");
        engine.tick(after(start, 46_000));
        assert_eq!(closed(&mut engine), [Reason::Media]);
    }

    #[test]
    fn a_renewal_does_not_confirm_a_seat() {
        let (mut engine, signer, seat, start) = connected();
        engine.gateway_lost(after(start, 1_000).mono);
        engine.gateway_connected();
        let renew = Request::Renew {
            seat,
            grant: grant(&signer, after(start, 2_000)),
        };
        let renewed = engine.handle(renew, after(start, 2_000));
        assert!(matches!(renewed, Reply::Renewed { .. }));
        engine.tick(after(start, 10_999));
        assert_eq!(engine.seats.len(), 1);
        engine.tick(after(start, 11_000));
        assert_eq!(closed(&mut engine), [Reason::Unconfirmed]);
    }

    #[test]
    fn a_seat_stops_speaking_the_moment_it_is_muted() {
        for (muted, deafened) in [(true, false), (false, true)] {
            let (mut engine, _, seat, start) = connected();
            let speaking = |speaking| Event::Speaking {
                seat_id: seat.to_string(),
                speaking,
            };
            engine.seats[0].voice.hear(Some(-10), 80, start.mono);
            engine.tick(start);
            assert_eq!(engine.take_events(), [speaking(true)]);
            let set = Request::Set {
                seat,
                muted,
                deafened,
            };
            assert_eq!(engine.handle(set, start), Reply::Done);
            engine.tick(start);
            assert_eq!(engine.take_events(), [speaking(false)]);
        }
    }

    #[test]
    fn a_kept_seat_is_described_again() {
        let (mut engine, _, seat, start) = connected();
        engine.seats[0].voice.hear(Some(-10), 80, start.mono);
        engine.tick(start);
        engine.gateway_lost(start.mono);
        assert_eq!(
            engine.gateway_connected(),
            Event::Hello {
                seats: vec![seat.to_string()]
            }
        );
        let keep = Request::CloseCommunity {
            origin: "o".into(),
            community: "c".into(),
            before: 0,
            keep: vec![seat],
        };
        engine.handle(keep, start);
        let seat_id = seat.to_string();
        let expected = [
            Event::Connected {
                seat_id: seat_id.clone(),
            },
            Event::Speaking {
                seat_id,
                speaking: true,
            },
        ];
        assert_eq!(engine.take_events(), expected);
    }

    /// Real clients on this engine, with every step in the test's hands.
    struct Call {
        engine: Engine,
        clients: [Client; 2],
    }

    impl Call {
        fn clock() -> Clock {
            Clock {
                mono: Instant::now(),
                wall: now_ms(),
            }
        }

        fn new() -> Self {
            let mut engine = engine(&signer(), Instant::now());
            engine.communities[0].origin = ORIGIN.into();
            engine.communities[0].community = "one".into();
            let clients = [1, 2].map(|name| {
                let (mut client, sdp) = Client::new(name, true);
                let request = Request::Open(Open {
                    origin: ORIGIN.into(),
                    community: "one".into(),
                    channel: "voice".into(),
                    grant: support::grant(&claims("one", "voice", "publish")),
                    muted: false,
                    deafened: false,
                    sdp,
                });
                let reply = engine.handle(request, Self::clock());
                client.accept(&serde_json::to_value(&reply).unwrap());
                client
            });
            let mut call = Self { engine, clients };
            let end = Instant::now() + Duration::from_secs(15);
            while !call.engine.seats.iter().all(|seat| seat.announced)
                || !call.clients.iter().all(|client| client.connected)
            {
                assert!(Instant::now() < end, "timed out");
                call.clients.iter_mut().for_each(Client::pump);
                call.receive();
                call.engine.tick(Self::clock());
                std::thread::sleep(Duration::from_millis(2));
            }
            call
        }

        /// Take everything from the socket without sending what it leads to.
        fn receive(&mut self) {
            let mut buffer = [0; 2_048];
            while let Ok((length, source)) = self.engine.net.receive(&mut buffer) {
                self.engine
                    .datagram(&buffer[..length], source, Self::clock());
            }
        }

        /// The audio packets waiting at the second client.
        fn arrived(&self) -> usize {
            std::thread::sleep(Duration::from_millis(30));
            let mut buffer = [0; 2_048];
            let mut audio = 0;
            while self.clients[1].socket.recv_from(&mut buffer).is_ok() {
                audio += usize::from(buffer[0] >> 6 == 2 && !(192..=223).contains(&buffer[1]));
            }
            audio
        }
    }

    #[test]
    fn nothing_queued_follows_the_reply_to_a_close_or_mute() {
        for closes in [true, false] {
            let mut call = Call::new();
            call.arrived();
            (0..5).for_each(|_| call.clients[0].say());
            std::thread::sleep(Duration::from_millis(30));
            call.receive();
            assert!(call.engine.seats[1].peer.has_queued());
            assert_eq!(call.arrived(), 0, "it is still queued here");

            let seat = call.engine.seats[0].binding.seat_id;
            let request = if closes {
                Request::Close { seat }
            } else {
                Request::Set {
                    seat,
                    muted: true,
                    deafened: false,
                }
            };
            assert_eq!(call.engine.handle(request, Call::clock()), Reply::Done);
            assert_eq!(call.arrived(), 5, "sent before the reply");
            (0..5).for_each(|_| call.clients[0].say());
            std::thread::sleep(Duration::from_millis(30));
            call.receive();
            call.engine.tick(Call::clock());
            assert_eq!(call.arrived(), 0, "sent after the reply");
        }
    }
}
