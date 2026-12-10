use std::sync::Arc;

use super::bridge::HostFuture;
use nanocode::{
    FunctionHandler, FunctionTool,
    tool_contract::{Tool, ToolContext},
};
use nanocode_turnlog::EffectClass;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::bridge::{Reply, request_with, settle};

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

impl FunctionHandler for Bridge {
    fn call<'a>(
        &'a self,
        name: &'a str,
        input: Value,
        context: ToolContext<'a>,
    ) -> HostFuture<'a, Result<Value, String>> {
        Box::pin(async move {
            #[derive(Serialize)]
            struct ToolCallContext<'a> {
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
                input: &'a Value,
                context: ToolCallContext<'a>,
            }
            let subagent = super::subagent(context.session_id()).await;
            let call = ToolCall {
                op: "tool_call",
                name,
                input: &input,
                context: ToolCallContext {
                    session_id: context.session_id(),
                    call_id: context.call_id(),
                    turn_id: context.turn_id(),
                    model: context.model(),
                    instruction_revision: context.instruction_revision(),
                    origin: context.host_context(),
                    subagent,
                },
            };
            match request_with(&call).await
            {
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
