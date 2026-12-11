use std::cell::Cell;
#[cfg(feature = "front")]
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

#[cfg(feature = "front")]
use nanocode::codex::transport::host::{
    ConnectedHost, HostConnectRequest, HostConnection, HostConnectionMetadata, HostError,
    HostFuture, HostHttpResponse, HostMessage, HostTransport, send_http, send_http_body,
};
use nanocode_http::layer::{BoxFuture, Error, Request, RequestBody, Response, Sender, origin};
use nanocode_http::{
    StatusCode,
    header::{HeaderMap, HeaderName, HeaderValue},
};
use nanocode_sync::StreamExt;
use serde::Serialize;
use serde_json::Value;

use super::bridge::{
    BinaryBody, OpTag, PushedBody, Reply, call_with, call_with_body_ref, settle, start_binary_body,
};

#[derive(Clone, Copy)]
pub struct WorkerTransport(Option<&'static str>);

impl WorkerTransport {
    pub const ANTIGRAVITY: Self = Self(Some("antigravity"));
    pub const CLAUDE: Self = Self(Some("claude"));
    pub const CODEX: Self = Self(Some("codex"));
    pub const MCP: Self = Self(None);
}

#[cfg(feature = "front")]
fn host_error(value: impl std::fmt::Display) -> HostError {
    HostError::new(value.to_string())
}

fn layer_error(value: impl std::fmt::Display) -> Error {
    Error::new(value.to_string())
}

fn is_transient_host_error(detail: &str) -> bool {
    let lower = detail.to_ascii_lowercase();
    lower.contains("network connection lost")
        || lower.contains("connection closed")
        || lower.contains("no longer active")
        || lower.contains("connection reset")
        || lower.contains("broken pipe")
        || lower.contains("unexpected eof")
        || lower.contains("timed out")
        || lower.contains("econnreset")
        || lower.contains("etimedout")
        || lower.contains("fetch failed")
}

fn transport_layer_error(value: impl std::fmt::Display) -> Error {
    let detail = value.to_string();
    let transient = is_transient_host_error(&detail);
    Error::new(detail).retryable(transient)
}

#[cfg(feature = "front")]
fn transport_host_error(value: impl std::fmt::Display) -> HostError {
    let detail = value.to_string();
    let transient = is_transient_host_error(&detail);
    HostError::new(detail).with_reconnectable(transient)
}

fn status(value: &Value) -> Result<StatusCode, String> {
    let code = value
        .get("status")
        .and_then(Value::as_u64)
        .and_then(|n| u16::try_from(n).ok())
        .ok_or_else(|| "invalid HTTP status".to_owned())?;
    StatusCode::from_u16(code).map_err(text)
}

fn response_id(value: &Value) -> Result<u32, String> {
    value
        .get("id")
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok())
        .ok_or_else(|| "missing response id".to_owned())
}

fn header_map(value: &Value) -> Result<HeaderMap, String> {
    let entries = value
        .get("headers")
        .and_then(Value::as_array)
        .ok_or_else(|| "invalid HTTP headers".to_owned())?;
    let mut headers = HeaderMap::with_capacity(entries.len());
    for entry in entries {
        let pair = entry
            .as_array()
            .filter(|pair| pair.len() == 2)
            .ok_or_else(|| "invalid HTTP header pair".to_owned())?;
        let name = pair[0]
            .as_str()
            .ok_or_else(|| "invalid HTTP header name".to_owned())?;
        let val = pair[1]
            .as_str()
            .ok_or_else(|| "invalid HTTP header value".to_owned())?;
        headers.append(
            HeaderName::from_bytes(name.as_bytes()).map_err(text)?,
            HeaderValue::from_str(val).map_err(text)?,
        );
    }
    Ok(headers)
}

fn parse_started_bytes(bytes: &[u8]) -> Result<(u32, StatusCode, HeaderMap), String> {
    if bytes.len() < 8 {
        return Err("truncated binary HTTP response".to_owned());
    }
    let id = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    let code = u16::from_le_bytes([bytes[4], bytes[5]]);
    let count = u16::from_le_bytes([bytes[6], bytes[7]]) as usize;
    let status_code = StatusCode::from_u16(code).map_err(text)?;
    let mut headers = HeaderMap::with_capacity(count);
    let mut at = 8usize;
    for _ in 0..count {
        if at + 2 > bytes.len() {
            return Err("truncated binary HTTP header name length".to_owned());
        }
        let kl = u16::from_le_bytes([bytes[at], bytes[at + 1]]) as usize;
        at += 2;
        if at + kl + 2 > bytes.len() {
            return Err("truncated binary HTTP header name".to_owned());
        }
        let name = HeaderName::from_bytes(&bytes[at..at + kl]).map_err(text)?;
        at += kl;
        let vl = u16::from_le_bytes([bytes[at], bytes[at + 1]]) as usize;
        at += 2;
        if at + vl > bytes.len() {
            return Err("truncated binary HTTP header value".to_owned());
        }
        let val = HeaderValue::from_bytes(&bytes[at..at + vl]).map_err(text)?;
        at += vl;
        headers.append(name, val);
    }
    Ok((id, status_code, headers))
}

fn parse_started(reply: Reply) -> Result<(u32, StatusCode, HeaderMap), Error> {
    match reply {
        Reply::Bytes(bytes) => parse_started_bytes(&bytes).map_err(layer_error),
        other => {
            let value = settle(other).map_err(transport_layer_error)?;
            Ok((
                response_id(&value).map_err(layer_error)?,
                status(&value).map_err(layer_error)?,
                header_map(&value).map_err(layer_error)?,
            ))
        }
    }
}

fn header_pairs(headers: &HeaderMap) -> Result<Vec<(&str, &str)>, String> {
    headers
        .iter()
        .map(|(name, value)| Ok((name.as_str(), value.to_str().map_err(text)?)))
        .collect()
}

fn text(error: impl std::fmt::Display) -> String {
    error.to_string()
}

async fn subagent() -> Option<Value> {
    super::subagent(&origin::session()?).await
}

thread_local! {
    static UPLOADS: Cell<u32> = const { Cell::new(0) };
}

fn upload_id() -> u32 {
    UPLOADS.with(|next| {
        let id = next
            .get()
            .checked_add(1)
            .expect("request body identifier overflow");
        next.set(id);
        id
    })
}

#[derive(Serialize)]
struct HttpUploadOp {
    op: &'static str,
    upload: u32,
}

#[derive(Serialize)]
struct HttpAbortOp<'a> {
    op: &'static str,
    upload: u32,
    message: &'a str,
}

struct HttpStart<'a> {
    endpoint: &'a str,
    headers: &'a [(&'a str, &'a str)],
    length: Option<u64>,
    method: &'a str,
    origin: Option<&'a str>,
    provider: Option<&'static str>,
    subagent: Option<&'a [u8]>,
    upload: Option<u32>,
}

impl HttpStart<'_> {
    fn encode(&self, out: &mut Vec<u8>) {
        let flags = u8::from(self.provider.is_some())
            | u8::from(self.origin.is_some()) << 1
            | u8::from(self.subagent.is_some()) << 2
            | u8::from(self.upload.is_some()) << 3
            | u8::from(self.length.is_some()) << 4;
        out.extend_from_slice(&(OpTag::HttpStart as u16).to_le_bytes());
        out.push(flags);
        if let Some(provider) = self.provider {
            put_short(out, provider.as_bytes());
        }
        put_short(out, self.method.as_bytes());
        put_long(out, self.endpoint.as_bytes());
        out.extend_from_slice(&(self.headers.len() as u32).to_le_bytes());
        for (name, value) in self.headers {
            put_short(out, name.as_bytes());
            put_long(out, value.as_bytes());
        }
        if let Some(origin) = self.origin {
            put_long(out, origin.as_bytes());
        }
        if let Some(subagent) = self.subagent {
            put_long(out, subagent);
        }
        if let Some(upload) = self.upload {
            out.extend_from_slice(&upload.to_le_bytes());
        }
        if let Some(length) = self.length {
            out.extend_from_slice(&length.to_le_bytes());
        }
    }
}

fn put_short(out: &mut Vec<u8>, bytes: &[u8]) {
    out.extend_from_slice(&(bytes.len() as u16).to_le_bytes());
    out.extend_from_slice(bytes);
}

fn put_long(out: &mut Vec<u8>, bytes: &[u8]) {
    out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(bytes);
}

async fn upload_body(upload: u32, body: RequestBody) {
    let mut chunks = body.open();
    drop(body);
    while let Some(chunk) = chunks.next().await {
        let written = match chunk {
            Ok(bytes) => {
                call_with_body_ref(
                    &HttpUploadOp {
                        op: "http_write",
                        upload,
                    },
                    bytes,
                )
                .await
            }
            Err(error) => {
                let message = error.to_string();
                let _ = call_with(&HttpAbortOp {
                    op: "http_abort",
                    upload,
                    message: &message,
                })
                .await;
                return;
            }
        };
        if written.is_err() {
            return;
        }
    }
    let _ = call_with(&HttpUploadOp {
        op: "http_finish",
        upload,
    })
    .await;
}

struct Body {
    id: u32,
    eof: bool,
}

impl Drop for Body {
    fn drop(&mut self) {
        if !self.eof {
            super::bridge::http_close_sync_call(self.id);
        }
    }
}

impl Sender for WorkerTransport {
    fn send(&self, request: Request) -> BoxFuture<'_, Result<Response, Error>> {
        Box::pin(async move {
            if self.0.is_some() {
                #[cfg(not(nanocode_gates_only))]
                super::remote::settle().await.map_err(layer_error)?;
            }
            let Request {
                body,
                headers,
                method,
                url,
            } = request;
            let origin = origin::current();
            let subagent = subagent()
                .await
                .map(|value| serde_json::to_vec(&value))
                .transpose()
                .map_err(layer_error)?;
            let pairs = header_pairs(&headers).map_err(layer_error)?;
            let started = match body.as_bytes().cloned() {
                Some(bytes) => {
                    drop(body);
                    let start = HttpStart {
                        endpoint: &url,
                        headers: &pairs,
                        length: None,
                        method: method.as_str(),
                        origin: origin.as_deref(),
                        provider: self.0,
                        subagent: subagent.as_deref(),
                        upload: None,
                    };
                    start_binary_body(|out| start.encode(out), BinaryBody::Inline(&bytes))
                        .wait()
                        .await
                }
                None => match usize::try_from(body.length()).ok() {
                    Some(length) => {
                        let slot = upload_id();
                        let mut pushed = PushedBody::begin(slot, length);
                        let mut parts = body.open_parts();
                        drop(body);
                        let mut written = 0usize;
                        while let Some(part) = parts.next().await {
                            let part = part.map_err(layer_error)?;
                            let added = match part.cache_id {
                                Some(id) if part.bytes.is_empty() => {
                                    let hit = pushed.push_cached_only(id);
                                    if hit > 0 {
                                        hit
                                    } else {
                                        let chunk = nanocode::claude::WireChunkStore::get(
                                            &super::bridge::HostChunkStore,
                                            id,
                                        )
                                        .ok_or_else(|| {
                                            layer_error(
                                                "external wire chunk missing on host".to_owned(),
                                            )
                                        })?;
                                        pushed.push_cached(id, chunk.as_bytes());
                                        chunk.len()
                                    }
                                }
                                Some(id) => {
                                    pushed.push_cached(id, &part.bytes);
                                    part.bytes.len()
                                }
                                None => {
                                    pushed.push(&part.bytes);
                                    part.bytes.len()
                                }
                            };
                            written = written
                                .checked_add(added)
                                .filter(|total| *total <= length)
                                .ok_or_else(|| {
                                    layer_error(format!(
                                        "request body exceeds its {length}-byte length"
                                    ))
                                })?;
                        }
                        if written != length {
                            return Err(layer_error(format!(
                                "request body ended at {written} of {length} bytes"
                            )));
                        }
                        let start = HttpStart {
                            endpoint: &url,
                            headers: &pairs,
                            length: Some(length as u64),
                            method: method.as_str(),
                            origin: origin.as_deref(),
                            provider: self.0,
                            subagent: subagent.as_deref(),
                            upload: None,
                        };
                        pushed.dispatch_binary(|out| start.encode(out)).await
                    }
                    None => {
                        let upload = upload_id();
                        let start = HttpStart {
                            endpoint: &url,
                            headers: &pairs,
                            length: Some(body.length()),
                            method: method.as_str(),
                            origin: origin.as_deref(),
                            provider: self.0,
                            subagent: subagent.as_deref(),
                            upload: Some(upload),
                        };
                        let starting = start_binary_body(|out| start.encode(out), BinaryBody::None);
                        super::bridge::spawn(upload_body(upload, body));
                        starting.wait().await
                    }
                },
            };
            drop(pairs);
            drop((headers, url));
            let (id, resp_status, resp_headers) = parse_started(started)?;
            let body =
                nanocode_sync::stream::try_unfold(Body { id, eof: false }, |mut body| async move {
                    let chunk = match super::bridge::http_read_sync_call(body.id) {
                        Some(chunk) => chunk,
                        None => super::bridge::bytes_binary(&super::bridge::encode_tag_u32(
                            OpTag::HttpRead,
                            body.id,
                        ))
                        .await
                        .map_err(transport_layer_error)?,
                    };
                    match chunk {
                        Some(bytes) => Ok(Some((bytes, body))),
                        None => {
                            body.eof = true;
                            drop(body);
                            Ok(None)
                        }
                    }
                });
            Ok(Response::new(resp_status, resp_headers, Box::pin(body)))
        })
    }
}

#[cfg(feature = "front")]
struct Socket {
    id: u32,
    open: bool,
    closed: Arc<AtomicBool>,
}

#[cfg(feature = "front")]
#[derive(Serialize)]
struct SocketIdOp {
    op: &'static str,
    id: u32,
}

#[cfg(feature = "front")]
#[derive(Serialize)]
struct SocketSend<'a> {
    op: &'static str,
    id: u32,
    origin: Option<&'a str>,
    subagent: &'a Option<Value>,
}

#[cfg(feature = "front")]
#[derive(Serialize)]
struct SocketOpen<'a> {
    op: &'static str,
    provider: Option<&'static str>,
    headers: &'a [(&'a str, &'a str)],
    origin: Option<&'a str>,
    subagent: &'a Option<Value>,
}

#[cfg(feature = "front")]
impl HostConnection for Socket {
    fn send<'a>(&'a self, message: &'a str) -> HostFuture<'a, Result<(), HostError>> {
        Box::pin(async move {
            #[cfg(not(nanocode_gates_only))]
            super::remote::settle().await.map_err(host_error)?;
            let origin = origin::current();
            let subagent = subagent().await;
            match call_with_body_ref(
                &SocketSend {
                    op: "socket_send",
                    id: self.id,
                    origin: origin.as_deref(),
                    subagent: &subagent,
                },
                message.as_bytes(),
            )
            .await
            {
                Ok(Value::Null) => Ok(()),
                Ok(closed) => Err(
                    HostError::new(closed["closed"].as_str().unwrap_or_default())
                        .with_reconnectable(true),
                ),
                Err(error) => Err(transport_host_error(error)),
            }
        })
    }

    fn next(&mut self) -> HostFuture<'_, Result<HostMessage, HostError>> {
        Box::pin(async move {
            match super::bridge::request_with(&SocketIdOp {
                op: "socket_next",
                id: self.id,
            })
            .await
            {
                Reply::Bytes(bytes) => String::from_utf8(bytes)
                    .map(HostMessage::Text)
                    .map_err(host_error),
                Reply::Json(reply) => match reply.get("ok") {
                    Some(frame) if frame.get("binary").is_some() => Ok(HostMessage::Binary),
                    Some(frame) => {
                        self.closed.store(true, Ordering::Release);
                        Ok(HostMessage::Closed {
                            detail: frame["closed"].as_str().unwrap_or_default().to_owned(),
                        })
                    }
                    None => Err(host_error(&reply["error"]).with_reconnectable(true)),
                },
            }
        })
    }

    fn is_closed(&self) -> bool {
        !self.open || self.closed.load(Ordering::Acquire)
    }

    fn close(&mut self) {
        if std::mem::replace(&mut self.open, false) {
            let id = self.id;
            super::bridge::spawn(async move {
                let _ = call_with(&SocketIdOp {
                    op: "socket_close",
                    id,
                })
                .await;
            });
        }
    }
}

#[cfg(feature = "front")]
impl Drop for Socket {
    fn drop(&mut self) {
        self.close();
    }
}

#[cfg(feature = "front")]
impl HostTransport for WorkerTransport {
    fn connect<'a>(
        &'a self,
        request: HostConnectRequest<'a>,
    ) -> HostFuture<'a, Result<ConnectedHost, HostError>> {
        Box::pin(async move {
            let headers = request.socket_headers()?;
            let origin = origin::current();
            let subagent = subagent().await;
            let pairs = header_pairs(&headers).map_err(host_error)?;
            let opened = call_with(&SocketOpen {
                op: "socket_open",
                provider: self.0,
                headers: &pairs,
                origin: origin.as_deref(),
                subagent: &subagent,
            })
            .await
            .map_err(transport_host_error)?;
            let status = status(&opened).map_err(host_error)?;
            let headers = header_map(&opened).map_err(host_error)?;
            if status != StatusCode::SWITCHING_PROTOCOLS {
                return Err(HostError::rejected(
                    status.as_u16(),
                    &headers,
                    opened["body"].as_str().unwrap_or_default(),
                ));
            }
            let id = response_id(&opened).map_err(host_error)?;
            let closed = Arc::new(AtomicBool::new(false));
            let watched = Arc::clone(&closed);
            super::bridge::spawn(async move {
                let _ = call_with(&SocketIdOp {
                    op: "socket_wait",
                    id,
                })
                .await;
                watched.store(true, Ordering::Release);
            });
            Ok(ConnectedHost::new(
                Socket {
                    id,
                    open: true,
                    closed,
                },
                HostConnectionMetadata::from_response(status.as_u16(), &headers),
            ))
        })
    }

    fn http<'a>(
        &'a self,
        request: HostConnectRequest<'a>,
        body: &'a str,
    ) -> HostFuture<'a, Result<HostHttpResponse, HostError>> {
        Box::pin(send_http(self, request, body))
    }

    fn http_body<'a>(
        &'a self,
        request: HostConnectRequest<'a>,
        body: RequestBody,
    ) -> HostFuture<'a, Result<HostHttpResponse, HostError>> {
        Box::pin(send_http_body(self, request, body))
    }

    fn sleep<'a>(&'a self, _session_id: &'a str, duration: Duration) -> HostFuture<'a, ()> {
        nanocode::platform::sleep(duration)
    }
}
