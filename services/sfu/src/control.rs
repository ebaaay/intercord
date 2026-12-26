//! The buffered connection to the gateway.

use std::io::{self, Read, Write};

use crate::wire::{self, MAX_FRAME, Request};

/// A gateway that lets this much pile up has stopped reading.
const MAX_OUTPUT: usize = 1 << 20;

/// The peer left, broke the protocol or stopped reading.
#[derive(Debug)]
pub struct Closed(pub &'static str);

pub struct Connection<S> {
    pub stream: S,
    input: Vec<u8>,
    output: Vec<u8>,
}

impl<S: Read + Write> Connection<S> {
    pub fn new(stream: S) -> Self {
        Self {
            stream,
            input: Vec::new(),
            output: Vec::new(),
        }
    }

    /// Read once. `false` means the stream has nothing more for now.
    pub fn read(&mut self) -> Result<bool, Closed> {
        if self.input.len() >= 4 + MAX_FRAME {
            return Ok(true);
        }
        let mut chunk = [0; 16_384];
        match self.stream.read(&mut chunk) {
            Ok(0) => Err(Closed("the gateway disconnected")),
            Ok(read) => {
                self.input.extend_from_slice(&chunk[..read]);
                Ok(true)
            }
            Err(error) => match error.kind() {
                io::ErrorKind::WouldBlock => Ok(false),
                io::ErrorKind::Interrupted => Ok(true),
                _ => Err(Closed("the gateway disconnected")),
            },
        }
    }

    pub fn next(&mut self) -> Result<Option<(u64, Request)>, Closed> {
        let Some(header) = self.input.first_chunk::<4>() else {
            return Ok(None);
        };
        let length = u32::from_be_bytes(*header) as usize;
        if !(1..=MAX_FRAME).contains(&length) {
            return Err(Closed("a control message has an invalid length"));
        }
        let Some(body) = self.input.get(4..4 + length) else {
            return Ok(None);
        };
        let request = wire::decode(body).ok_or(Closed("a control message is not valid"))?;
        self.input.drain(..4 + length);
        Ok(Some(request))
    }

    pub fn push(&mut self, frame: &[u8]) -> Result<(), Closed> {
        if self.output.len() + frame.len() > MAX_OUTPUT {
            return Err(Closed("the gateway stopped reading"));
        }
        self.output.extend_from_slice(frame);
        Ok(())
    }

    /// Write as much as the stream takes now.
    pub fn flush(&mut self) -> Result<(), Closed> {
        let mut written = 0;
        while written < self.output.len() {
            match self.stream.write(&self.output[written..]) {
                Ok(0) => return Err(Closed("the gateway disconnected")),
                Ok(count) => written += count,
                Err(error) => match error.kind() {
                    io::ErrorKind::WouldBlock => break,
                    io::ErrorKind::Interrupted => {}
                    _ => return Err(Closed("the gateway disconnected")),
                },
            }
        }
        self.output.drain(..written);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;

    #[derive(Default)]
    struct Pipe {
        input: VecDeque<u8>,
        stuck: bool,
    }

    impl Read for Pipe {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            if self.input.is_empty() {
                return Err(io::ErrorKind::WouldBlock.into());
            }
            self.input.read(buffer)
        }
    }

    impl Write for Pipe {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            if self.stuck {
                return Err(io::ErrorKind::WouldBlock.into());
            }
            Ok(bytes.len().min(3))
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    fn frame(body: &[u8]) -> Vec<u8> {
        [&(body.len() as u32).to_be_bytes(), body].concat()
    }

    #[test]
    fn requests_may_arrive_in_pieces_or_together() {
        let health = frame(br#"{"version":1,"id":1,"type":"health"}"#);
        let mut connection = Connection::new(Pipe::default());
        for byte in [&health[..], &health[..]].concat() {
            connection.stream.input.push_back(byte);
            assert!(connection.read().unwrap());
            if connection.input.len() < health.len() {
                assert!(connection.next().unwrap().is_none());
            } else {
                assert!(connection.next().unwrap().is_some());
            }
        }
        connection
            .stream
            .input
            .extend([&health[..], &health].concat());
        assert!(connection.read().unwrap());
        assert!(connection.next().unwrap().is_some());
        assert!(connection.next().unwrap().is_some());
        assert!(connection.next().unwrap().is_none());
        assert!(!connection.read().unwrap());
    }

    #[test]
    fn a_broken_or_oversized_message_ends_the_connection() {
        for bad in [
            frame(b""),
            frame(b"{}"),
            (MAX_FRAME as u32 + 1).to_be_bytes().to_vec(),
            u32::MAX.to_be_bytes().to_vec(),
        ] {
            let mut connection = Connection::new(Pipe::default());
            connection.stream.input.extend(&bad);
            connection.read().unwrap();
            assert!(connection.next().is_err());
        }
    }

    #[test]
    fn input_and_output_stay_bounded() {
        let mut connection = Connection::new(Pipe::default());
        connection.stream.input = vec![1; 4 * MAX_FRAME].into();
        for _ in 0..100 {
            connection.read().unwrap();
        }
        assert!(connection.input.len() < 4 + MAX_FRAME + 16_384);

        let mut connection = Connection::new(Pipe::default());
        connection.stream.stuck = true;
        let pushed = (0..100)
            .take_while(|_| connection.push(&[0; 65_536]).is_ok() && connection.flush().is_ok());
        assert_eq!(pushed.count(), MAX_OUTPUT / 65_536);
        connection.stream.stuck = false;
        connection.flush().unwrap();
        assert!(connection.output.is_empty());
    }
}
