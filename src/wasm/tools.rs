use std::sync::Arc;

use super::bridge::HostFuture;
use nanocode::{
    FunctionHandler, FunctionTool, ToolRecovery,
    tool_contract::{Tool, ToolContext, ToolOutput},
};
use nanocode_turnlog::EffectClass;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::bridge::{OpTag, Reply, request_with, settle, start_binary_with};

#[derive(Deserialize)]
pub struct HostTool {
    name: String,
    description: String,
    parameters: Value,
    #[serde(default)]
    content: bool,
    #[serde(default)]
    effect: Option<EffectClass>,
    #[serde(default)]
    wire: bool,
}

struct Bridge;

pub struct Recovery;

#[derive(Serialize)]
struct CallContext<'a> {
    session_id: &'a str,
    call_id: &'a str,
    turn_id: Option<&'a str>,
    model: &'a str,
    instruction_revision: Option<u64>,
    origin: Option<&'a str>,
    subagent: Option<Value>,
}

#[derive(Serialize)]
struct ToolCall<'a> {
    op: &'static str,
    name: &'a str,
    input: Option<&'a Value>,
    context: CallContext<'a>,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case", tag = "outcome")]
enum Recovered {
    Error { message: String },
    Output { output: Value },
    Unknown,
}

async fn call_context<'a>(context: &'a ToolContext<'a>) -> CallContext<'a> {
    CallContext {
        session_id: context.session_id(),
        call_id: context.call_id(),
        turn_id: context.turn_id(),
        model: context.model(),
        instruction_revision: context.instruction_revision(),
        origin: context.host_context(),
        subagent: super::subagent(context.session_id()).await,
    }
}

impl FunctionHandler for Bridge {
    fn call<'a>(
        &'a self,
        name: &'a str,
        input: Value,
        context: ToolContext<'a>,
    ) -> HostFuture<'a, Result<Value, String>> {
        Box::pin(async move {
            let tool_context = call_context(&context).await;
            let req = start_binary_with(|buf| {
                buf.extend_from_slice(&(OpTag::ToolCall as u16).to_le_bytes());
                let name_bytes = name.as_bytes();
                buf.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
                buf.extend_from_slice(name_bytes);
                let input_at = buf.len();
                buf.extend_from_slice(&0u32.to_le_bytes());
                serde_json::to_writer(&mut *buf, &input).expect("encode tool input");
                let input_len = (buf.len() - input_at - 4) as u32;
                buf[input_at..input_at + 4].copy_from_slice(&input_len.to_le_bytes());
                let ctx_at = buf.len();
                buf.extend_from_slice(&0u32.to_le_bytes());
                serde_json::to_writer(&mut *buf, &tool_context).expect("encode tool context");
                let ctx_len = (buf.len() - ctx_at - 4) as u32;
                buf[ctx_at..ctx_at + 4].copy_from_slice(&ctx_len.to_le_bytes());
            });
            drop(tool_context);
            drop(input);
            match req.wait().await {
                Reply::Bytes(bytes) => String::from_utf8(bytes)
                    .map(Value::String)
                    .map_err(|error| format!("invalid UTF-8 tool output: {error}")),
                reply => settle(reply).map_err(|error| {
                    error
                        .get("detail")
                        .and_then(Value::as_str)
                        .map_or_else(|| error.to_string(), str::to_owned)
                }),
            }
        })
    }
}

impl ToolRecovery for Recovery {
    fn recover<'a>(
        &'a self,
        name: &'a str,
        context: ToolContext<'a>,
    ) -> HostFuture<'a, Option<ToolOutput>> {
        Box::pin(async move {
            let call = ToolCall {
                op: "tool_recover",
                name,
                input: None,
                context: call_context(&context).await,
            };
            let reply = settle(request_with(&call).await).ok()?;
            match serde_json::from_value(reply).ok()? {
                Recovered::Error { message } => Some(ToolOutput::error(message)),
                Recovered::Output {
                    output: Value::String(text),
                } => Some(ToolOutput::text(text)),
                Recovered::Output { output } => Some(ToolOutput::from_json(output, true)),
                Recovered::Unknown => None,
            }
        })
    }
}

impl HostTool {
    pub const fn effect(&self) -> Option<EffectClass> {
        self.effect
    }

    pub fn name(&self) -> &str {
        &self.name
    }
}

pub fn tools(definitions: Vec<HostTool>) -> impl Iterator<Item = Arc<dyn Tool>> {
    let bridge: Arc<dyn FunctionHandler> = Arc::new(Bridge);
    definitions.into_iter().map(move |tool| {
        #[cfg(not(nanocode_gates_only))]
        if tool.wire {
            return Arc::new(super::children::WireTool::new(
                tool.name,
                tool.description,
                tool.parameters,
            )) as Arc<dyn Tool>;
        }
        Arc::new(
            FunctionTool::new(
                tool.name,
                tool.description,
                tool.parameters,
                Arc::clone(&bridge),
            )
            .parallel_tool_calls(true)
            .content_results(tool.content),
        ) as Arc<dyn Tool>
    })
}
