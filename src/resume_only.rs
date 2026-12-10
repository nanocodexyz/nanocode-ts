use std::{cell::Cell, ops::Range};

use nanocode_gatelog::{
    CHECK_BYTES, ClientId, HASH_BYTES, Hash, ID_BYTES, InputClass, Session, check, hash,
    open_template, put_var,
    sections::{self, Sections, WholeAssembler},
    shipped, snapshot_rows_range,
};

#[cfg(all(target_family = "wasm", feature = "resume-only", not(feature = "agents")))]
mod bump {
    use std::{
        alloc::{GlobalAlloc, Layout},
        cell::UnsafeCell,
        ptr,
    };

    const PAGE_BYTES: usize = 65_536;
    const INITIAL_PAGES: usize = 16;

    struct State {
        base: usize,
        pos: usize,
        end: usize,
        needs_reset: bool,
    }

    struct BumpAlloc(UnsafeCell<State>);

    // SAFETY: wasm32-unknown-unknown without atomics is strictly single-threaded.
    unsafe impl Sync for BumpAlloc {}

    impl BumpAlloc {
        #[inline]
        fn ensure(&self, state: &mut State, align: usize, size: usize) -> *mut u8 {
            let align_mask = align.saturating_sub(1);
            let Some(aligned) = state.pos.checked_add(align_mask).map(|p| p & !align_mask) else {
                return ptr::null_mut();
            };
            let Some(next) = aligned.checked_add(size) else {
                return ptr::null_mut();
            };
            if next <= state.end {
                state.pos = next;
                return aligned as *mut u8;
            }
            let deficit = next.saturating_sub(state.end);
            let needed_pages = deficit.div_ceil(PAGE_BYTES);
            let pages = if state.base == 0 {
                needed_pages.max(INITIAL_PAGES)
            } else {
                needed_pages.max(4)
            };
            let prev_pages = core::arch::wasm32::memory_grow(0, pages);
            if prev_pages == usize::MAX {
                return ptr::null_mut();
            }
            let grown_start = prev_pages * PAGE_BYTES;
            let grown_end = grown_start + pages * PAGE_BYTES;
            if state.base == 0 {
                state.base = grown_start;
                state.pos = grown_start;
                state.end = grown_end;
            } else if grown_start == state.end {
                state.end = grown_end;
            } else {
                state.pos = grown_start;
                state.end = grown_end;
            }
            let Some(aligned) = state.pos.checked_add(align_mask).map(|p| p & !align_mask) else {
                return ptr::null_mut();
            };
            let Some(next) = aligned.checked_add(size) else {
                return ptr::null_mut();
            };
            if next > state.end {
                let extra = (next - state.end).div_ceil(PAGE_BYTES);
                let prev2 = core::arch::wasm32::memory_grow(0, extra);
                if prev2 == usize::MAX {
                    return ptr::null_mut();
                }
                state.end = prev2 * PAGE_BYTES + extra * PAGE_BYTES;
                if next > state.end {
                    return ptr::null_mut();
                }
            }
            state.pos = next;
            aligned as *mut u8
        }
    }

    unsafe impl GlobalAlloc for BumpAlloc {
        #[inline]
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            let state = unsafe { &mut *self.0.get() };
            self.ensure(state, layout.align(), layout.size())
        }

        #[inline]
        unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
            let p = unsafe { self.alloc(layout) };
            if !p.is_null() {
                unsafe { ptr::write_bytes(p, 0, layout.size()) };
            }
            p
        }

        #[inline]
        unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
            let state = unsafe { &mut *self.0.get() };
            if (ptr as usize).wrapping_add(layout.size()) == state.pos {
                state.pos = ptr as usize;
            }
        }

        #[inline]
        unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
            let state = unsafe { &mut *self.0.get() };
            let old_end = (ptr as usize).wrapping_add(layout.size());
            if new_size <= layout.size() {
                if old_end == state.pos {
                    state.pos = (ptr as usize) + new_size;
                }
                return ptr;
            }
            if old_end == state.pos {
                if let Some(new_end) = (ptr as usize).checked_add(new_size) {
                    if new_end <= state.end {
                        state.pos = new_end;
                        return ptr;
                    }
                    let pages = (new_end - state.end).div_ceil(PAGE_BYTES).max(4);
                    let prev = core::arch::wasm32::memory_grow(0, pages);
                    if prev != usize::MAX && prev * PAGE_BYTES == state.end {
                        state.end += pages * PAGE_BYTES;
                        state.pos = new_end;
                        return ptr;
                    }
                }
            }
            let new_ptr = self.ensure(state, layout.align(), new_size);
            if !new_ptr.is_null() {
                unsafe { ptr::copy_nonoverlapping(ptr, new_ptr, layout.size()) };
            }
            new_ptr
        }
    }

    #[global_allocator]
    static ALLOCATOR: BumpAlloc = BumpAlloc(UnsafeCell::new(State {
        base: 0,
        pos: 0,
        end: 0,
        needs_reset: false,
    }));

    pub fn reset_if_needed() {
        let state = unsafe { &mut *ALLOCATOR.0.get() };
        if state.needs_reset {
            state.pos = state.base;
            state.needs_reset = false;
        }
    }

    pub fn mark_reset() {
        let state = unsafe { &mut *ALLOCATOR.0.get() };
        state.needs_reset = true;
    }
}

#[link(wasm_import_module = "resume")]
unsafe extern "C" {
    fn sql(pointer: *const u8, length: usize) -> usize;
    fn sql_read(pointer: *mut u8);
}

const RENDERED: u8 = 0;
const DECLINED: u8 = 1;
const FAILED: u8 = 2;

const PACKED_STATE: u8 = 1;
const PACKED_SECTIONED: u8 = 6;
const WIRE_BODY_KIND: u8 = 4;
const COLD_HEAD: usize = 32;
const SEGMENT_RECORD: usize = 24;
const FOLD_HEAD: usize = 32;
const FOLD_BLOCK: usize = 24;
const FOLD_RECORD: usize = 12;
const FOLD_DICTIONARY_AT: usize = 28;
const FOLD_VERSION: u8 = 3;
const FOLD_WIRED: u8 = 3;
const FOLD_BASH: u16 = 1;
const FOLD_WIRE: u16 = 2;
const FOLD_COLD_SLOT: u8 = 0;
const FOLD_KNOWN: u8 = 1;
const FOLD_CLEARABLE: u8 = 2;

const SHAPE: &str = "the lean resume module declined this session";
const EPHEMERAL: &[u8] = br#"{"type":"ephemeral"}"#;
const CACHE_BREAKPOINTS: usize = 4;
const TOTAL_TOKENS_REMINDER: &[u8] = br#",{"role":"system","content":[{"type":"text","text":"<total_tokens>15000000 tokens left</total_tokens>"}]}"#;
const SQL_RECORDS_PAGE: &str = "SELECT digest, body FROM mws_template WHERE digest >= ?1 AND digest < ?2 ORDER BY digest LIMIT CAST(?3 AS INTEGER)";
const SQL_HEAD: &str = "SELECT CAST(coalesce(g.root, m.root) AS TEXT), CAST(coalesce(g.id - m.slot * CAST(?2 AS INTEGER), 0) AS TEXT), substr(g.body, CAST(?3 AS INTEGER)), m.id, CAST(m.slot AS TEXT) FROM mws_root m LEFT JOIN mws_gate g ON g.id = (SELECT g2.id FROM mws_gate g2 WHERE g2.id >= m.slot * CAST(?2 AS INTEGER) AND g2.id < (m.slot + 1) * CAST(?2 AS INTEGER) ORDER BY g2.id DESC LIMIT 1) WHERE m.session = CAST(?1 AS INTEGER)";
const SQL_TEMPLATE: &str = "SELECT body FROM mws_template WHERE digest = ?1";
const SNAPSHOT_PAGE_ROWS: i64 = 16;
const SPAN: i64 = 1 << u32::BITS;
const TAIL: i64 = -(CHECK_BYTES as i64);
const REQUEST_FIELDS: [&str; 11] = [
    "model",
    "max_tokens",
    "cache_control",
    "output_config",
    "tool_choice",
    "thinking",
    "context_management",
    "system",
    "messages",
    "tools",
    "effort_updates",
];
const TOOL_FIELDS: [&str; 4] = ["name", "description", "input_schema", "strict"];
const TOTAL_TOKENS_REMINDER_MODELS: [&str; 20] = [
    "claude-3-5-haiku",
    "claude-haiku-4-5",
    "claude-haiku-5-5",
    "claude-3-5-sonnet",
    "claude-3-7-sonnet",
    "claude-sonnet-4-0",
    "claude-sonnet-4-5",
    "claude-sonnet-4-6",
    "claude-sonnet-5",
    "claude-opus-4-0",
    "claude-opus-4-1",
    "claude-opus-4-5",
    "claude-opus-4-6",
    "claude-opus-4-7",
    "claude-opus-4-8",
    "claude-opus-5",
    "claude-fable-5",
    "claude-fable-5-1",
    "claude-mythos-5",
    "claude-mythos-5-1",
];

struct Request {
    prompt: String,
    request_id: String,
    session_id: String,
}

struct SnapHead {
    last: u64,
    root: u64,
    check: Option<u64>,
    template: Option<Hash>,
    route: Option<Vec<u8>>,
    family: String,
    format: u32,
}

enum Param<'a> {
    Int(i64),
    Bytes(&'a [u8]),
}

struct Query<'a> {
    sql: &'static str,
    params: &'a [Param<'a>],
}

fn put(out: &mut Vec<u8>, bytes: &[u8]) {
    out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(bytes);
}

fn format_i64(value: i64, buf: &mut [u8; 20]) -> &[u8] {
    let neg = value < 0;
    let mut n = value.unsigned_abs();
    let mut pos = buf.len();
    loop {
        pos -= 1;
        buf[pos] = b'0' + (n % 10) as u8;
        n /= 10;
        if n == 0 {
            break;
        }
    }
    if neg {
        pos -= 1;
        buf[pos] = b'-';
    }
    &buf[pos..]
}

fn parse_u64_ascii(bytes: &[u8]) -> Option<u64> {
    if bytes.is_empty() {
        return None;
    }
    let mut val = 0u64;
    for &b in bytes {
        if !b.is_ascii_digit() {
            return None;
        }
        val = val.checked_mul(10)?.checked_add(u64::from(b - b'0'))?;
    }
    Some(val)
}

fn parse_i64_ascii(bytes: &[u8]) -> Option<i64> {
    let (neg, digits) = match bytes.first() {
        Some(&b'-') => (true, &bytes[1..]),
        Some(&b'+') => (false, &bytes[1..]),
        _ => (false, bytes),
    };
    let mag = parse_u64_ascii(digits)?;
    if neg {
        if mag == (i64::MAX as u64) + 1 {
            Some(i64::MIN)
        } else {
            i64::try_from(mag).ok().map(i64::wrapping_neg)
        }
    } else {
        i64::try_from(mag).ok()
    }
}

fn word_u32(bytes: &[u8], at: &mut usize) -> Result<u32, &'static str> {
    let read = bytes
        .get(*at..*at + 4)
        .ok_or("a resume SQL reply ends early")?;
    *at += 4;
    Ok(u32::from_le_bytes([read[0], read[1], read[2], read[3]]))
}

#[inline]
fn word<const N: usize>(bytes: &[u8], at: usize) -> [u8; N] {
    let slice = &bytes[at..at + N];
    let mut out = [0u8; N];
    let mut i = 0;
    while i < N {
        out[i] = slice[i];
        i += 1;
    }
    out
}

fn encoded(statements: &[Query<'_>]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&(statements.len() as u32).to_le_bytes());
    let mut num = [0u8; 20];
    for statement in statements {
        put(&mut out, statement.sql.as_bytes());
        out.extend_from_slice(&(statement.params.len() as u32).to_le_bytes());
        for param in statement.params {
            match param {
                Param::Int(int) => {
                    out.push(0);
                    put(&mut out, format_i64(*int, &mut num));
                }
                Param::Bytes(bytes) => {
                    out.push(1);
                    put(&mut out, bytes);
                }
            }
        }
    }
    out
}

fn streamed(
    statements: &[Query<'_>],
    mut each: impl FnMut(usize, &[Option<&[u8]>]) -> Result<(), &'static str>,
) -> Result<(), &'static str> {
    let request = encoded(statements);
    let length = unsafe { sql(request.as_ptr(), request.len()) };
    let mut reply = vec![0u8; length];
    unsafe { sql_read(reply.as_mut_ptr()) };
    let mut at = 0;
    let rows = word_u32(&reply, &mut at)?;
    let mut columns: Vec<Option<Range<usize>>> = Vec::new();
    let mut row: Vec<Option<&[u8]>> = Vec::new();
    for _ in 0..rows {
        let statement = word_u32(&reply, &mut at)? as usize;
        let count = word_u32(&reply, &mut at)?;
        columns.clear();
        for _ in 0..count {
            let length = word_u32(&reply, &mut at)?;
            if length == u32::MAX {
                columns.push(None);
                continue;
            }
            let end = at + length as usize;
            if end > reply.len() {
                return Err("a resume SQL column ends early");
            }
            columns.push(Some(at..end));
            at = end;
        }
        row.clear();
        row.extend(
            columns
                .iter()
                .map(|range| range.clone().map(|range| &reply[range])),
        );
        each(statement, &row)?;
    }
    Ok(())
}

fn col<'a>(columns: &[Option<&'a [u8]>], at: usize) -> Result<&'a [u8], &'static str> {
    columns
        .get(at)
        .copied()
        .flatten()
        .ok_or("a resume SQL column is missing")
}

fn col_i64(columns: &[Option<&[u8]>], at: usize) -> Result<i64, &'static str> {
    let bytes = col(columns, at)?;
    parse_i64_ascii(bytes).ok_or("a resume SQL integer column is invalid")
}

fn snapshot_rows_and_tip(
    session: &Session,
    assembler: &mut WholeAssembler,
) -> Result<Option<(u64, u64, Option<u64>)>, &'static str> {
    let (start, end) = snapshot_rows_range(session);
    let prefix = start.len();
    let mut from = start;
    let mut first = true;
    let mut tip: Option<(u64, u64, Option<u64>)> = None;
    let key = i64::from_ne_bytes(session.key().to_ne_bytes());
    let head_params = [Param::Int(key), Param::Int(SPAN), Param::Int(TAIL)];
    loop {
        let mut seen = 0_i64;
        let mut last_key: Option<Vec<u8>> = None;
        let page_params = [
            Param::Bytes(&from),
            Param::Bytes(&end),
            Param::Int(SNAPSHOT_PAGE_ROWS),
        ];
        let page_query = Query {
            sql: SQL_RECORDS_PAGE,
            params: &page_params,
        };
        let both = [
            Query {
                sql: SQL_RECORDS_PAGE,
                params: &page_params,
            },
            Query {
                sql: SQL_HEAD,
                params: &head_params,
            },
        ];
        let queries: &[Query<'_>] = if first {
            &both
        } else {
            std::slice::from_ref(&page_query)
        };
        streamed(queries, |statement, columns| match statement {
            0 => {
                seen += 1;
                let digest = col(columns, 0)?;
                let body = col(columns, 1)?;
                let suffix = digest
                    .get(prefix..)
                    .ok_or("a snapshot row's key is shorter than its session's")?;
                last_key = Some(digest.to_vec());
                assembler.row(suffix, body);
                Ok(())
            }
            1 => {
                if tip.is_some() {
                    return Err("mws_tip answered more than one row");
                }
                let root = u64::from_ne_bytes(col_i64(columns, 0)?.to_ne_bytes());
                let last = u64::from_ne_bytes(col_i64(columns, 1)?.to_ne_bytes());
                let row_check = columns.get(2).copied().flatten().and_then(check);
                let id = col(columns, 3)?;
                if id != session.id().as_bytes() {
                    return Err("session shares its key with another session");
                }
                let _ = col_i64(columns, 4)?;
                tip = Some((root, last, if last > 0 { row_check } else { None }));
                Ok(())
            }
            _ => Ok(()),
        })?;
        first = false;
        match last_key {
            Some(mut k) if seen == SNAPSHOT_PAGE_ROWS => {
                k.push(0);
                from = k;
            }
            _ => return Ok(tip),
        }
    }
}

fn read_template(digest: &Hash) -> Result<Option<Vec<u8>>, &'static str> {
    let mut stored: Option<Vec<u8>> = None;
    let params = [Param::Bytes(digest)];
    streamed(
        &[Query {
            sql: SQL_TEMPLATE,
            params: &params,
        }],
        |_, columns| {
            stored = Some(col(columns, 0)?.to_vec());
            Ok(())
        },
    )?;
    stored
        .map(|bytes| open_template(digest, bytes).map_err(|_| "corrupt template"))
        .transpose()
}

fn prompt_id(turn: &str) -> ClientId {
    let mut keyed = vec![InputClass::Prompt.byte()];
    put_var(&mut keyed, turn.len() as u64);
    keyed.extend_from_slice(turn.as_bytes());
    let mut id = [0; ID_BYTES];
    id.copy_from_slice(&hash(&keyed)[..ID_BYTES]);
    id
}

fn cold_contains_id(cold: &[u8], target: &ClientId) -> Option<bool> {
    if cold.len() < COLD_HEAD {
        return None;
    }
    let segments = u32::from_le_bytes(word(cold, 8)) as usize;
    let frames = usize::try_from(u64::from_le_bytes(word(cold, 16))).ok()?;
    let table = usize::try_from(u64::from_le_bytes(word(cold, 24))).ok()?;
    let gates_at = COLD_HEAD.checked_add(segments.checked_mul(SEGMENT_RECORD)?)?;
    let frames_at = gates_at.checked_add(table)?;
    let ids_at = frames_at.checked_add(frames)?;
    if ids_at > cold.len() {
        return None;
    }
    let ids = &cold[ids_at..];
    if ids.len() % ID_BYTES != 0 {
        return None;
    }
    Some(ids.chunks_exact(ID_BYTES).any(|slot| slot == target))
}

fn inflate(bytes: &[u8], dictionary: &'static [u8], expected: usize) -> Option<Vec<u8>> {
    let options = nanocode_zstd::DecoderOptions {
        max_output_size: Some(expected),
        single_frame: true,
        ..nanocode_zstd::DecoderOptions::default()
    };
    let mut decoder = if dictionary.is_empty() {
        nanocode_zstd::StreamingDecoder::new(options)
    } else {
        nanocode_zstd::StreamingDecoder::with_dictionary(
            options,
            std::borrow::Cow::Borrowed(dictionary),
        )
    };
    decoder.push(bytes).ok()?;
    decoder.finish().ok()?;
    let plain = decoder.take_output();
    (plain.len() == expected).then_some(plain)
}

fn check_wire_message_role(bytes: &[u8], prev_system: &mut bool, has_system: &mut bool) -> bool {
    if bytes.starts_with(br#"{"role":"system""#) {
        *has_system = true;
        *prev_system = true;
        true
    } else if bytes.starts_with(br#"{"role":"user""#) {
        if *prev_system {
            return false;
        }
        *prev_system = false;
        true
    } else if bytes.starts_with(br#"{"role":"assistant""#) {
        *prev_system = false;
        true
    } else {
        false
    }
}

fn check_wire_chunk_roles(
    plain: &[u8],
    lengths: &[u8],
    first: usize,
    messages: usize,
    prev_system: &mut bool,
    has_system: &mut bool,
) -> bool {
    let mut start = 0usize;
    for msg in first..first + messages {
        let at = msg * 4;
        let Some(&[b0, b1, b2, b3]) = lengths.get(at..at + 4) else {
            return false;
        };
        let len = u32::from_le_bytes([b0, b1, b2, b3]) as usize;
        let Some(end) = start.checked_add(len) else {
            return false;
        };
        let Some(entry) = plain.get(start..end) else {
            return false;
        };
        if !check_wire_message_role(entry, prev_system, has_system) {
            return false;
        }
        start = end.saturating_add(1);
    }
    start == plain.len().saturating_add(1)
}

fn wire_body_prefix_len(lengths: &[u8], first: usize, count: usize) -> Option<usize> {
    let mut total = 0usize;
    for i in 0..count {
        let at = (first + i) * 4;
        let &[b0, b1, b2, b3] = lengths.get(at..at + 4)? else {
            return None;
        };
        let len = u32::from_le_bytes([b0, b1, b2, b3]) as usize;
        if i > 0 {
            total = total.checked_add(1)?;
        }
        total = total.checked_add(len)?;
    }
    Some(total)
}

fn append_wire_body_range(
    wb: &[u8],
    range_start: usize,
    range_end: usize,
    thinking_kept: bool,
    prev_system: &mut bool,
    has_system: &mut bool,
    out: &mut Vec<u8>,
) -> Option<()> {
    if range_start >= range_end || wb.len() < 32 || wb[0] != 1 {
        return None;
    }
    let chunk_count = u32::from_le_bytes(word(wb, 4)) as usize;
    let message_count = u32::from_le_bytes(word(wb, 8)) as usize;
    let ends_len = u32::from_le_bytes(word(wb, 12)) as usize;
    let seed_len = u32::from_le_bytes(word(wb, 16)) as usize;
    let frames_len = usize::try_from(u64::from_le_bytes(word(wb, 20))).ok()?;
    if chunk_count == 0 || range_end > message_count {
        return None;
    }
    let ends_at = 32usize.checked_add(chunk_count.checked_mul(24)?)?;
    let seed_at = ends_at.checked_add(ends_len)?;
    let frames_at = seed_at.checked_add(seed_len)?;
    if frames_at.checked_add(frames_len) != Some(wb.len()) {
        return None;
    }
    let mut total_plain = 0usize;
    for chunk_idx in 0..chunk_count {
        let base = 32 + chunk_idx * 24;
        let first = u32::from_le_bytes(word(wb, base + 16)) as usize;
        let messages = u32::from_le_bytes(word(wb, base + 20)) as usize;
        if first >= range_end {
            break;
        }
        if first + messages <= range_start {
            continue;
        }
        let plain_len = u32::from_le_bytes(word(wb, base + 12)) as usize;
        total_plain = total_plain.saturating_add(plain_len + 1);
    }
    out.reserve(total_plain);
    let mut decoder = nanocode_zstd::StreamingDecoder::default();
    let mut plain = Vec::new();
    let mut lengths: Option<Vec<u8>> = None;
    let mut placed = range_start;
    for chunk_idx in 0..chunk_count {
        let base = 32 + chunk_idx * 24;
        let first = u32::from_le_bytes(word(wb, base + 16)) as usize;
        let messages = u32::from_le_bytes(word(wb, base + 20)) as usize;
        if first >= range_end {
            break;
        }
        let chunk_end = first.checked_add(messages)?;
        if chunk_end <= range_start {
            continue;
        }
        let slice_start = placed.max(first);
        let slice_end = range_end.min(chunk_end);
        if slice_start != placed || slice_start >= slice_end {
            return None;
        }
        let skip_in_chunk = slice_start - first;
        let take_in_chunk = slice_end - slice_start;
        let frame_at = usize::try_from(u64::from_le_bytes(word(wb, base))).ok()?;
        let frame_len = u32::from_le_bytes(word(wb, base + 8)) as usize;
        let plain_len = u32::from_le_bytes(word(wb, base + 12)) as usize;
        let frame = wb.get(frames_at + frame_at..frames_at + frame_at.checked_add(frame_len)?)?;
        let options = nanocode_zstd::DecoderOptions {
            max_output_size: Some(plain_len),
            single_frame: true,
            ..nanocode_zstd::DecoderOptions::default()
        };
        decoder
            .decompress_into(frame, options, None, &mut plain)
            .ok()?;
        if plain.len() != plain_len {
            return None;
        }
        let partial = skip_in_chunk > 0 || take_in_chunk < messages;
        let need_lengths = partial
            || *prev_system
            || memchr::memmem::find(&plain, br#""role":"system""#).is_some();
        let table = if need_lengths {
            match &lengths {
                Some(table) => Some(table.as_slice()),
                None => {
                    let expected_len = message_count.checked_mul(4)?;
                    let mut buf = Vec::new();
                    let opts = nanocode_zstd::DecoderOptions {
                        max_output_size: Some(expected_len),
                        single_frame: true,
                        ..nanocode_zstd::DecoderOptions::default()
                    };
                    decoder
                        .decompress_into(&wb[ends_at..seed_at], opts, None, &mut buf)
                        .ok()?;
                    if buf.len() != expected_len {
                        return None;
                    }
                    Some(lengths.insert(buf).as_slice())
                }
            }
        } else {
            None
        };
        let slice = if partial {
            let tbl = table?;
            let byte_start = if skip_in_chunk == 0 {
                0
            } else {
                wire_body_prefix_len(tbl, first, skip_in_chunk)?.checked_add(1)?
            };
            let byte_len = wire_body_prefix_len(tbl, slice_start, take_in_chunk)?;
            plain.get(byte_start..byte_start.checked_add(byte_len)?)?
        } else {
            plain.as_slice()
        };
        if !thinking_kept
            && (memchr::memmem::find(slice, br#""type":"thinking""#).is_some()
                || memchr::memmem::find(slice, br#""type":"redacted_thinking""#).is_some())
        {
            return None;
        }
        if *prev_system || memchr::memmem::find(slice, br#""role":"system""#).is_some() {
            if !check_wire_chunk_roles(
                slice,
                table?,
                slice_start,
                take_in_chunk,
                prev_system,
                has_system,
            ) {
                return None;
            }
        } else {
            *prev_system = false;
        }
        if !out.is_empty() {
            out.push(b',');
        }
        out.extend_from_slice(slice);
        placed += take_in_chunk;
    }
    (placed == range_end).then_some(())
}

struct FoldEntry {
    frame_at: usize,
    frame_len: usize,
    plain_len: u32,
    slots: u16,
    wire: bool,
}

fn render_spliced_direct(
    section: &[u8],
    count: usize,
    wire: Option<&[u8]>,
    thinking_kept: bool,
    out: &mut Vec<u8>,
) -> Option<bool> {
    if count == 0 || section.len() < FOLD_HEAD {
        return None;
    }
    let [version, flags] = word::<2>(section, 0);
    let reserved = u16::from_le_bytes(word(section, 2));
    if version == 0 || version > FOLD_VERSION || flags != 0 || reserved != 0 {
        return None;
    }
    let block_count = u32::from_le_bytes(word(section, 4)) as usize;
    let message_count = u32::from_le_bytes(word(section, 8)) as usize;
    let records_len = u32::from_le_bytes(word(section, 12)) as usize;
    let index_len = u32::from_le_bytes(word(section, 16)) as usize;
    let frames_len = usize::try_from(u64::from_le_bytes(word(section, 20))).ok()?;
    if message_count != count || records_len == 0 {
        return None;
    }
    let dictionary: &'static [u8] = match u32::from_le_bytes(word(section, FOLD_DICTIONARY_AT)) {
        0 => &[],
        id => shipped(u64::from(id))?.bytes(),
    };
    let records_at = block_count
        .checked_mul(FOLD_BLOCK)?
        .checked_add(FOLD_HEAD)?;
    let index_at = records_at.checked_add(records_len)?;
    let frames_at = index_at.checked_add(index_len)?;
    if frames_at.checked_add(frames_len) != Some(section.len()) {
        return None;
    }
    let known = if version >= FOLD_WIRED {
        FOLD_BASH | FOLD_WIRE
    } else {
        FOLD_BASH
    };
    let mut table = Vec::with_capacity(block_count);
    let mut next = 0_usize;
    for block in 0..block_count {
        let base = FOLD_HEAD + block * FOLD_BLOCK;
        let frame_at = usize::try_from(u64::from_le_bytes(word(section, base))).ok()?;
        let frame_len = u32::from_le_bytes(word(section, base + 8)) as usize;
        let plain_len = u32::from_le_bytes(word(section, base + 12));
        let slots = u16::from_le_bytes(word(section, base + 16));
        let block_flags = u16::from_le_bytes(word(section, base + 18));
        let block_reserved = u32::from_le_bytes(word(section, base + 20));
        if block_flags & !known != 0
            || block_reserved != 0
            || slots == 0
            || frame_at != next
            || frame_at
                .checked_add(frame_len)
                .is_none_or(|end| end > frames_len)
        {
            return None;
        }
        next = frame_at + frame_len;
        table.push(FoldEntry {
            frame_at,
            frame_len,
            plain_len,
            slots,
            wire: block_flags & FOLD_WIRE != 0,
        });
    }
    if next != frames_len {
        return None;
    }
    let records = inflate(
        &section[records_at..records_at + records_len],
        dictionary,
        count.checked_mul(FOLD_RECORD)?,
    )?;
    let n = count;
    let column = |at: usize, width: usize, record: usize| -> &[u8] {
        let start = at * n + record * width;
        &records[start..start + width]
    };
    let wire_limit = match wire {
        Some(wb) if wb.len() >= 32 && wb[0] == 1 => {
            (u32::from_le_bytes(word(wb, 8)) as usize).min(count)
        }
        _ => 0,
    };
    for record in 0..n {
        let kind = column(0, 1, record)[0];
        let rec_flags = column(1, 1, record)[0];
        let slot = u16::from_le_bytes(word(column(2, 2, record), 0));
        let block = u32::from_le_bytes(word(column(4, 4, record), 0)) as usize;
        let len = u32::from_le_bytes(word(column(8, 4, record), 0));
        if kind != FOLD_COLD_SLOT
            || rec_flags & !(FOLD_KNOWN | FOLD_CLEARABLE) != 0
            || (rec_flags & FOLD_KNOWN == 0 && len != 0)
        {
            return None;
        }
        let entry = table.get(block)?;
        if slot >= entry.slots || (entry.wire && record >= wire_limit) {
            return None;
        }
    }
    let mut prev_system = false;
    let mut has_system = false;
    let mut cached_block: Option<(usize, Vec<u8>, Vec<u32>)> = None;
    let mut record = 0usize;
    while record < n {
        let block = u32::from_le_bytes(word(column(4, 4, record), 0)) as usize;
        if table[block].wire {
            let run_start = record;
            while record < n {
                let b = u32::from_le_bytes(word(column(4, 4, record), 0)) as usize;
                if !table[b].wire {
                    break;
                }
                record += 1;
            }
            let wb = wire?;
            append_wire_body_range(
                wb,
                run_start,
                record,
                thinking_kept,
                &mut prev_system,
                &mut has_system,
                out,
            )?;
            continue;
        }
        let slot = u16::from_le_bytes(word(column(2, 2, record), 0)) as usize;
        let needs_decode = cached_block.as_ref().is_none_or(|(b, _, _)| *b != block);
        if needs_decode {
            let entry = table.get(block)?;
            let start = frames_at + entry.frame_at;
            let raw = section.get(start..start + entry.frame_len)?;
            if raw.len() < 16 {
                return None;
            }
            let entries = u32::from_le_bytes(word(raw, 0)) as usize;
            let plain_len = u32::from_le_bytes(word(raw, 4));
            let comp_len = usize::try_from(u64::from_le_bytes(word(raw, 8))).ok()?;
            if entries != usize::from(entry.slots) || plain_len != entry.plain_len {
                return None;
            }
            let comp_end = 16usize.checked_add(comp_len)?;
            let ends_end = comp_end.checked_add(entries.checked_mul(4)?)?;
            if ends_end > raw.len() {
                return None;
            }
            let plain = inflate(&raw[16..comp_end], dictionary, plain_len as usize)?;
            let mut ends = Vec::with_capacity(entries);
            let mut last_end = 0u32;
            for i in 0..entries {
                let end = u32::from_le_bytes(word(raw, comp_end + i * 4));
                if end < last_end || end > plain_len {
                    return None;
                }
                ends.push(end);
                last_end = end;
            }
            if last_end != plain_len {
                return None;
            }
            cached_block = Some((block, plain, ends));
        }
        let (_, plain, ends) = cached_block.as_ref()?;
        let start = slot.checked_sub(1).map_or(0, |prev| ends[prev] as usize);
        let end = *ends.get(slot)? as usize;
        let msg = plain.get(start..end)?;
        if !thinking_kept
            && (memchr::memmem::find(msg, br#""type":"thinking""#).is_some()
                || memchr::memmem::find(msg, br#""type":"redacted_thinking""#).is_some())
        {
            return None;
        }
        if !check_wire_message_role(msg, &mut prev_system, &mut has_system) {
            return None;
        }
        if !out.is_empty() {
            out.push(b',');
        }
        out.extend_from_slice(msg);
        record += 1;
    }
    (!out.is_empty() && !prev_system).then_some(has_system)
}

type Fields<'a> = Vec<(&'a [u8], Range<usize>)>;

fn end(bytes: &[u8], at: usize) -> Option<usize> {
    match *bytes.get(at)? {
        b'"' => {
            let mut index = at + 1;
            loop {
                index += memchr::memchr2(b'"', b'\\', bytes.get(index..)?)?;
                if bytes[index] == b'"' {
                    return Some(index + 1);
                }
                index += 2;
            }
        }
        open @ (b'{' | b'[') => {
            let close = if open == b'{' { b'}' } else { b']' };
            let mut depth = 0_usize;
            let mut index = at;
            loop {
                index += memchr::memchr3(b'"', open, close, bytes.get(index..)?)?;
                match bytes[index] {
                    b'"' => {
                        index = end(bytes, index)?;
                        continue;
                    }
                    byte if byte == open => depth += 1,
                    _ => {
                        depth -= 1;
                        if depth == 0 {
                            return Some(index + 1);
                        }
                    }
                }
                index += 1;
            }
        }
        _ => {
            let mut index = at;
            while bytes
                .get(index)
                .is_some_and(|byte| byte.is_ascii_alphanumeric() || b"+-.".contains(byte))
            {
                index += 1;
            }
            (index > at).then_some(index)
        }
    }
}

fn fields(bytes: &[u8], range: Range<usize>) -> Option<Fields<'_>> {
    let mut out = Vec::new();
    if bytes.get(range.start) != Some(&b'{') {
        return None;
    }
    let mut at = range.start + 1;
    if bytes.get(at) == Some(&b'}') {
        return (at + 1 == range.end).then_some(out);
    }
    loop {
        if bytes.get(at) != Some(&b'"') {
            return None;
        }
        let key = end(bytes, at)?;
        let name = &bytes[at + 1..key - 1];
        if name.contains(&b'\\') || bytes.get(key) != Some(&b':') {
            return None;
        }
        let value = end(bytes, key + 1)?;
        out.push((name, key + 1..value));
        match bytes.get(value)? {
            b',' => at = value + 1,
            b'}' => return (value + 1 == range.end).then_some(out),
            _ => return None,
        }
    }
}

fn elements(bytes: &[u8], range: Range<usize>) -> Option<Vec<Range<usize>>> {
    let mut out = Vec::new();
    if bytes.get(range.start) != Some(&b'[') {
        return None;
    }
    let mut at = range.start + 1;
    if bytes.get(at) == Some(&b']') {
        return (at + 1 == range.end).then_some(out);
    }
    loop {
        let value = end(bytes, at)?;
        out.push(at..value);
        match bytes.get(value)? {
            b',' => at = value + 1,
            b']' => return (value + 1 == range.end).then_some(out),
            _ => return None,
        }
    }
}

fn field(fields: &Fields<'_>, name: &str) -> Option<Range<usize>> {
    fields
        .iter()
        .find(|(key, _)| *key == name.as_bytes())
        .map(|(_, value)| value.clone())
}

fn present(bytes: &[u8], fields: &Fields<'_>, name: &str) -> bool {
    field(fields, name).is_some_and(|value| &bytes[value] != b"null")
}

fn hex4(bytes: &[u8]) -> Option<u16> {
    if bytes.len() < 4 {
        return None;
    }
    let mut val = 0u16;
    for &b in &bytes[..4] {
        let d = match b {
            b'0'..=b'9' => b - b'0',
            b'a'..=b'f' => b - b'a' + 10,
            b'A'..=b'F' => b - b'A' + 10,
            _ => return None,
        };
        val = (val << 4) | u16::from(d);
    }
    Some(val)
}

fn text(bytes: &[u8], range: Range<usize>) -> Option<String> {
    let slice = bytes.get(range)?;
    if slice.len() < 2 || slice[0] != b'"' || slice[slice.len() - 1] != b'"' {
        return None;
    }
    let inner = &slice[1..slice.len() - 1];
    if memchr::memchr(b'\\', inner).is_none() {
        if inner.iter().any(|&b| b < 0x20) {
            return None;
        }
        return std::str::from_utf8(inner).ok().map(str::to_owned);
    }
    let mut out = String::with_capacity(inner.len());
    let mut i = 0;
    while i < inner.len() {
        match memchr::memchr(b'\\', &inner[i..]) {
            None => {
                let chunk = &inner[i..];
                if chunk.iter().any(|&b| b < 0x20) {
                    return None;
                }
                out.push_str(std::str::from_utf8(chunk).ok()?);
                break;
            }
            Some(off) => {
                let chunk = &inner[i..i + off];
                if chunk.iter().any(|&b| b < 0x20) {
                    return None;
                }
                out.push_str(std::str::from_utf8(chunk).ok()?);
                i += off + 1;
                let esc = *inner.get(i)?;
                i += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\x08'),
                    b'f' => out.push('\x0C'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let hi = hex4(inner.get(i..)?)?;
                        i += 4;
                        if (0xD800..=0xDBFF).contains(&hi) {
                            if inner.get(i..i + 2) != Some(b"\\u") {
                                return None;
                            }
                            i += 2;
                            let lo = hex4(inner.get(i..)?)?;
                            i += 4;
                            if !(0xDC00..=0xDFFF).contains(&lo) {
                                return None;
                            }
                            let cp =
                                0x10000 + ((u32::from(hi - 0xD800) << 10) | u32::from(lo - 0xDC00));
                            out.push(char::from_u32(cp)?);
                        } else if (0xDC00..=0xDFFF).contains(&hi) {
                            return None;
                        } else {
                            out.push(char::from_u32(u32::from(hi))?);
                        }
                    }
                    _ => return None,
                }
            }
        }
    }
    Some(out)
}

fn quoted(out: &mut Vec<u8>, s: &str) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let bytes = s.as_bytes();
    out.push(b'"');
    let mut start = 0;
    for (i, &b) in bytes.iter().enumerate() {
        let esc: &[u8] = match b {
            b'"' => b"\\\"",
            b'\\' => b"\\\\",
            0x08 => b"\\b",
            0x09 => b"\\t",
            0x0A => b"\\n",
            0x0C => b"\\f",
            0x0D => b"\\r",
            0x00..=0x1F => {
                out.extend_from_slice(&bytes[start..i]);
                out.extend_from_slice(&[
                    b'\\',
                    b'u',
                    b'0',
                    b'0',
                    HEX[(b >> 4) as usize],
                    HEX[(b & 0x0f) as usize],
                ]);
                start = i + 1;
                continue;
            }
            _ => continue,
        };
        out.extend_from_slice(&bytes[start..i]);
        out.extend_from_slice(esc);
        start = i + 1;
    }
    out.extend_from_slice(&bytes[start..]);
    out.push(b'"');
}

fn parse_u64(bytes: &[u8]) -> Option<u64> {
    parse_u64_ascii(bytes)
}

fn parse_byte_vec(bytes: &[u8], range: Range<usize>) -> Option<Vec<u8>> {
    let elems = elements(bytes, range)?;
    let mut out = Vec::with_capacity(elems.len());
    for elem in elems {
        out.push(u8::try_from(parse_u64(&bytes[elem])?).ok()?);
    }
    Some(out)
}

fn parse_request(bytes: &[u8]) -> Result<Request, &'static str> {
    let trimmed = bytes.trim_ascii();
    let fs = fields(trimmed, 0..trimmed.len()).ok_or("invalid resume request")?;
    let prompt = field(&fs, "prompt")
        .and_then(|r| text(trimmed, r))
        .ok_or("missing prompt")?;
    let request_id = field(&fs, "request_id")
        .and_then(|r| text(trimmed, r))
        .ok_or("missing request_id")?;
    let session_id = field(&fs, "session_id")
        .and_then(|r| text(trimmed, r))
        .ok_or("missing session_id")?;
    Ok(Request {
        prompt,
        request_id,
        session_id,
    })
}

fn parse_snap_head(bytes: &[u8]) -> Option<SnapHead> {
    let fs = fields(bytes, 0..bytes.len())?;
    let last = parse_u64(&bytes[field(&fs, "last")?])?;
    let root = parse_u64(&bytes[field(&fs, "root")?])?;
    let check = match field(&fs, "check") {
        None => None,
        Some(r) if &bytes[r.clone()] == b"null" => None,
        Some(r) => Some(parse_u64(&bytes[r])?),
    };
    let template = match field(&fs, "template") {
        None => None,
        Some(r) if &bytes[r.clone()] == b"null" => None,
        Some(r) => {
            let v = parse_byte_vec(bytes, r)?;
            if v.len() != HASH_BYTES {
                return None;
            }
            let mut h = [0u8; HASH_BYTES];
            h.copy_from_slice(&v);
            Some(h)
        }
    };
    let route = match field(&fs, "route") {
        None => None,
        Some(r) if &bytes[r.clone()] == b"null" => None,
        Some(r) => Some(parse_byte_vec(bytes, r)?),
    };
    let family = text(bytes, field(&fs, "family")?)?;
    let format = u32::try_from(parse_u64(&bytes[field(&fs, "format")?])?).ok()?;
    Some(SnapHead {
        last,
        root,
        check,
        template,
        route,
        family,
        format,
    })
}

fn check_spliced_skeleton(bytes: &[u8]) -> bool {
    let Some(fs) = fields(bytes, 0..bytes.len()) else {
        return false;
    };
    field(&fs, "indexed").is_none_or(|r| &bytes[r] == b"false")
        && field(&fs, "continuing").is_none_or(|r| &bytes[r] == b"false")
        && field(&fs, "open").is_none_or(|r| &bytes[r] == b"null")
        && field(&fs, "inputs").is_none_or(|r| &bytes[r] == b"[]")
        && field(&fs, "pending").is_none_or(|r| &bytes[r] == b"{}")
        && field(&fs, "settled").is_none_or(|r| &bytes[r] == b"[]")
        && field(&fs, "messages").is_some_and(|r| &bytes[r] == b"[]")
        && field(&fs, "phase").is_some_and(|r| &bytes[r] == br#""ready""#)
}

fn first_message_compacted(messages: &[u8]) -> bool {
    let Some(first_end) = end(messages, 0) else {
        return false;
    };
    memchr::memmem::find(&messages[..first_end], br#""type":"compaction""#).is_some()
}

fn total_tokens_reminder_model(model: &str) -> bool {
    TOTAL_TOKENS_REMINDER_MODELS.iter().copied().any(|id| {
        model.strip_prefix(id).is_some_and(|rest| {
            rest.is_empty()
                || rest.strip_prefix('-').is_some_and(|date| {
                    date.len() == 8 && date.bytes().all(|byte| byte.is_ascii_digit())
                })
        })
    })
}

struct Template<'a> {
    context_management: bool,
    effort_updates: bool,
    head: &'a [u8],
    model: Range<usize>,
    thinking_kept: bool,
    install: Option<String>,
    account: Option<String>,
    profile_session: String,
    structured_outputs: bool,
    system: Option<&'a [u8]>,
    thinking: bool,
    thinking_binding: bool,
    thinking_updates: bool,
    tools: Option<Vec<u8>>,
    total_tokens_reminder: bool,
}

fn parse_template(body: &[u8]) -> Option<Template<'_>> {
    let top = fields(body, 0..body.len())?;
    let [(b"rendering", rendering)] = top.as_slice() else {
        return None;
    };
    let rendering = fields(body, rendering.clone())?;
    let request_range = field(&rendering, "request")?;
    let request = fields(body, request_range.clone())?;
    if request
        .iter()
        .any(|(key, _)| !REQUEST_FIELDS.iter().any(|known| known.as_bytes() == *key))
    {
        return None;
    }
    if &body[field(&request, "messages")?] != b"[]" {
        return None;
    }
    let automatic = field(&request, "cache_control")
        .map(|control| &body[control])
        .filter(|control| *control != b"null");
    if automatic.is_some_and(|control| control != EPHEMERAL) {
        return None;
    }
    let after = if field(&request, "system").is_some() {
        "system"
    } else {
        "messages"
    };
    let at = request
        .iter()
        .find(|(key, _)| *key == after.as_bytes())
        .map(|(key, _)| key.as_ptr() as usize - body.as_ptr() as usize)?;
    let head = &body[request_range.start..at.checked_sub(2)?];
    let system = field(&request, "system").map(|system| &body[system]);
    let mut markers = 0;
    if let Some(system) = system {
        let blocks = elements(system, 0..system.len())?;
        for block in blocks {
            let block = fields(system, block)?;
            if let Some(control) = field(&block, "cache_control") {
                if &system[control] != EPHEMERAL {
                    return None;
                }
                markers += 1;
            }
        }
        if automatic.is_some() && markers == 0 {
            return None;
        }
    }
    let mut tool_names = Vec::new();
    let tools = match field(&request, "tools") {
        None => None,
        Some(range) => {
            let raw = &body[range.clone()];
            let tools = elements(body, range.clone())?;
            let mut last = None;
            for tool in &tools {
                let tool = fields(body, tool.clone())?;
                if tool
                    .iter()
                    .any(|(key, _)| !TOOL_FIELDS.iter().any(|known| known.as_bytes() == *key))
                {
                    return None;
                }
                tool_names.push(text(body, field(&tool, "name")?)?);
                last = Some(tool);
            }
            match (automatic, last) {
                (Some(control), Some(_)) => {
                    if markers + 2 > CACHE_BREAKPOINTS {
                        return None;
                    }
                    let close = tools.last()?.end - range.start - 1;
                    let mut out = Vec::with_capacity(raw.len() + control.len() + 17);
                    out.extend_from_slice(&raw[..close]);
                    out.extend_from_slice(b",\"cache_control\":");
                    out.extend_from_slice(control);
                    out.extend_from_slice(&raw[close..]);
                    Some(out)
                }
                _ => Some(raw.to_vec()),
            }
        }
    };
    let thinking = field(&request, "thinking")
        .filter(|thinking| &body[thinking.clone()] != b"null")
        .map(|thinking| fields(body, thinking))
        .map_or(Some(None), |thinking| thinking.map(Some))?;
    let output = field(&request, "output_config")
        .filter(|output| &body[output.clone()] != b"null")
        .map(|output| fields(body, output))
        .map_or(Some(None), |output| output.map(Some))?;
    let effort_updates = match field(&request, "effort_updates").map(|value| &body[value]) {
        None | Some(b"false") => false,
        Some(b"true") => true,
        Some(_) => return None,
    };
    let policy = fields(body, field(&rendering, "policy")?)?;
    let flag = |name: &str| -> Option<bool> {
        match &body[field(&policy, name)?] {
            b"true" => Some(true),
            b"false" => Some(false),
            _ => None,
        }
    };
    if field(&policy, "clears").is_some_and(|value| &body[value] != b"false") {
        return None;
    }
    let thinking_kept = &body[field(&policy, "thinking")?] == b"\"session\""
        && !flag("omit_custom_model_thinking")?;
    let total_tokens_reminder =
        field(&policy, "total_tokens_reminder").is_some_and(|value| &body[value] == b"true");
    let profile = fields(body, field(&rendering, "wire_profile")?)?;
    if &body[field(&profile, "enabled")?] != b"false" {
        return None;
    }
    let identity = fields(body, field(&profile, "identity")?)?;
    let optional = |name: &str| -> Option<Option<String>> {
        match field(&identity, name) {
            None => Some(None),
            Some(value) if &body[value.clone()] == b"null" => Some(None),
            Some(value) => text(body, value).map(Some),
        }
    };
    Some(Template {
        context_management: present(body, &request, "context_management"),
        effort_updates,
        head,
        model: {
            let model = field(&request, "model")?;
            model.start - request_range.start..model.end - request_range.start
        },
        thinking_kept,
        install: optional("installId")?,
        account: optional("accountUuid")?,
        profile_session: text(body, field(&profile, "session")?)?,
        structured_outputs: output
            .as_ref()
            .is_some_and(|output| present(body, output, "format")),
        system,
        thinking: thinking.is_some(),
        thinking_binding: thinking
            .as_ref()
            .is_some_and(|thinking| field(thinking, "block_binding").is_some()),
        thinking_updates: thinking.as_ref().is_some_and(|thinking| {
            field(thinking, "display").is_some_and(|display| &body[display] == b"\"updates\"")
        }),
        tools,
        total_tokens_reminder,
    })
}

fn sha256_hex(parts: &[&[u8]]) -> [u8; 64] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    const HEX: &[u8; 16] = b"0123456789abcdef";

    fn compress(state: &mut [u32; 8], block: &[u8; 64]) {
        let mut w = [0u32; 16];
        let mut i = 0;
        while i < 16 {
            let off = i * 4;
            w[i] = u32::from_be_bytes([block[off], block[off + 1], block[off + 2], block[off + 3]]);
            i += 1;
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
        for index in 0..64 {
            let word = if index < 16 {
                w[index]
            } else {
                let early = w[(index + 1) & 15];
                let late = w[(index + 14) & 15];
                let s0 = early.rotate_right(7) ^ early.rotate_right(18) ^ (early >> 3);
                let s1 = late.rotate_right(17) ^ late.rotate_right(19) ^ (late >> 10);
                let slot = index & 15;
                w[slot] = w[slot]
                    .wrapping_add(s0)
                    .wrapping_add(w[(index + 9) & 15])
                    .wrapping_add(s1);
                w[slot]
            };
            let t1 = h
                .wrapping_add(e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25))
                .wrapping_add((e & f) ^ (!e & g))
                .wrapping_add(K[index])
                .wrapping_add(word);
            let t2 = (a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22))
                .wrapping_add((a & b) ^ (a & c) ^ (b & c));
            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        let delta = [a, b, c, d, e, f, g, h];
        for i in 0..8 {
            state[i] = state[i].wrapping_add(delta[i]);
        }
    }

    let mut state: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let mut block = [0u8; 64];
    let mut filled = 0usize;
    let mut total_bytes = 0u64;
    for &part in parts {
        total_bytes += part.len() as u64;
        for &byte in part {
            block[filled] = byte;
            filled += 1;
            if filled == 64 {
                compress(&mut state, &block);
                filled = 0;
            }
        }
    }
    block[filled] = 0x80;
    filled += 1;
    if filled > 56 {
        for b in &mut block[filled..] {
            *b = 0;
        }
        compress(&mut state, &block);
        filled = 0;
    }
    for b in &mut block[filled..56] {
        *b = 0;
    }
    let bits = (total_bytes * 8).to_be_bytes();
    block[56..64].copy_from_slice(&bits);
    compress(&mut state, &block);

    let mut out = [0u8; 64];
    for (i, word) in state.iter().enumerate() {
        for (j, byte) in word.to_be_bytes().iter().enumerate() {
            let at = (i * 4 + j) * 2;
            out[at] = HEX[usize::from(byte >> 4)];
            out[at + 1] = HEX[usize::from(byte & 0xf)];
        }
    }
    out
}

fn format_api_user_id(install_id: Option<&str>, account_uuid: Option<&str>, session: &str) -> Vec<u8> {
    let install = install_id.unwrap_or(session);
    let device_hex = match account_uuid {
        Some(account) => sha256_hex(&[
            b"omp-claude-device-id-v2\0",
            install.as_bytes(),
            b"\0",
            account.as_bytes(),
        ]),
        None => sha256_hex(&[b"omp-claude-device-id-v1:", install.as_bytes()]),
    };
    let account = account_uuid.unwrap_or("");
    let mut out = Vec::with_capacity(128 + account.len() + session.len());
    out.extend_from_slice(br#"{"device_id":""#);
    out.extend_from_slice(&device_hex);
    out.extend_from_slice(br#"","account_uuid":"#);
    quoted(&mut out, account);
    out.extend_from_slice(br#","session_id":"#);
    quoted(&mut out, session);
    out.push(b'}');
    out
}

struct HeaderFlags {
    compaction: bool,
    context_management: bool,
    effort_updates: bool,
    mid_conversation_system: bool,
    structured_outputs: bool,
    thinking: bool,
    thinking_binding: bool,
    thinking_updates: bool,
}

fn render_headers(flags: HeaderFlags, session_id: &str) -> Result<Vec<u8>, &'static str> {
    if session_id
        .bytes()
        .any(|b| b != b'\t' && !(0x20..=0x7e).contains(&b))
    {
        return Err("invalid Claude Code session header");
    }
    let mut betas = [""; 10];
    let mut count = 0usize;
    if flags.thinking {
        betas[count] = "interleaved-thinking-2025-05-14";
        count += 1;
        betas[count] = "thinking-token-count-2026-05-13";
        count += 1;
        betas[count] = "effort-2025-11-24";
        count += 1;
    }
    if flags.context_management {
        betas[count] = "context-management-2025-06-27";
        count += 1;
    }
    if flags.thinking_updates {
        betas[count] = "thinking-display-updates-2026-08-18";
        count += 1;
    }
    if flags.thinking_binding {
        betas[count] = "thinking-binding-controls-2026-08-01";
        count += 1;
    }
    if flags.effort_updates {
        betas[count] = "per-turn-control-2026-07-01";
        count += 1;
    }
    if flags.compaction {
        betas[count] = "compact-2026-09-04";
        count += 1;
    }
    if flags.mid_conversation_system {
        betas[count] = "mid-conversation-system-2026-04-07";
        count += 1;
    }
    if flags.structured_outputs {
        betas[count] = "structured-outputs-2025-12-15";
        count += 1;
    }
    let mut hdr = Vec::with_capacity(256 + session_id.len());
    hdr.push(b'[');
    if count > 0 {
        hdr.extend_from_slice(br#"["anthropic-beta",""#);
        for (i, beta) in betas[..count].iter().enumerate() {
            if i > 0 {
                hdr.push(b',');
            }
            hdr.extend_from_slice(beta.as_bytes());
        }
        hdr.extend_from_slice(br#""],"#);
    }
    hdr.extend_from_slice(br#"["x-claude-code-session-id","#);
    quoted(&mut hdr, session_id);
    hdr.extend_from_slice(
        br#"],["anthropic-version","2023-06-01"],["content-type","application/json"]]"#,
    );
    Ok(hdr)
}

enum Outcome {
    Declined(&'static str),
    Rendered { body: Vec<u8>, headers: Vec<u8> },
}

fn render(request: Request) -> Result<Outcome, &'static str> {
    let session = Session::new(request.session_id.clone());
    let mut assembler = WholeAssembler::new(session.key());
    let Some((tip_root, tip_last, tip_check)) = snapshot_rows_and_tip(&session, &mut assembler)?
    else {
        return Ok(Outcome::Declined(SHAPE));
    };
    let Some(assembled) = assembler.finish() else {
        return Ok(Outcome::Declined(SHAPE));
    };
    if !sections::sectioned(&assembled.body) {
        return Ok(Outcome::Declined(SHAPE));
    }
    let Ok(opened) = Sections::open(session.key(), &assembled.body, false) else {
        return Ok(Outcome::Declined(SHAPE));
    };
    let Ok(Some(mut reader)) = opened.reader(sections::HEAD) else {
        return Ok(Outcome::Declined(SHAPE));
    };
    let Ok(head_len) = reader.read_u64() else {
        return Ok(Outcome::Declined(SHAPE));
    };
    let Ok(head_bytes) = reader.read_vec(head_len) else {
        return Ok(Outcome::Declined(SHAPE));
    };
    let Some(head) = parse_snap_head(&head_bytes) else {
        return Ok(Outcome::Declined(SHAPE));
    };
    if tip_last != head.last
        || tip_root != head.root
        || tip_check != head.check
        || head.family != "claude"
        || head.format != 3
    {
        return Ok(Outcome::Declined(SHAPE));
    }
    let Some(template_hash) = head.template else {
        return Ok(Outcome::Declined(SHAPE));
    };
    let Ok(kind) = reader.read_u8() else {
        return Ok(Outcome::Declined(SHAPE));
    };
    if kind != PACKED_STATE {
        return Ok(Outcome::Declined(SHAPE));
    }
    let Ok(state_len) = reader.read_u64() else {
        return Ok(Outcome::Declined(SHAPE));
    };
    if state_len > reader.remaining() {
        return Ok(Outcome::Declined(SHAPE));
    }
    let Ok(state_bytes) = reader.read_vec(state_len) else {
        return Ok(Outcome::Declined(SHAPE));
    };
    let Ok(Some(gatelog_cold)) = opened.unpacked(sections::GATELOG_COLD, session.key()) else {
        return Ok(Outcome::Declined(SHAPE));
    };
    let pid = prompt_id(&request.request_id);
    if cold_contains_id(&gatelog_cold, &pid) != Some(false) {
        return Ok(Outcome::Declined(SHAPE));
    }
    if state_bytes.len() < 8 {
        return Ok(Outcome::Declined(SHAPE));
    }
    let Ok(skel_len) = usize::try_from(u64::from_le_bytes(word(&state_bytes, 0))) else {
        return Err(SHAPE);
    };
    let Some(skel_end) = 8usize.checked_add(skel_len) else {
        return Ok(Outcome::Declined(SHAPE));
    };
    let Some(skel_bytes) = state_bytes.get(8..skel_end) else {
        return Ok(Outcome::Declined(SHAPE));
    };
    if !check_spliced_skeleton(skel_bytes) {
        return Ok(Outcome::Declined(SHAPE));
    }
    let Some(rest) = state_bytes.get(skel_end..) else {
        return Ok(Outcome::Declined(SHAPE));
    };
    if rest.len() < 9 {
        return Ok(Outcome::Declined(SHAPE));
    }
    let count = usize::try_from(u64::from_le_bytes(word(rest, 0))).unwrap_or(0);
    if count == 0 || rest[8] != PACKED_SECTIONED {
        return Ok(Outcome::Declined(SHAPE));
    }
    let Some(template_bytes) = read_template(&template_hash)? else {
        return Ok(Outcome::Declined(SHAPE));
    };
    let Some(template) = parse_template(&template_bytes) else {
        return Ok(Outcome::Declined(SHAPE));
    };
    let Ok(Some(fold_cold)) = opened.unpacked(sections::FOLD_COLD, session.key()) else {
        return Ok(Outcome::Declined(SHAPE));
    };
    let wire_body = opened
        .unpacked(WIRE_BODY_KIND, session.key())
        .ok()
        .flatten();
    let mut rendered = Vec::new();
    let Some(has_system) = render_spliced_direct(
        &fold_cold,
        count,
        wire_body.as_deref(),
        template.thinking_kept,
        &mut rendered,
    ) else {
        return Ok(Outcome::Declined(SHAPE));
    };
    let route = head
        .route
        .as_deref()
        .and_then(|bytes| std::str::from_utf8(bytes).ok());
    let total_tokens =
        template.total_tokens_reminder && route.is_none_or(total_tokens_reminder_model);
    let user_id_bytes = format_api_user_id(
        template.install.as_deref(),
        template.account.as_deref(),
        &template.profile_session,
    );
    let user_id = std::str::from_utf8(&user_id_bytes).map_err(|_| "invalid utf-8")?;
    let size = template.head.len()
        + template.system.map_or(0, <[u8]>::len)
        + template.tools.as_ref().map_or(0, Vec::len)
        + rendered.len()
        + request.prompt.len()
        + user_id.len()
        + 384;
    let mut out = Vec::with_capacity(size);
    match route {
        None => out.extend_from_slice(template.head),
        Some(model) => {
            out.extend_from_slice(&template.head[..template.model.start]);
            quoted(&mut out, model);
            out.extend_from_slice(&template.head[template.model.end..]);
        }
    }
    if let Some(system) = template.system {
        out.extend_from_slice(b",\"system\":");
        out.extend_from_slice(system);
    }
    out.extend_from_slice(b",\"messages\":[");
    out.extend_from_slice(&rendered);
    out.extend_from_slice(br#",{"role":"user","content":[{"type":"text","text":"#);
    quoted(&mut out, &request.prompt);
    out.extend_from_slice(b"}]}");
    if total_tokens {
        out.extend_from_slice(TOTAL_TOKENS_REMINDER);
    }
    out.extend_from_slice(b"],");
    if let Some(tools) = &template.tools {
        out.extend_from_slice(b"\"tools\":");
        out.extend_from_slice(tools);
        out.push(b',');
    }
    out.extend_from_slice(b"\"metadata\":{\"user_id\":");
    quoted(&mut out, user_id);
    out.extend_from_slice(b"},\"stream\":true}");
    if std::str::from_utf8(&out).is_err() {
        return Err("invalid utf-8");
    }
    let headers = render_headers(
        HeaderFlags {
            compaction: first_message_compacted(&rendered),
            context_management: template.context_management,
            effort_updates: template.effort_updates,
            mid_conversation_system: has_system || total_tokens,
            structured_outputs: template.structured_outputs,
            thinking: template.thinking,
            thinking_binding: template.thinking_binding,
            thinking_updates: template.thinking_updates,
        },
        &request.session_id,
    )?;
    Ok(Outcome::Rendered { body: out, headers })
}

thread_local! {
    static OUTPUT_LEN: Cell<usize> = const { Cell::new(0) };
}

#[unsafe(no_mangle)]
pub extern "C" fn allocate(length: usize) -> *mut u8 {
    #[cfg(all(target_family = "wasm", feature = "resume-only", not(feature = "agents")))]
    bump::reset_if_needed();
    Box::into_raw(vec![0u8; length].into_boxed_slice()) as *mut u8
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn resume(pointer: *mut u8, length: usize) -> usize {
    #[cfg(all(target_family = "wasm", feature = "resume-only", not(feature = "agents")))]
    if length == 0 {
        bump::reset_if_needed();
    }
    let bytes = if length == 0 {
        &[][..]
    } else {
        unsafe { std::slice::from_raw_parts(pointer, length) }
    };
    let outcome = parse_request(bytes).and_then(render);
    let mut out = Vec::new();
    match outcome {
        Ok(Outcome::Rendered { body, headers }) => {
            out.reserve(1 + 4 + headers.len() + body.len());
            out.push(RENDERED);
            put(&mut out, &headers);
            out.extend_from_slice(&body);
            drop(body);
        }
        Ok(Outcome::Declined(reason)) => {
            out.push(DECLINED);
            out.extend_from_slice(reason.as_bytes());
        }
        Err(error) => {
            out.push(FAILED);
            out.extend_from_slice(error.as_bytes());
        }
    }
    let ptr = out.as_ptr() as usize;
    let len = out.len();
    std::mem::forget(out);
    OUTPUT_LEN.set(len);
    #[cfg(all(target_family = "wasm", feature = "resume-only", not(feature = "agents")))]
    bump::mark_reset();
    ptr
}

#[unsafe(no_mangle)]
pub extern "C" fn output_length() -> usize {
    OUTPUT_LEN.get()
}
