//! Two reads of one HTTP response body at the same time (MRK-149).
//!
//! A page reload aborts the IPC request in flight, and Tauri's script answers
//! an aborted request by sending the same command again. So a reload during a
//! download makes `tauri-plugin-http` run two `fetch_read_body` for the same
//! response. Up to 2.9 both changed the response at once, which freed the same
//! blocks twice and aborted the app later, in an unrelated `malloc`.
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use tauri::ipc::{CallbackFn, InvokeBody, InvokeError, InvokeResponse, InvokeResponseBody};
use tauri::test::{MockRuntime, INVOKE_KEY};
use tauri::webview::InvokeRequest;
use tauri::{Manager, WebviewWindow};

const DEADLINE: Duration = Duration::from_secs(10);

type Answer = Result<InvokeResponseBody, serde_json::Value>;

/// Send a command without waiting for it, as the page does.
fn send(
    webview: &WebviewWindow<MockRuntime>,
    cmd: &str,
    body: InvokeBody,
    client_config: Option<String>,
) -> mpsc::Receiver<Answer> {
    let mut headers = tauri::http::HeaderMap::new();
    if let Some(config) = client_config {
        headers.insert("client-config", config.parse().unwrap());
    }
    let (tx, rx) = mpsc::channel();
    let origin = if cfg!(windows) {
        "http://tauri.localhost"
    } else {
        "tauri://localhost"
    };
    webview.as_ref().clone().on_message(
        InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: origin.parse().unwrap(),
            body,
            headers,
            invoke_key: INVOKE_KEY.to_string(),
        },
        Box::new(move |_webview, _cmd, response, _callback, _error| {
            let _ = tx.send(match response {
                InvokeResponse::Ok(body) => Ok(body),
                InvokeResponse::Err(InvokeError(error)) => Err(error),
            });
        }),
    );
    rx
}

fn answer(rx: &mpsc::Receiver<Answer>, what: &str) -> InvokeResponseBody {
    rx.recv_timeout(DEADLINE)
        .unwrap_or_else(|_| panic!("{what}: no answer"))
        .unwrap_or_else(|error| panic!("{what}: {error}"))
}

fn json(body: InvokeResponseBody) -> serde_json::Value {
    body.deserialize().unwrap()
}

/// The bytes of one read, or `None` at the end of the body (last byte 1).
fn chunk(body: InvokeResponseBody) -> Option<Vec<u8>> {
    let InvokeResponseBody::Raw(mut bytes) = body else {
        panic!("a read answers with raw bytes");
    };
    match bytes.pop() {
        Some(0) => Some(bytes),
        Some(1) => None,
        other => panic!("unknown end marker {other:?}"),
    }
}

/// A server that answers one request with `parts`, each one sent when told to.
fn serve(parts: Vec<Vec<u8>>) -> (u16, mpsc::Sender<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let (go, wait) = mpsc::channel::<()>();
    std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut request = Vec::new();
        let mut byte = [0];
        while !request.ends_with(b"\r\n\r\n") && stream.read(&mut byte).unwrap() == 1 {
            request.push(byte[0]);
        }
        let length: usize = parts.iter().map(Vec::len).sum();
        write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Length: {length}\r\n\r\n"
        )
        .unwrap();
        for part in parts {
            if wait.recv().is_err() {
                return;
            }
            stream.write_all(&part).unwrap();
        }
        // Keep the connection until the test ends.
        let _ = wait.recv();
    });
    (port, go)
}

#[test]
fn a_repeated_body_read_gets_its_own_bytes() {
    let (port, go) = serve(vec![vec![b'a'; 1000], vec![b'b'; 1000]]);
    let app = tauri::test::mock_builder()
        .plugin(tauri_plugin_http::init())
        .build(crate::tauri_context())
        .unwrap();
    app.add_capability(
        serde_json::json!({
            "identifier": "body-reads",
            "windows": ["main"],
            "permissions": [{
                "identifier": "http:default",
                "allow": [{ "url": "http://127.0.0.1:*" }],
            }],
        })
        .to_string(),
    )
    .unwrap();
    let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();

    let config = serde_json::json!({
        "method": "GET",
        "url": format!("http://127.0.0.1:{port}/"),
        "headers": [],
    });
    let config = percent_encoding::utf8_percent_encode(
        &config.to_string(),
        percent_encoding::NON_ALPHANUMERIC,
    )
    .to_string();
    let request = json(answer(
        &send(
            &webview,
            "plugin:http|fetch",
            InvokeBody::Raw(vec![]),
            Some(config),
        ),
        "fetch",
    ));
    let response = json(answer(
        &send(
            &webview,
            "plugin:http|fetch_send",
            InvokeBody::Json(serde_json::json!({ "rid": request })),
            None,
        ),
        "fetch_send",
    ));
    let rid = response["rid"].as_u64().unwrap() as tauri::ResourceId;
    let read = || {
        send(
            &webview,
            "plugin:http|fetch_read_body",
            InvokeBody::Json(serde_json::json!({ "rid": rid })),
            None,
        )
    };

    // The read of the page and the copy Tauri sends when the reload aborts it.
    // Each one holds the response while it waits for bytes.
    let reads = [read(), read()];
    let resource = webview.resources_table().get_any(rid).unwrap();
    let started = Instant::now();
    while Arc::strong_count(&resource) < 4 {
        assert!(started.elapsed() < DEADLINE, "the two reads never started");
        std::thread::sleep(Duration::from_millis(5));
    }
    // Holding it is a step before waiting for bytes; both are idle after this.
    std::thread::sleep(Duration::from_millis(200));
    drop(resource);

    let mut got = Vec::new();
    go.send(()).unwrap();
    // Which read comes first is not defined, only that both get an answer.
    let first = (0..)
        .find_map(|i| {
            assert!(started.elapsed() < DEADLINE, "no read got the first bytes");
            std::thread::sleep(Duration::from_millis(5));
            reads[i % 2].try_recv().ok().map(|a| (i % 2, a))
        })
        .unwrap();
    got.extend(chunk(first.1.unwrap()).expect("bytes, not the end"));
    go.send(()).unwrap();
    got.extend(chunk(answer(&reads[1 - first.0], "the other read")).unwrap_or_default());
    while let Some(bytes) = chunk(answer(&read(), "a later read")) {
        got.extend(bytes);
    }

    let expected = [vec![b'a'; 1000], vec![b'b'; 1000]].concat();
    assert!(got == expected, "{} bytes, not the body once", got.len());
}
