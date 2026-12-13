//! What steps, calls and assignments record: positions, locals, arguments,
//! return values, assignment sources, and the type and function tables they
//! refer to.

use super::*;

/// Every type a recording declares, by kind and JavaScript name.
/// `new_recorder_state` declares them all before the program's first event.
fn javascript_types() -> Vec<(String, String)> {
    let mut types: Vec<(String, String)> = [
        ("None", "undefined"),
        ("Int", "number"),
        ("Float", "number"),
        ("String", "string"),
        ("Bool", "boolean"),
        ("Raw", "raw"),
        ("Seq", "array"),
        ("Struct", "object"),
        ("FunctionKind", "function"),
    ]
    .iter()
    .map(|(kind, name)| (kind.to_string(), name.to_string()))
    .collect();
    types.sort();
    types
}

/// A step lands on its site's file, line and column -- the manifest's `col`
/// is a 0-based byte offset, the trace's column 1-based -- and records every
/// local the site names, under that name, as the JavaScript type it is.
#[test]
fn a_step_records_its_position_and_each_local_as_its_javascript_type() {
    let recording = Recording::start(
        "locals",
        json!({
            "formatVersion": 1,
            "paths": ["/src/main.js", "/src/lib.js"],
            "functions": [],
            "sites": [
                {"kind": "step", "pathIndex": 0, "line": 3, "col": 2, "vars": [
                    "count", "flag", "greeting", "missing", "big", "callback",
                    "list", "point", "negative_zero", "half", "not_a_number"
                ]},
                {"kind": "step", "pathIndex": 1, "line": 4, "col": 1, "vars": []},
                {"kind": "step", "pathIndex": 1, "line": 5, "col": 0, "vars": []}
            ],
            "lineLengths": {
                "/src/main.js": [10, 20, 30, 40],
                "/src/lib.js": [5, 15, 25, 35, 45]
            }
        }),
    );
    recording.append(
        Batch::new()
            .step(
                0,
                &[
                    encoded("Int", json!(5)),
                    encoded("Bool", json!(false)),
                    encoded("String", json!("hi")),
                    encoded("None", Value::Null),
                    encoded("BigInt", json!("123456789012345678901234567890")),
                    encoded("FunctionKind", json!("onReady")),
                    encoded("Seq", json!([encoded("Int", json!(1))])),
                    encoded(
                        "Struct",
                        json!({"fields": [{"name": "x", "value": encoded("Int", json!(1))}]}),
                    ),
                    // `JSON.stringify` writes -0 as 0, so the runtime sends it
                    // as a string (`stringifyBatchJson()`).
                    encoded("Float", json!("-0")),
                    encoded("Float", json!(1.5)),
                    encoded("Raw", json!("NaN")),
                ],
            )
            .step(1, &[])
            .step(2, &[]),
    );
    let trace = recording.finish();

    assert_eq!(
        trace.positions(),
        vec![
            position("/src/main.js", 3, 1),
            position("/src/main.js", 3, 3),
            position("/src/lib.js", 4, 2),
            position("/src/lib.js", 5, 1),
        ],
        "the entry step, then each step at its site",
    );
    assert_eq!(
        trace.values_at(1),
        vec![
            named("count", "number", "Int(5)"),
            named("flag", "boolean", "Bool(false)"),
            named("greeting", "string", "String(\"hi\")"),
            named("missing", "undefined", "None"),
            // A kind the addon does not model keeps its text.
            named("big", "raw", "Raw(\"123456789012345678901234567890\")"),
            // A function is recorded by its name.
            named("callback", "function", "Raw(\"onReady\")"),
            // Compound values are written as a placeholder of their shape.
            named("list", "array", "Raw(\"[...]\")"),
            named("point", "object", "Raw(\"{...}\")"),
            named("negative_zero", "number", "Float(-0.0)"),
            named("half", "number", "Float(1.5)"),
            named("not_a_number", "raw", "Raw(\"NaN\")"),
        ],
    );
    assert_eq!(
        trace.types(),
        javascript_types(),
        "values reuse the declared types rather than adding their own",
    );
}

/// The type table names every type the recorder writes values as, even in a
/// recording that captured no value at all: the types are declared up front.
#[test]
fn a_recording_declares_the_javascript_types_up_front() {
    let recording = Recording::start(
        "types",
        json!({
            "formatVersion": 1,
            "paths": ["/src/main.js"],
            "functions": [],
            "sites": [{"kind": "step", "pathIndex": 0, "line": 1, "col": 0}]
        }),
    );
    recording.append(Batch::new().step(0, &[]));
    assert_eq!(recording.finish().types(), javascript_types());
}

/// A manifest with one two-parameter function in the second file and a call
/// site in the first.
fn caller_and_callee() -> Value {
    json!({
        "formatVersion": 1,
        "paths": ["/src/main.js", "/src/lib.js"],
        "functions": [
            {"name": "helper", "pathIndex": 1, "line": 2, "col": 4, "params": ["a", "b"]},
            {"name": "unused", "pathIndex": 0, "line": 7, "col": 0, "params": []}
        ],
        "sites": [
            {"kind": "step", "pathIndex": 0, "line": 3, "col": 0},
            {"kind": "step", "pathIndex": 1, "line": 3, "col": 2}
        ],
        "lineLengths": {
            "/src/main.js": [10, 20, 30, 40, 50, 60, 70],
            "/src/lib.js": [5, 15, 25, 35, 45]
        }
    })
}

/// A call is entered on its function's definition line and column, so even
/// a leaf call -- one that runs no instrumented statement -- is anchored
/// there; its arguments are recorded under the manifest's parameter names,
/// an argument past them under the instrumenter's positional placeholder,
/// and its return value as returned.
#[test]
fn a_call_enters_at_its_definition_with_named_arguments_and_its_return_value() {
    let recording = Recording::start("call", caller_and_callee());
    recording.append(
        Batch::new()
            .step(0, &[])
            .enter(
                0,
                &[
                    encoded("Int", json!(1)),
                    encoded("String", json!("two")),
                    encoded("Bool", json!(true)),
                ],
            )
            .ret(0, Some(encoded("String", json!("done")))),
    );
    let trace = recording.finish();

    assert_eq!(
        trace.positions()[0],
        position("/src/main.js", 3, 1),
        "the recording opens at its first step's line",
    );
    let calls = trace.calls();
    assert_eq!(calls.len(), 1, "one call: {calls:?}");
    let call = &calls[0];
    assert_eq!(call.function, "helper");
    assert_eq!(
        call.args,
        vec![
            ("a".to_string(), "Int(1)".to_string()),
            ("b".to_string(), "String(\"two\")".to_string()),
            ("_param2".to_string(), "Bool(true)".to_string()),
        ],
    );
    assert_eq!(call.returned, "String(\"done\")");
    assert_eq!(
        trace.position_of(call.entry_step),
        position("/src/lib.js", 2, 5),
        "the call is entered at `helper`'s definition (line 2, byte offset 4)",
    );
}

/// The function table starts with the writer's `<toplevel>` and holds every
/// function the manifest declares, once, where it is declared -- whether or
/// not the program called it.
#[test]
fn the_function_table_holds_every_manifest_function_at_its_declaration() {
    let recording = Recording::start("functions", caller_and_callee());
    recording.append(
        Batch::new()
            .step(0, &[])
            .enter(0, &[])
            .step(1, &[])
            .ret(0, None),
    );
    let trace = recording.finish();

    let functions = trace.functions();
    assert_eq!(
        functions.first().map(|f| f.0.as_str()),
        Some("<toplevel>"),
        "{functions:?}"
    );
    assert_eq!(
        functions[1..].to_vec(),
        vec![
            ("helper".to_string(), "/src/lib.js".to_string(), 2),
            ("unused".to_string(), "/src/main.js".to_string(), 7),
        ],
    );
    let calls = trace.calls();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert_eq!(calls[0].function, "helper");
    assert_eq!(calls[0].returned, "void", "no return value was captured");
}

/// An assignment records the assigned value under its target, at the step
/// current when it ran, and an assignment record naming the target and
/// where the value came from, as the manifest's write site describes it.
/// A step site reported as an assignment records nothing.
#[test]
fn an_assignment_records_its_value_and_where_the_value_came_from() {
    let recording = Recording::start(
        "assignments",
        json!({
            "formatVersion": 1,
            "paths": ["/src/main.js"],
            "functions": [],
            "sites": [
                {"kind": "step", "pathIndex": 0, "line": 1, "col": 0, "vars": ["a", "obj", "arr"]},
                {"kind": "write", "pathIndex": 0, "line": 2, "col": 0, "target": "b",
                 "rvalueKind": "Simple", "rvalueSource": "a"},
                {"kind": "write", "pathIndex": 0, "line": 3, "col": 0, "target": "c",
                 "rvalueKind": "FieldAccess", "rvalueSource": "obj", "rvalueField": "size"},
                {"kind": "write", "pathIndex": 0, "line": 4, "col": 0, "target": "d",
                 "rvalueKind": "IndexAccess", "rvalueSource": "arr", "rvalueIndex": 2},
                {"kind": "write", "pathIndex": 0, "line": 5, "col": 0, "target": "e",
                 "rvalueKind": "Literal"},
                {"kind": "write", "pathIndex": 0, "line": 6, "col": 0, "target": "f",
                 "rvalueSource": "a"},
                {"kind": "write", "pathIndex": 0, "line": 7, "col": 0, "target": "g",
                 "rvalueKind": "FunctionReturn"}
            ]
        }),
    );
    recording.append(
        Batch::new()
            .step(
                0,
                &[
                    encoded("Int", json!(1)),
                    encoded("Struct", json!({"fields": []})),
                    encoded("Seq", json!([])),
                ],
            )
            .assign(1, encoded("Int", json!(1)))
            .assign(2, encoded("Int", json!(3)))
            .assign(3, encoded("Int", json!(7)))
            .assign(4, encoded("String", json!("text")))
            .assign(5, encoded("Int", json!(2)))
            .assign(6, encoded("Bool", json!(true)))
            .assign(0, encoded("Int", json!(99))),
    );
    let trace = recording.finish();

    assert_eq!(
        trace.assignments(),
        vec![
            (
                "b".to_string(),
                "Value".to_string(),
                "Simple(a)".to_string()
            ),
            (
                "c".to_string(),
                "Value".to_string(),
                "FieldAccess(obj.size)".to_string()
            ),
            (
                "d".to_string(),
                "Value".to_string(),
                "IndexAccess(arr[2])".to_string()
            ),
            ("e".to_string(), "Value".to_string(), "Literal".to_string()),
            // No kind: the value is a compound of its sources.
            (
                "f".to_string(),
                "Value".to_string(),
                "Compound([a])".to_string()
            ),
            // The call whose result this is cannot be named: see
            // `assignment_rvalue_from_site`.
            (
                "g".to_string(),
                "Value".to_string(),
                "Compound([])".to_string()
            ),
        ],
    );
    assert_eq!(
        trace.values_at(1),
        vec![
            named("a", "number", "Int(1)"),
            named("obj", "object", "Raw(\"{...}\")"),
            named("arr", "array", "Raw(\"[...]\")"),
            named("b", "number", "Int(1)"),
            named("c", "number", "Int(3)"),
            named("d", "number", "Int(7)"),
            named("e", "string", "String(\"text\")"),
            named("f", "number", "Int(2)"),
            named("g", "boolean", "Bool(true)"),
        ],
    );
}

/// A function is recorded by its name, as the `function` type the recording
/// declares: the runtime tags it `FunctionKind` (`encodeValue()` in
/// `packages/runtime/src/runtime.ts`), the trace-format kind of a function.
/// It is text, like a value the addon does not model, yet it keeps its own
/// type wherever a value is recorded -- as a step's local, an assigned value,
/// a call's argument and its return value -- while a `raw` value beside it
/// stays `raw`.
#[test]
fn a_function_value_is_recorded_as_the_declared_function_type() {
    let recording = Recording::start(
        "function-values",
        json!({
            "formatVersion": 1,
            "paths": ["/src/main.js"],
            "functions": [
                {"name": "subscribe", "pathIndex": 0, "line": 4, "col": 0, "params": ["listener"]}
            ],
            "sites": [
                {"kind": "step", "pathIndex": 0, "line": 1, "col": 0, "vars": ["callback", "label"]},
                {"kind": "write", "pathIndex": 0, "line": 2, "col": 0, "target": "handler",
                 "rvalueKind": "Simple", "rvalueSource": "callback"}
            ]
        }),
    );
    recording.append(
        Batch::new()
            .step(
                0,
                &[
                    encoded("FunctionKind", json!("onReady")),
                    encoded("Raw", json!("Symbol(ready)")),
                ],
            )
            .assign(1, encoded("FunctionKind", json!("onReady")))
            .enter(0, &[encoded("FunctionKind", json!("onReady"))])
            .ret(0, Some(encoded("FunctionKind", json!("anonymous")))),
    );
    let trace = recording.finish();

    assert_eq!(
        trace.values_at(1),
        vec![
            named("callback", "function", "Raw(\"onReady\")"),
            named("label", "raw", "Raw(\"Symbol(ready)\")"),
            named("handler", "function", "Raw(\"onReady\")"),
        ],
        "a step's locals, then the value assigned at that step",
    );
    let calls = trace.calls();
    assert_eq!(calls.len(), 1, "one call: {calls:?}");
    let call = &calls[0];
    assert_eq!(
        trace.values_at(call.entry_step),
        vec![named("listener", "function", "Raw(\"onReady\")")],
        "the argument, as a variable of the call's first step",
    );
    assert_eq!(
        (call.args.clone(), call.arg_types.clone()),
        (
            vec![("listener".to_string(), "Raw(\"onReady\")".to_string())],
            vec!["function".to_string()],
        ),
        "the argument, as the call records it",
    );
    assert_eq!(
        (call.returned.as_str(), call.returned_type.as_str()),
        ("Raw(\"anonymous\")", "function"),
        "the return value",
    );
    assert_eq!(
        trace.types(),
        javascript_types(),
        "a function's type is the declared one, not one of its own",
    );
}

/// A value the runtime did not encode -- one past its event's node budget,
/// which the runtime sends as `Raw "[budget]"` tagged `NonExpanded` -- is
/// recorded as that text under a `NonExpanded` type wherever a value is
/// recorded: a step's local, an assigned value, a call's argument and its
/// return value. The type is registered when the first such value is
/// recorded, so a recording that stays within its budgets declares the same
/// types as before (`a_recording_declares_the_javascript_types_up_front`).
/// The type follows the tag, not the text: a `raw` value that reads
/// `[budget]` stays `raw`.
#[test]
fn a_value_past_the_budget_is_recorded_as_the_non_expanded_type() {
    let recording = Recording::start(
        "budget-values",
        json!({
            "formatVersion": 1,
            "paths": ["/src/main.js"],
            "functions": [
                {"name": "consume", "pathIndex": 0, "line": 4, "col": 0, "params": ["first", "rest"]}
            ],
            "sites": [
                {"kind": "step", "pathIndex": 0, "line": 1, "col": 0, "vars": ["kept", "dropped", "text"]},
                {"kind": "write", "pathIndex": 0, "line": 2, "col": 0, "target": "copy",
                 "rvalueKind": "Simple", "rvalueSource": "dropped"}
            ]
        }),
    );
    let budget = || encoded("NonExpanded", json!("[budget]"));
    recording.append(
        Batch::new()
            .step(
                0,
                &[
                    encoded("Int", json!(1)),
                    budget(),
                    encoded("Raw", json!("[budget]")),
                ],
            )
            .assign(1, budget())
            .enter(0, &[encoded("Int", json!(2)), budget()])
            .ret(0, Some(budget())),
    );
    let trace = recording.finish();

    assert_eq!(
        trace.values_at(1),
        vec![
            named("kept", "number", "Int(1)"),
            named("dropped", "non-expanded", "Raw(\"[budget]\")"),
            named("text", "raw", "Raw(\"[budget]\")"),
            named("copy", "non-expanded", "Raw(\"[budget]\")"),
        ],
        "a step's locals, then the value assigned at that step",
    );
    let calls = trace.calls();
    assert_eq!(calls.len(), 1, "one call: {calls:?}");
    let call = &calls[0];
    assert_eq!(
        (call.args.clone(), call.arg_types.clone()),
        (
            vec![
                ("first".to_string(), "Int(2)".to_string()),
                ("rest".to_string(), "Raw(\"[budget]\")".to_string()),
            ],
            vec!["number".to_string(), "non-expanded".to_string()],
        ),
        "the arguments, as the call records them",
    );
    assert_eq!(
        (call.returned.as_str(), call.returned_type.as_str()),
        ("Raw(\"[budget]\")", "non-expanded"),
        "the return value",
    );
    let mut types = javascript_types();
    types.push(("NonExpanded".to_string(), "non-expanded".to_string()));
    types.sort();
    assert_eq!(
        trace.types(),
        types,
        "the declared types and, once, the non-expanded one",
    );
}

/// A call to a function id the manifest does not declare, and a step at a
/// site whose file the manifest does not list, are recorded at
/// `<unknown>`, which is registered once, after the manifest's files.
#[test]
fn calls_and_steps_the_manifest_cannot_place_are_recorded_at_unknown() {
    let recording = Recording::start(
        "unknown",
        json!({
            "formatVersion": 1,
            "paths": ["/src/main.js", "/src/lib.js"],
            "functions": [
                {"name": "helper", "pathIndex": 1, "line": 2, "col": 0, "params": []}
            ],
            "sites": [
                {"kind": "step", "pathIndex": 0, "line": 1, "col": 0},
                {"kind": "step", "pathIndex": 2, "line": 4, "col": 0}
            ]
        }),
    );
    recording.append(
        Batch::new()
            .enter(9, &[])
            .step(0, &[])
            .step(1, &[])
            .ret(9, None),
    );
    let trace = recording.finish();

    assert_eq!(
        trace.paths(),
        vec!["/src/main.js", "/src/lib.js", "<unknown>"],
        "`<unknown>` follows the manifest's files, and no other path appears",
    );
    let calls = trace.calls();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert_eq!(calls[0].function, "<unknown>");
    let lines: Vec<(String, u64)> = trace
        .positions()
        .into_iter()
        .map(|(path, line, _)| (path, line))
        .collect();
    assert!(
        lines.ends_with(&[
            ("/src/main.js".to_string(), 1),
            ("<unknown>".to_string(), 4),
        ]),
        "{lines:?}",
    );
}

/// A file index one past the manifest's last file is not a file of the
/// manifest either: a step there, or a function declared there, is
/// recorded at `<unknown>`, after the manifest's files.
#[test]
fn a_file_index_just_past_the_manifest_is_recorded_at_unknown() {
    let step_there = Recording::start(
        "unknown-step",
        json!({
            "formatVersion": 1,
            "paths": ["/src/main.js"],
            "functions": [],
            "sites": [
                {"kind": "step", "pathIndex": 0, "line": 1, "col": 0},
                {"kind": "step", "pathIndex": 1, "line": 2, "col": 0}
            ]
        }),
    );
    step_there.append(Batch::new().step(0, &[]).step(1, &[]));
    let trace = step_there.finish();
    assert_eq!(trace.paths(), vec!["/src/main.js", "<unknown>"]);
    assert_eq!(
        trace
            .positions()
            .last()
            .map(|(path, line, _)| (path.clone(), *line)),
        Some(("<unknown>".to_string(), 2)),
    );

    let declared_there = Recording::start(
        "unknown-function",
        json!({
            "formatVersion": 1,
            "paths": ["/src/main.js"],
            "functions": [
                {"name": "ghost", "pathIndex": 1, "line": 5, "col": 0, "params": []}
            ],
            "sites": [{"kind": "step", "pathIndex": 0, "line": 1, "col": 0}]
        }),
    );
    declared_there.append(Batch::new().step(0, &[]));
    let trace = declared_there.finish();
    assert_eq!(trace.paths(), vec!["/src/main.js", "<unknown>"]);
    assert!(
        trace
            .functions()
            .contains(&("ghost".to_string(), "<unknown>".to_string(), 5)),
        "{:?}",
        trace.functions(),
    );
}
