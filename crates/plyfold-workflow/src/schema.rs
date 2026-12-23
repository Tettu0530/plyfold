//! Typed results: the small JSON Schema subset `plyfold.agent({ schema })` and `plyfold.reply(.., { schema })` take,
//! the instruction that asks a session to end its answer with a value matching it, and the reading and checking of
//! that value.
//!
//! Supported keywords: `type` (object, array, string, number, integer, boolean, null, or a list of them),
//! `properties`, `required`, `items`, `enum`, `additionalProperties: false` and `description`. Anything else is
//! refused when the schema is checked, so a mistake shows up before the person is asked to allow the workflow.

use serde_json::{Map, Value};

/// The largest schema accepted, as JSON
pub const MAX_SCHEMA: usize = 20_000;
/// How deeply schemas may nest
const MAX_DEPTH: usize = 16;
/// Errors reported for one value at most (the rest are counted)
const MAX_ERRORS: usize = 20;

const TYPES: &[&str] = &["object", "array", "string", "number", "integer", "boolean", "null"];
const KEYWORDS: &[&str] = &["type", "properties", "required", "items", "enum", "additionalProperties", "description"];

/// Check that `schema` uses only the supported subset, correctly. The error names the place in the schema
pub fn check_schema(schema: &Value) -> Result<(), String> {
    if serde_json::to_string(schema).map_or(0, |s| s.len()) > MAX_SCHEMA {
        return Err(format!("schema is longer than {MAX_SCHEMA} bytes as JSON."));
    }
    check_at(schema, "schema", 0)
}

fn check_at(schema: &Value, at: &str, depth: usize) -> Result<(), String> {
    if depth > MAX_DEPTH {
        return Err(format!("{at}: schemas nest at most {MAX_DEPTH} levels deep."));
    }
    let Value::Object(map) = schema else {
        return Err(format!("{at}: a schema is an object such as {{ \"type\": \"string\" }}."));
    };
    for key in map.keys() {
        if !KEYWORDS.contains(&key.as_str()) {
            return Err(format!("{at}: \"{key}\" is not supported; a schema may use {}.", KEYWORDS.join(", ")));
        }
    }
    if let Some(kind) = map.get("type") {
        let names: Vec<&Value> = match kind {
            Value::Array(list) if !list.is_empty() => list.iter().collect(),
            Value::String(_) => vec![kind],
            _ => return Err(format!("{at}.type: a type name or a non-empty list of them.")),
        };
        let mut seen = Vec::new();
        for name in names {
            match name.as_str() {
                Some(n) if TYPES.contains(&n) => {
                    if seen.contains(&n) {
                        return Err(format!("{at}.type: \"{n}\" is given twice."));
                    }
                    seen.push(n);
                }
                _ => return Err(format!("{at}.type: {name} is not one of {}.", TYPES.join(", "))),
            }
        }
    }
    if let Some(description) = map.get("description")
        && !description.is_string()
    {
        return Err(format!("{at}.description: a string."));
    }
    let properties = match map.get("properties") {
        None => None,
        Some(Value::Object(props)) => {
            for (name, sub) in props {
                check_at(sub, &format!("{at}.properties.{name}"), depth + 1)?;
            }
            Some(props)
        }
        Some(_) => return Err(format!("{at}.properties: an object of property names to schemas.")),
    };
    if let Some(required) = map.get("required") {
        let Value::Array(names) = required else { return Err(format!("{at}.required: a list of property names.")) };
        let mut seen: Vec<&str> = Vec::new();
        for name in names {
            let Some(name) = name.as_str() else { return Err(format!("{at}.required: a list of property names.")) };
            if seen.contains(&name) {
                return Err(format!("{at}.required: \"{name}\" is given twice."));
            }
            // Most often a misspelt name
            if properties.is_some_and(|p| !p.contains_key(name)) {
                return Err(format!("{at}.required: \"{name}\" is not in properties."));
            }
            seen.push(name);
        }
    }
    match map.get("additionalProperties") {
        None | Some(Value::Bool(_)) => {}
        Some(_) => return Err(format!("{at}.additionalProperties: only false (or true) is supported.")),
    }
    if let Some(items) = map.get("items") {
        if items.is_array() {
            return Err(format!("{at}.items: one schema for every item; lists of schemas are not supported."));
        }
        check_at(items, &format!("{at}.items"), depth + 1)?;
    }
    if let Some(choices) = map.get("enum") {
        match choices {
            Value::Array(list) if !list.is_empty() => {}
            _ => return Err(format!("{at}.enum: a non-empty list of values.")),
        }
    }
    Ok(())
}

/// What is wrong with `value` against `schema` (already checked), each error with its place (`$.items[2].name`).
/// Empty when it matches
pub fn validate(schema: &Value, value: &Value) -> Vec<String> {
    let mut errors = Vec::new();
    validate_at(schema, value, "$", &mut errors);
    if errors.len() > MAX_ERRORS {
        let more = errors.len() - MAX_ERRORS;
        errors.truncate(MAX_ERRORS);
        errors.push(format!("and {more} more"));
    }
    errors
}

fn type_name(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(n) if n.is_i64() || n.is_u64() => "integer",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn is_type(value: &Value, kind: &str) -> bool {
    match kind {
        "null" => value.is_null(),
        "boolean" => value.is_boolean(),
        "string" => value.is_string(),
        "array" => value.is_array(),
        "object" => value.is_object(),
        "number" => value.is_number(),
        // 3.0 counts as an integer, as in JSON Schema
        "integer" => value.as_f64().is_some_and(|f| f.fract() == 0.0),
        _ => false,
    }
}

fn validate_at(schema: &Value, value: &Value, at: &str, errors: &mut Vec<String>) {
    let Some(map) = schema.as_object() else { return };
    if let Some(kind) = map.get("type") {
        let kinds: Vec<&str> = match kind {
            Value::Array(list) => list.iter().filter_map(Value::as_str).collect(),
            other => other.as_str().into_iter().collect(),
        };
        if !kinds.is_empty() && !kinds.iter().any(|k| is_type(value, k)) {
            errors.push(format!("{at}: expected {}, got {}", kinds.join(" or "), type_name(value)));
            // Its other keywords would only repeat the mismatch
            return;
        }
    }
    if let Some(Value::Array(choices)) = map.get("enum")
        && !choices.contains(value)
    {
        let list: Vec<String> = choices.iter().map(Value::to_string).collect();
        errors.push(format!("{at}: {} is not one of {}", short(value), list.join(", ")));
    }
    if let Value::Object(object) = value {
        object_errors(map, object, at, errors);
    }
    if let (Value::Array(items), Some(item_schema)) = (value, map.get("items")) {
        for (i, item) in items.iter().enumerate() {
            validate_at(item_schema, item, &format!("{at}[{i}]"), errors);
        }
    }
}

fn object_errors(schema: &Map<String, Value>, object: &Map<String, Value>, at: &str, errors: &mut Vec<String>) {
    let properties = schema.get("properties").and_then(Value::as_object);
    if let Some(Value::Array(required)) = schema.get("required") {
        for name in required.iter().filter_map(Value::as_str) {
            if !object.contains_key(name) {
                errors.push(format!("{at}: missing required property \"{name}\""));
            }
        }
    }
    // By name, so errors come in the same order whatever order the map keeps
    let mut names: Vec<&String> = object.keys().collect();
    names.sort();
    for name in names {
        let item = &object[name];
        match properties.and_then(|p| p.get(name.as_str())) {
            Some(sub) => validate_at(sub, item, &path(at, name), errors),
            None if schema.get("additionalProperties") == Some(&Value::Bool(false)) => {
                errors.push(format!("{at}: property \"{name}\" is not allowed"));
            }
            None => {}
        }
    }
}

/// `$.name`, or `$["odd name"]` for a name that is not a plain identifier
fn path(at: &str, name: &str) -> String {
    let plain = !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') && !name.starts_with(|c: char| c.is_ascii_digit());
    if plain { format!("{at}.{name}") } else { format!("{at}[{}]", Value::String(name.to_string())) }
}

/// A value as an error names it, cut short
fn short(value: &Value) -> String {
    let text = value.to_string();
    if text.chars().count() <= 60 { text } else { format!("{}…", text.chars().take(60).collect::<String>()) }
}

/// A value that matches `schema` (already checked), for the check before a workflow is allowed: the first `enum`
/// value, an object with every property, an array of one item, and empty or zero values otherwise
pub fn sample(schema: &Value) -> Value {
    let Some(map) = schema.as_object() else { return Value::Null };
    if let Some(Value::Array(choices)) = map.get("enum")
        && let Some(first) = choices.first()
    {
        return first.clone();
    }
    let kind = match map.get("type") {
        Some(Value::String(k)) => Some(k.as_str()),
        // A nullable type is sampled as the other one, which the script is likelier to read into
        Some(Value::Array(list)) => list.iter().filter_map(Value::as_str).find(|k| *k != "null").or(Some("null")),
        _ if map.contains_key("properties") => Some("object"),
        _ if map.contains_key("items") => Some("array"),
        _ => None,
    };
    match kind {
        Some("object") => {
            Value::Object(map.get("properties").and_then(Value::as_object).map(|p| p.iter().map(|(k, v)| (k.clone(), sample(v))).collect()).unwrap_or_default())
        }
        Some("array") => Value::Array(map.get("items").map(|i| vec![sample(i)]).unwrap_or_default()),
        Some("string") => Value::String(String::new()),
        Some("number" | "integer") => Value::from(0),
        Some("boolean") => Value::Bool(false),
        _ => Value::Null,
    }
}

/// The instruction added to a prompt that asks for a typed result
pub fn instruction(schema: &Value) -> String {
    format!(
        "\n\nEnd your answer with one fenced ```json code block holding a single JSON value that matches this JSON Schema. Plyfold reads the last json block of your answer, so put the value there and nothing else:\n\n```json\n{}\n```",
        serde_json::to_string_pretty(schema).unwrap_or_default()
    )
}

/// The follow-up sent when an answer's value is missing or does not match
pub fn reask(schema: &Value, problem: &Problem) -> String {
    let what = match problem {
        Problem::Missing => "Your answer did not end with a fenced ```json code block.".to_string(),
        Problem::Unreadable(error) => format!("The last ```json block of your answer is not valid JSON: {error}."),
        Problem::Mismatch(errors) => format!("The JSON at the end of your answer does not match the schema:\n- {}", errors.join("\n- ")),
    };
    format!(
        "{what}\n\nAnswer again, ending with one fenced ```json code block whose value matches this JSON Schema:\n\n```json\n{}\n```",
        serde_json::to_string_pretty(schema).unwrap_or_default()
    )
}

/// Why an answer gave no typed result
#[derive(Debug, Clone, PartialEq)]
pub enum Problem {
    /// No json block
    Missing,
    /// The last json block does not parse
    Unreadable(String),
    /// It parses but does not match
    Mismatch(Vec<String>),
}

impl std::fmt::Display for Problem {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Problem::Missing => write!(f, "the answer has no ```json block"),
            Problem::Unreadable(e) => write!(f, "the answer's ```json block is not valid JSON ({e})"),
            Problem::Mismatch(errors) => write!(f, "{}", errors.join("; ")),
        }
    }
}

/// The typed result of an answer: the value of its last ```json block, if it matches `schema`
pub fn typed_result(schema: &Value, answer: &str) -> Result<Value, Problem> {
    let block = last_json_block(answer).ok_or(Problem::Missing)?;
    let value: Value = serde_json::from_str(block.trim()).map_err(|e| Problem::Unreadable(e.to_string()))?;
    let errors = validate(schema, &value);
    if errors.is_empty() { Ok(value) } else { Err(Problem::Mismatch(errors)) }
}

/// The body of the last fenced code block marked `json` (or, when none is, the last unmarked one). Fences are ``` or
/// ~~~, three or more, and a block closes at a fence of the same character at least as long
pub fn last_json_block(text: &str) -> Option<&str> {
    let mut marked = None;
    let mut unmarked = None;
    let mut open: Option<(char, usize, String, usize)> = None;
    let mut offset = 0;
    for line in text.split_inclusive('\n') {
        let start = offset;
        offset += line.len();
        let trimmed = line.trim_start();
        // Up to three spaces of indentation, as in Markdown
        if line.len() - trimmed.len() > 3 {
            continue;
        }
        let Some(fence) = trimmed.chars().next().filter(|c| *c == '`' || *c == '~') else { continue };
        let run = trimmed.chars().take_while(|c| *c == fence).count();
        if run < 3 {
            continue;
        }
        let rest = trimmed[run..].trim();
        match &open {
            None => {
                let info = rest.split_whitespace().next().unwrap_or("").to_ascii_lowercase();
                open = Some((fence, run, info, offset));
            }
            Some((c, n, info, body)) if *c == fence && run >= *n && rest.is_empty() => {
                let content = &text[*body..start];
                match info.as_str() {
                    "json" | "jsonc" | "json5" => marked = Some(content),
                    "" => unmarked = Some(content),
                    _ => {}
                }
                open = None;
            }
            Some(_) => {}
        }
    }
    marked.or(unmarked)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn errors(schema: Value, value: Value) -> Vec<String> {
        check_schema(&schema).unwrap();
        validate(&schema, &value)
    }

    #[test]
    fn type_checks_each_kind() {
        for (kind, good, bad) in [
            ("object", json!({}), json!([])),
            ("array", json!([1]), json!({})),
            ("string", json!("x"), json!(1)),
            ("number", json!(1.5), json!("1")),
            ("integer", json!(3), json!(3.5)),
            ("boolean", json!(false), json!(0)),
            ("null", json!(null), json!(false)),
        ] {
            assert!(errors(json!({ "type": kind }), good).is_empty(), "{kind}");
            assert_eq!(errors(json!({ "type": kind }), bad.clone()), vec![format!("$: expected {kind}, got {}", type_name(&bad))], "{kind}");
        }
        assert!(errors(json!({ "type": "integer" }), json!(3.0)).is_empty());
        assert!(errors(json!({ "type": "number" }), json!(3)).is_empty());
        assert!(errors(json!({ "type": ["string", "null"] }), json!(null)).is_empty());
        assert_eq!(errors(json!({ "type": ["string", "null"] }), json!(1)), vec!["$: expected string or null, got integer"]);
    }

    #[test]
    fn properties_required_and_additional_properties() {
        let schema = json!({
            "type": "object",
            "description": "a finding",
            "properties": { "file": { "type": "string" }, "line": { "type": "integer" } },
            "required": ["file", "line"],
            "additionalProperties": false
        });
        assert!(errors(schema.clone(), json!({ "file": "a.rs", "line": 3 })).is_empty());
        assert_eq!(errors(schema.clone(), json!({ "file": "a.rs" })), vec!["$: missing required property \"line\""]);
        assert_eq!(errors(schema.clone(), json!({ "file": "a.rs", "line": 3, "why": "x" })), vec!["$: property \"why\" is not allowed"]);
        assert_eq!(errors(schema, json!({ "file": 1, "line": "3" })), vec!["$.file: expected string, got integer", "$.line: expected integer, got string"]);
        // Without additionalProperties: false, other properties pass
        assert!(errors(json!({ "properties": { "a": { "type": "string" } } }), json!({ "b": 1 })).is_empty());
    }

    #[test]
    fn items_and_enum() {
        let schema = json!({ "type": "array", "items": { "enum": ["low", "high", 3] } });
        assert!(errors(schema.clone(), json!(["low", 3])).is_empty());
        assert_eq!(errors(schema, json!(["low", "mid"])), vec!["$[1]: \"mid\" is not one of \"low\", \"high\", 3"]);
    }

    #[test]
    fn nested_errors_name_their_place() {
        let schema = json!({
            "type": "object",
            "required": ["findings"],
            "properties": {
                "findings": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "required": ["file", "severity"],
                        "properties": {
                            "file": { "type": "string" },
                            "severity": { "enum": ["low", "high"] },
                            "odd key": { "type": "boolean" }
                        }
                    }
                }
            }
        });
        let value = json!({ "findings": [{ "file": "a.rs", "severity": "low" }, { "severity": "mid", "odd key": 1 }, "x"] });
        assert_eq!(
            errors(schema, value),
            vec![
                "$.findings[1]: missing required property \"file\"",
                "$.findings[1][\"odd key\"]: expected boolean, got integer",
                "$.findings[1].severity: \"mid\" is not one of \"low\", \"high\"",
                "$.findings[2]: expected object, got string",
            ]
        );
    }

    #[test]
    fn many_errors_are_cut() {
        let found = errors(json!({ "type": "array", "items": { "type": "string" } }), json!((0..30).collect::<Vec<_>>()));
        assert_eq!(found.len(), MAX_ERRORS + 1);
        assert_eq!(found.last().unwrap(), "and 10 more");
    }

    #[test]
    fn a_bad_schema_is_refused_with_its_place() {
        let bad = |schema: Value| check_schema(&schema).unwrap_err();
        assert!(bad(json!("string")).contains("a schema is an object"));
        assert!(bad(json!({ "type": "text" })).contains("schema.type"));
        assert!(bad(json!({ "type": [] })).contains("schema.type"));
        assert!(bad(json!({ "type": ["string", "string"] })).contains("given twice"));
        assert!(bad(json!({ "properties": { "a": { "type": "string", "minLength": 1 } } })).contains("schema.properties.a: \"minLength\" is not supported"));
        assert!(bad(json!({ "properties": { "a": {} }, "required": ["b"] })).contains("\"b\" is not in properties"));
        assert!(bad(json!({ "required": "a" })).contains("schema.required"));
        assert!(bad(json!({ "additionalProperties": { "type": "string" } })).contains("only false"));
        assert!(bad(json!({ "items": [{ "type": "string" }] })).contains("lists of schemas"));
        assert!(bad(json!({ "items": { "type": "nope" } })).contains("schema.items.type"));
        assert!(bad(json!({ "enum": [] })).contains("schema.enum"));
        assert!(bad(json!({ "description": 3 })).contains("schema.description"));
        let mut deep = json!({ "type": "string" });
        for _ in 0..20 {
            deep = json!({ "items": deep });
        }
        assert!(bad(deep).contains("nest"));
        assert!(check_schema(&json!({})).is_ok());
    }

    #[test]
    fn a_sample_matches_its_schema() {
        let schema = json!({
            "type": "object",
            "properties": {
                "items": { "type": "array", "items": { "properties": { "n": { "type": "integer" }, "tag": { "enum": ["a", "b"] } } } },
                "note": { "type": ["null", "string"] },
                "ok": { "type": "boolean" }
            },
            "required": ["items", "ok"],
            "additionalProperties": false
        });
        let value = sample(&schema);
        assert_eq!(value, json!({ "items": [{ "n": 0, "tag": "a" }], "note": "", "ok": false }));
        assert!(validate(&schema, &value).is_empty());
        assert_eq!(sample(&json!({})), Value::Null);
    }

    #[test]
    fn the_last_json_block_is_read() {
        let answer = "I looked at the code.\n\n```rust\nfn main() {}\n```\n\nAn example of the shape:\n\n```json\n{ \"ok\": false }\n```\n\nThe result:\n\n```json\n{ \"ok\": true }\n```\n";
        assert_eq!(last_json_block(answer).map(str::trim), Some("{ \"ok\": true }"));
        // A later block in another language does not hide it
        let answer = "```json\n[1, 2]\n```\nRun it with:\n```sh\nnpm test\n```";
        assert_eq!(last_json_block(answer).map(str::trim), Some("[1, 2]"));
        // Without a marked block, the last unmarked one
        assert_eq!(last_json_block("```\n{\"a\": 1}\n```").map(str::trim), Some("{\"a\": 1}"));
        // A longer fence holds a shorter one, and tildes work
        let answer = "````json\n{\"code\": \"```\"}\n````\n~~~JSON\n{\"b\": 2}\n~~~";
        assert_eq!(last_json_block(answer).map(str::trim), Some("{\"b\": 2}"));
        assert_eq!(last_json_block("no blocks here"), None);
        // An unclosed block is not read
        assert_eq!(last_json_block("```json\n{\"a\": 1}"), None);
    }

    #[test]
    fn typed_result_reads_and_checks() {
        let schema = json!({ "type": "object", "required": ["n"], "properties": { "n": { "type": "integer" } } });
        assert_eq!(typed_result(&schema, "Done.\n```json\n{\"n\": 2}\n```"), Ok(json!({ "n": 2 })));
        assert_eq!(typed_result(&schema, "Done."), Err(Problem::Missing));
        assert!(matches!(typed_result(&schema, "```json\n{n: 2}\n```"), Err(Problem::Unreadable(_))));
        assert_eq!(typed_result(&schema, "```json\n{\"n\": \"2\"}\n```"), Err(Problem::Mismatch(vec!["$.n: expected integer, got string".into()])));
        let again = reask(&schema, &Problem::Mismatch(vec!["$.n: expected integer, got string".into()]));
        assert!(again.contains("- $.n: expected integer") && again.contains("\"required\""), "{again}");
        let asked = instruction(&schema);
        assert!(asked.contains("last json block") && asked.contains("```json\n{\n") && asked.contains("\"integer\""), "{asked}");
    }
}
