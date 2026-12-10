use std::{
    cell::{Cell, RefCell},
    time::Duration,
};

use nanocode_durability_core::{
    BlobKey, BlobStore, Migrated, Settle, Sql, SqlAccess, SqlDialect, SqlParam, SqlQuery, SqlRow,
    SqlSink, SqlStatement, StoreError, StoreFuture,
};
#[cfg(any(feature = "board", feature = "full"))]
use nanocode_turnlog::SqlLog;
use serde::Serialize;
use serde_json::Value;

use super::bridge::{
    call_bytes_with, call_optional_bytes_with, call_with_body_ref, sql_sync_call,
};

const NULL_CELL: u32 = u32::MAX;

pub struct WorkerStore(&'static str);

impl WorkerStore {
    pub const fn log() -> Self {
        Self("log")
    }
}

thread_local! {
    static MIGRATED: RefCell<Option<Migrated>> = const { RefCell::new(None) };
    static PG: Cell<bool> = const { Cell::new(false) };
    static VALUE_LIMIT: Cell<Option<usize>> = const { Cell::new(None) };
}

pub(crate) type Saved = (
    Option<Migrated>,
    bool,
    Option<usize>,
    std::collections::BTreeMap<usize, u32>,
);

pub(crate) fn save() -> Saved {
    let saved = (
        MIGRATED.with(|v| v.borrow_mut().take()),
        PG.get(),
        VALUE_LIMIT.get(),
        SENT.with(|v| std::mem::take(&mut *v.borrow_mut())),
    );
    PG.set(false);
    VALUE_LIMIT.set(None);
    saved
}

pub(crate) fn restore(saved: Saved) {
    MIGRATED.with(|v| *v.borrow_mut() = saved.0);
    PG.set(saved.1);
    VALUE_LIMIT.set(saved.2);
    SENT.with(|v| *v.borrow_mut() = saved.3);
}

pub fn configure_pg(pg: bool) {
    PG.set(pg);
}

pub fn configure_value_limit(limit: Option<usize>) {
    VALUE_LIMIT.set(limit);
}

pub fn value_limit() -> Option<usize> {
    VALUE_LIMIT.get()
}

#[cfg(any(feature = "board", feature = "full"))]
pub async fn log_migrated() -> Result<Migrated, StoreError> {
    if let Some(migrated) = MIGRATED.with_borrow(Clone::clone) {
        return Ok(migrated);
    }
    let migrated = SqlLog::migrate(&WorkerStore::log()).await?;
    MIGRATED.with_borrow_mut(|cached| *cached = Some(migrated.clone()));
    Ok(migrated)
}

#[derive(Serialize)]
struct Transaction<'a> {
    op: &'static str,
    access: &'static str,
    operation: &'static str,
    statements: Interned<'a>,
}

thread_local! {
    static SENT: std::cell::RefCell<std::collections::BTreeMap<usize, u32>> = std::cell::RefCell::default();
    static SQL_REQ: RefCell<Vec<u8>> = RefCell::new(Vec::with_capacity(512));
    static SQL_BODY: RefCell<Vec<u8>> = RefCell::new(Vec::with_capacity(4096));
    static SQL_REPLY: RefCell<Vec<u8>> = RefCell::new(Vec::with_capacity(4096));
}

fn domain_byte(op: &'static str) -> u8 {
    if op == "log" { 0 } else { 1 }
}

fn access_byte(access: SqlAccess) -> u8 {
    match access {
        SqlAccess::Read => 0,
        SqlAccess::Write => 1,
        SqlAccess::Schema | SqlAccess::Autocommit => 2,
    }
}

fn encode_sql_header(req: &mut Vec<u8>, op: &'static str, access: SqlAccess, operation: &'static str, count: usize) {
    req.clear();
    req.push(domain_byte(op));
    req.push(access_byte(access));
    let op_bytes = operation.as_bytes();
    req.extend_from_slice(&(op_bytes.len() as u16).to_le_bytes());
    req.extend_from_slice(op_bytes);
    req.extend_from_slice(&(count as u16).to_le_bytes());
}

fn encode_interned(
    req: &mut Vec<u8>,
    sql: &'static str,
    sent: &std::collections::BTreeMap<usize, u32>,
    pending: &mut Vec<(usize, u32)>,
) {
    let key = sql.as_ptr() as usize;
    if let Some(&id) = sent.get(&key) {
        req.push(0);
        req.extend_from_slice(&id.to_le_bytes());
    } else if let Some(&(_, id)) = pending.iter().find(|(k, _)| *k == key) {
        req.push(0);
        req.extend_from_slice(&id.to_le_bytes());
    } else {
        let id = u32::try_from(sent.len() + pending.len()).unwrap_or(u32::MAX);
        pending.push((key, id));
        req.push(1);
        req.extend_from_slice(&id.to_le_bytes());
        let bytes = sql.as_bytes();
        req.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
        req.extend_from_slice(bytes);
    }
}

fn commit_pending(pending: &[(usize, u32)]) {
    if !pending.is_empty() {
        SENT.with_borrow_mut(|sent| {
            for &(k, id) in pending {
                sent.insert(k, id);
            }
        });
    }
}

struct Interned<'a> {
    known: Vec<Result<u32, u32>>,
    statements: &'a [SqlStatement<'a>],
}

impl<'a> Interned<'a> {
    fn new(statements: &'a [SqlStatement<'a>]) -> Self {
        let known = SENT.with_borrow_mut(|sent| {
            statements
                .iter()
                .map(|statement| {
                    let next = u32::try_from(sent.len()).unwrap_or(u32::MAX);
                    match sent.entry(statement.sql.as_ptr() as usize) {
                        std::collections::btree_map::Entry::Occupied(entry) => Ok(*entry.get()),
                        std::collections::btree_map::Entry::Vacant(entry) => {
                            Err(*entry.insert(next))
                        }
                    }
                })
                .collect()
        });
        Self { known, statements }
    }
}

impl Serialize for Interned<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeSeq;
        let mut statements = serializer.serialize_seq(Some(self.statements.len()))?;
        for (statement, known) in self.statements.iter().zip(&self.known) {
            statements.serialize_element(&Statement(statement, *known))?;
        }
        statements.end()
    }
}

struct Statement<'a>(&'a SqlStatement<'a>, Result<u32, u32>);

impl Serialize for Statement<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeSeq;
        let statement = self.0;
        let mut sequence = serializer.serialize_seq(Some(statement.params.len() + 1))?;
        match self.1 {
            Ok(id) => sequence.serialize_element(&id)?,
            Err(id) => sequence.serialize_element(&(id, statement.sql))?,
        }
        for param in &statement.params {
            sequence.serialize_element(param)?;
        }
        sequence.end()
    }
}

struct Rows<'a> {
    bytes: &'a [u8],
    offset: usize,
}

impl Rows<'_> {
    fn take(&mut self, length: usize) -> Result<&[u8], String> {
        let end = self
            .offset
            .checked_add(length)
            .filter(|end| *end <= self.bytes.len())
            .ok_or("SQL reply ended early")?;
        let taken = &self.bytes[self.offset..end];
        self.offset = end;
        Ok(taken)
    }

    fn word(&mut self) -> Result<u32, String> {
        let bytes = self.take(4)?;
        Ok(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
    }

    fn count(&mut self) -> Result<(usize, usize), String> {
        let count = self.word()? as usize;
        Ok((count, count.min((self.bytes.len() - self.offset) / 4)))
    }

    fn cell(&mut self) -> Result<Option<String>, String> {
        let length = self.word()?;
        if length == NULL_CELL {
            return Ok(None);
        }
        let text =
            std::str::from_utf8(self.take(length as usize)?).map_err(|error| error.to_string())?;
        Ok(Some(text.to_owned()))
    }

    fn decode(mut self) -> Result<Vec<Vec<SqlRow>>, String> {
        let (statements, capacity) = self.count()?;
        let mut decoded = Vec::with_capacity(capacity);
        for _ in 0..statements {
            let (rows, capacity) = self.count()?;
            let mut statement = Vec::with_capacity(capacity);
            for _ in 0..rows {
                let (cells, capacity) = self.count()?;
                let mut row = Vec::with_capacity(capacity);
                for _ in 0..cells {
                    row.push(self.cell()?);
                }
                statement.push(row);
            }
            decoded.push(statement);
        }
        if self.offset != self.bytes.len() {
            return Err("SQL reply has trailing bytes".into());
        }
        Ok(decoded)
    }
}

impl Sql for WorkerStore {
    fn transaction<'a>(
        &'a self,
        operation: &'static str,
        statements: &'a [SqlStatement<'a>],
    ) -> StoreFuture<'a, Result<Vec<Vec<SqlRow>>, StoreError>> {
        self.run(SqlAccess::Write, operation, statements)
    }

    fn call_bound(&self) -> Option<Duration> {
        None
    }

    fn row_bytes_max(&self) -> Option<u64> {
        value_limit().map(|limit| limit as u64)
    }

    fn run<'a>(
        &'a self,
        access: SqlAccess,
        operation: &'static str,
        statements: &'a [SqlStatement<'a>],
    ) -> StoreFuture<'a, Result<Vec<Vec<SqlRow>>, StoreError>> {
        let sync_result = SQL_REQ.with_borrow_mut(|req| {
            SQL_REPLY.with_borrow_mut(|reply| {
                let mut pending = Vec::new();
                encode_sql_header(req, self.0, access, operation, statements.len());
                SENT.with_borrow(|sent| {
                    for statement in statements {
                        encode_interned(req, statement.sql, sent, &mut pending);
                        req.extend_from_slice(&(statement.params.len() as u16).to_le_bytes());
                        for param in &statement.params {
                            req.push(0);
                            let bytes = param.as_bytes();
                            req.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
                            req.extend_from_slice(bytes);
                        }
                    }
                });
                let handled = sql_sync_call(req, &[], reply);
                if req.capacity() > 64 * 1024 {
                    *req = Vec::with_capacity(512);
                }
                match handled {
                    Ok(true) => {
                        commit_pending(&pending);
                        let res = Rows {
                            bytes: reply,
                            offset: 0,
                        }
                        .decode()
                        .map_err(StoreError::Backend);
                        if reply.capacity() > 256 * 1024 {
                            *reply = Vec::with_capacity(4096);
                        }
                        Some(res)
                    }
                    Err(msg) => {
                        commit_pending(&pending);
                        Some(Err(StoreError::Backend(msg)))
                    }
                    Ok(false) => None,
                }
            })
        });
        if let Some(res) = sync_result {
            return Box::pin(std::future::ready(res));
        }
        Box::pin(async move {
            let reply = call_bytes_with(
                &Transaction {
                    op: self.0,
                    access: match access {
                        SqlAccess::Read => "read",
                        SqlAccess::Write => "write",
                        SqlAccess::Schema | SqlAccess::Autocommit => "schema",
                    },
                    operation,
                    statements: Interned::new(statements),
                },
                None,
            )
            .await;
            let bytes = reply.map_err(|error| StoreError::Backend(error.to_string()))?;
            Rows {
                bytes: &bytes,
                offset: 0,
            }
            .decode()
            .map_err(StoreError::Backend)
        })
    }
}

pub struct GateWorker(WorkerStore);

impl GateWorker {
    pub const fn log() -> Self {
        Self(WorkerStore::log())
    }
}

enum Param<'a> {
    Blob([usize; 2]),
    Number(i64),
    Text(&'a str),
}

fn format_i64(value: i64, buf: &mut [u8; 20]) -> &str {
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
    // SAFETY: buf[pos..] contains only ASCII digits and optional leading '-'.
    unsafe { std::str::from_utf8_unchecked(&buf[pos..]) }
}

impl Serialize for Param<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Blob(range) => {
                use serde::ser::SerializeMap;
                let mut map = serializer.serialize_map(Some(1))?;
                map.serialize_entry("b", range)?;
                map.end()
            }
            Self::Number(value) => {
                let mut buf = [0u8; 20];
                serializer.serialize_str(format_i64(*value, &mut buf))
            }
            Self::Text(text) => serializer.serialize_str(text),
        }
    }
}

struct Bound<'a> {
    known: Result<u32, u32>,
    params: Vec<Param<'a>>,
    sql: &'static str,
}

impl Serialize for Bound<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeSeq;
        let mut sequence = serializer.serialize_seq(Some(self.params.len() + 1))?;
        match self.known {
            Ok(id) => sequence.serialize_element(&id)?,
            Err(id) => sequence.serialize_element(&(id, self.sql))?,
        }
        for param in &self.params {
            sequence.serialize_element(param)?;
        }
        sequence.end()
    }
}

#[derive(Serialize)]
struct BoundTransaction<'a> {
    op: &'static str,
    access: &'static str,
    operation: &'static str,
    statements: Vec<Bound<'a>>,
}

fn intern(sql: &'static str) -> Result<u32, u32> {
    SENT.with_borrow_mut(|sent| {
        let next = u32::try_from(sent.len()).unwrap_or(u32::MAX);
        match sent.entry(sql.as_ptr() as usize) {
            std::collections::btree_map::Entry::Occupied(entry) => Ok(*entry.get()),
            std::collections::btree_map::Entry::Vacant(entry) => Err(*entry.insert(next)),
        }
    })
}

fn bind<'a>(
    statements: &'a [SqlQuery<'a>],
    body: &mut Vec<u8>,
) -> Result<Vec<Bound<'a>>, StoreError> {
    let mut bound = Vec::with_capacity(statements.len());
    for statement in statements {
        let mut params = Vec::with_capacity(statement.params.len());
        for param in &statement.params {
            params.push(match param {
                SqlParam::Text(text) => Param::Text(text),
                SqlParam::Int(value) => Param::Number(*value),
                SqlParam::Bytes(bytes) => {
                    let at = body.len();
                    body.extend_from_slice(bytes);
                    Param::Blob([at, bytes.len()])
                }
                SqlParam::BytesArray(_) => {
                    return Err(StoreError::Backend(
                        "the worker SQL host binds no byte arrays".to_owned(),
                    ));
                }
            });
        }
        bound.push(Bound {
            known: intern(statement.sql),
            params,
            sql: statement.sql,
        });
    }
    Ok(bound)
}

fn streamed(bytes: &[u8], sink: &mut dyn SqlSink) -> Result<(), String> {
    let mut reader = Rows { bytes, offset: 0 };
    let (statements, _) = reader.count()?;
    let mut columns: Vec<Option<&[u8]>> = Vec::new();
    for statement in 0..statements {
        let (rows, _) = reader.count()?;
        for _ in 0..rows {
            let (cells, _) = reader.count()?;
            columns.clear();
            for _ in 0..cells {
                let length = reader.word()?;
                columns.push(if length == NULL_CELL {
                    None
                } else {
                    let at = reader.offset;
                    reader.take(length as usize)?;
                    bytes.get(at..reader.offset)
                });
            }
            sink.row(statement, &columns)
                .map_err(|error| error.to_string())?;
        }
    }
    if reader.offset != bytes.len() {
        return Err("SQL reply has trailing bytes".into());
    }
    Ok(())
}

impl Sql for GateWorker {
    fn transaction<'a>(
        &'a self,
        operation: &'static str,
        statements: &'a [SqlStatement<'a>],
    ) -> StoreFuture<'a, Result<Vec<Vec<SqlRow>>, StoreError>> {
        self.0.transaction(operation, statements)
    }

    fn call_bound(&self) -> Option<Duration> {
        self.0.call_bound()
    }

    fn dialect(&self) -> SqlDialect {
        if PG.get() {
            SqlDialect::Postgres
        } else {
            SqlDialect::Sqlite
        }
    }

    fn row_bytes_max(&self) -> Option<u64> {
        self.0.row_bytes_max()
    }

    fn run<'a>(
        &'a self,
        access: SqlAccess,
        operation: &'static str,
        statements: &'a [SqlStatement<'a>],
    ) -> StoreFuture<'a, Result<Vec<Vec<SqlRow>>, StoreError>> {
        self.0.run(access, operation, statements)
    }

    fn binary_rows(&self) -> bool {
        true
    }

    fn stream<'a>(
        &'a self,
        access: SqlAccess,
        _settle: Settle,
        operation: &'static str,
        statements: &'a [SqlQuery<'a>],
        sink: &'a mut dyn SqlSink,
    ) -> StoreFuture<'a, Result<(), StoreError>> {
        let mut single: Option<&'a [u8]> = None;
        let mut blob_count = 0usize;
        for statement in statements {
            for param in &statement.params {
                match param {
                    SqlParam::Bytes(bytes) => {
                        blob_count += 1;
                        single = Some(bytes);
                    }
                    SqlParam::BytesArray(_) => {
                        return Box::pin(std::future::ready(Err(StoreError::Backend(
                            "the worker SQL host binds no byte arrays".to_owned(),
                        ))));
                    }
                    _ => {}
                }
            }
        }
        let sync_result = SQL_REQ.with_borrow_mut(|req| {
            SQL_BODY.with_borrow_mut(|body| {
                SQL_REPLY.with_borrow_mut(|reply| {
                    let mut pending = Vec::new();
                    body.clear();
                    encode_sql_header(req, self.0.0, access, operation, statements.len());
                    SENT.with_borrow(|sent| {
                        for statement in statements {
                            encode_interned(req, statement.sql, sent, &mut pending);
                            req.extend_from_slice(&(statement.params.len() as u16).to_le_bytes());
                            for param in &statement.params {
                                match param {
                                    SqlParam::Text(text) => {
                                        req.push(0);
                                        let bytes = text.as_bytes();
                                        req.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
                                        req.extend_from_slice(bytes);
                                    }
                                    SqlParam::Int(value) => {
                                        req.push(1);
                                        req.extend_from_slice(&value.to_le_bytes());
                                    }
                                    SqlParam::Bytes(bytes) => {
                                        req.push(2);
                                        let at = if blob_count <= 1 {
                                            0u32
                                        } else {
                                            let pos = body.len() as u32;
                                            body.extend_from_slice(bytes);
                                            pos
                                        };
                                        req.extend_from_slice(&at.to_le_bytes());
                                        req.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
                                    }
                                    SqlParam::BytesArray(_) => unreachable!(),
                                }
                            }
                        }
                    });
                    let payload: &[u8] = if blob_count <= 1 {
                        single.unwrap_or(&[])
                    } else {
                        body.as_slice()
                    };
                    let handled = sql_sync_call(req, payload, reply);
                    if req.capacity() > 64 * 1024 {
                        *req = Vec::with_capacity(512);
                    }
                    if body.capacity() > 256 * 1024 {
                        *body = Vec::with_capacity(4096);
                    }
                    match handled {
                        Ok(true) => {
                            commit_pending(&pending);
                            let res = streamed(reply, sink).map_err(StoreError::Backend);
                            if reply.capacity() > 256 * 1024 {
                                *reply = Vec::with_capacity(4096);
                            }
                            Some(res)
                        }
                        Err(msg) => {
                            commit_pending(&pending);
                            Some(Err(StoreError::Backend(msg)))
                        }
                        Ok(false) => None,
                    }
                })
            })
        });
        if let Some(res) = sync_result {
            return Box::pin(std::future::ready(res));
        }
        Box::pin(async move {
            let mut single: Option<&'a [u8]> = None;
            let mut blob_count = 0usize;
            for statement in statements {
                for param in &statement.params {
                    if let SqlParam::Bytes(bytes) = param {
                        blob_count += 1;
                        single = Some(bytes);
                    }
                }
            }
            let mut body = Vec::new();
            let (bound, payload): (Vec<Bound<'a>>, Option<&[u8]>) = if blob_count <= 1 {
                let mut bound = Vec::with_capacity(statements.len());
                for statement in statements {
                    let mut params = Vec::with_capacity(statement.params.len());
                    for param in &statement.params {
                        params.push(match param {
                            SqlParam::Text(text) => Param::Text(text),
                            SqlParam::Int(value) => Param::Number(*value),
                            SqlParam::Bytes(bytes) => Param::Blob([0, bytes.len()]),
                            SqlParam::BytesArray(_) => {
                                return Err(StoreError::Backend(
                                    "the worker SQL host binds no byte arrays".to_owned(),
                                ));
                            }
                        });
                    }
                    bound.push(Bound {
                        known: intern(statement.sql),
                        params,
                        sql: statement.sql,
                    });
                }
                (bound, single)
            } else {
                let bound = bind(statements, &mut body)?;
                (bound, Some(body.as_slice()))
            };
            let reply = call_bytes_with(
                &BoundTransaction {
                    op: self.0.0,
                    access: match access {
                        SqlAccess::Read => "read",
                        SqlAccess::Write => "write",
                        SqlAccess::Schema | SqlAccess::Autocommit => "schema",
                    },
                    operation,
                    statements: bound,
                },
                payload,
            )
            .await
            .map_err(|error| StoreError::Backend(error.to_string()))?;
            streamed(&reply, sink).map_err(StoreError::Backend)
        })
    }
}

pub struct WorkerBlobs;

fn backend(error: Value) -> StoreError {
    StoreError::Backend(error.to_string())
}

#[derive(Serialize)]
struct BlobOp<'a> {
    op: &'static str,
    key: &'a str,
}

impl BlobStore for WorkerBlobs {
    fn put<'a>(
        &'a self,
        key: &'a BlobKey,
        bytes: &'a [u8],
    ) -> StoreFuture<'a, Result<(), StoreError>> {
        Box::pin(async move {
            call_with_body_ref(
                &BlobOp {
                    op: "blob_put",
                    key: key.as_str(),
                },
                bytes,
            )
            .await
            .map(drop)
            .map_err(backend)
        })
    }

    fn get<'a>(&'a self, key: &'a BlobKey) -> StoreFuture<'a, Result<Option<Vec<u8>>, StoreError>> {
        Box::pin(async move {
            call_optional_bytes_with(&BlobOp {
                op: "blob_get",
                key: key.as_str(),
            })
            .await
            .map_err(backend)
        })
    }
}
