use std::{cell::RefCell, collections::BTreeMap};

use nanocode_code_mode::remote::{WireDecoder, WireEncoder};

use super::bridge;

struct WireState {
    next_id: u32,
    encoders: BTreeMap<u32, WireEncoder>,
    decoders: BTreeMap<u32, WireDecoder>,
    output: Vec<u8>,
}

impl WireState {
    fn new() -> Self {
        Self {
            next_id: 1,
            encoders: BTreeMap::new(),
            decoders: BTreeMap::new(),
            output: Vec::new(),
        }
    }

    fn alloc_id(&mut self) -> u32 {
        let id = self.next_id;
        assert!(id != 0, "wire id must be nonzero");
        self.next_id = self.next_id.wrapping_add(1).max(1);
        id
    }

    fn set_error(&mut self, message: impl AsRef<str>) -> i32 {
        self.output.clear();
        self.output.extend_from_slice(message.as_ref().as_bytes());
        -1
    }
}

thread_local! {
    static WIRE: RefCell<WireState> = RefCell::new(WireState::new());
}

fn parse_length_prefixed(input: &[u8]) -> Result<Vec<&str>, String> {
    let mut frames = Vec::new();
    let mut offset = 0usize;
    while offset < input.len() {
        let header_end = offset
            .checked_add(4)
            .ok_or_else(|| "wire batch length overflow".to_owned())?;
        if header_end > input.len() {
            return Err("truncated wire frame length prefix".to_owned());
        }
        let len = u32::from_le_bytes([
            input[offset],
            input[offset + 1],
            input[offset + 2],
            input[offset + 3],
        ]) as usize;
        offset = header_end;
        let end = offset
            .checked_add(len)
            .ok_or_else(|| "wire frame length overflow".to_owned())?;
        if end > input.len() {
            return Err("truncated wire frame payload".to_owned());
        }
        let text = std::str::from_utf8(&input[offset..end])
            .map_err(|issue| format!("wire frame is not valid UTF-8: {issue}"))?;
        frames.push(text);
        offset = end;
    }
    Ok(frames)
}

#[unsafe(no_mangle)]
pub extern "C" fn wire_encoder_new() -> u32 {
    WIRE.with_borrow_mut(|state| {
        let id = state.alloc_id();
        state.encoders.insert(id, WireEncoder::new());
        id
    })
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn wire_encoder_encode(handle: u32, pointer: *mut u8, length: usize) -> i32 {
    let bytes = unsafe { bridge::take_bytes(pointer, length) };
    WIRE.with_borrow_mut(|state| {
        let frames = match parse_length_prefixed(&bytes) {
            Ok(frames) => frames,
            Err(error) => return state.set_error(error),
        };
        let Some(encoder) = state.encoders.get_mut(&handle) else {
            return state.set_error("unknown wire encoder handle");
        };
        let encoded = encoder.encode_batch(&frames);
        let Ok(len) = i32::try_from(encoded.len()) else {
            return state.set_error("encoded wire output exceeds i32 length");
        };
        state.output = encoded;
        len
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn wire_encoder_free(handle: u32) {
    WIRE.with_borrow_mut(|state| {
        state.encoders.remove(&handle);
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn wire_decoder_new(max_frame_bytes: usize) -> u32 {
    WIRE.with_borrow_mut(|state| {
        let id = state.alloc_id();
        state.decoders.insert(id, WireDecoder::new(max_frame_bytes));
        id
    })
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn wire_decoder_decode(handle: u32, pointer: *mut u8, length: usize) -> i32 {
    let bytes = unsafe { bridge::take_bytes(pointer, length) };
    WIRE.with_borrow_mut(|state| {
        let Some(decoder) = state.decoders.get_mut(&handle) else {
            return state.set_error("unknown wire decoder handle");
        };
        let frames = match decoder.decode(&bytes) {
            Ok(frames) => frames,
            Err(error) => return state.set_error(error.to_string()),
        };
        let mut out = Vec::new();
        for frame in &frames {
            let Ok(len) = u32::try_from(frame.len()) else {
                return state.set_error("decoded wire frame exceeds u32 length");
            };
            out.extend_from_slice(&len.to_le_bytes());
            out.extend_from_slice(frame.as_bytes());
        }
        let Ok(total) = i32::try_from(out.len()) else {
            return state.set_error("decoded wire batch exceeds i32 length");
        };
        state.output = out;
        total
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn wire_decoder_free(handle: u32) {
    WIRE.with_borrow_mut(|state| {
        state.decoders.remove(&handle);
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn wire_output_ptr() -> *const u8 {
    WIRE.with_borrow(|state| state.output.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn wire_output_len() -> usize {
    WIRE.with_borrow(|state| state.output.len())
}
