//! Device-only OpenAI-compatible Custom transport. No redirect, cookies or request logs.
use reqwest::{redirect::Policy, Client, Url};
use std::{collections::HashMap, sync::{LazyLock, Mutex}, time::Duration};
use tokio::sync::oneshot;

static ACTIVE: LazyLock<Mutex<HashMap<String, oneshot::Sender<()>>>> = LazyLock::new(Default::default);

#[derive(serde::Serialize)]
pub struct Reply {
    status: u16,
    body: String,
}

#[cfg_attr(feature = "tauri", tauri::command)]
pub fn ai_cancel(id: String) {
    if let Ok(mut active) = ACTIVE.lock() {
        if let Some(sender) = active.remove(&id) { let _ = sender.send(()); }
    }
}

#[cfg_attr(feature = "tauri", tauri::command)]
pub async fn ai_request(id: String, url: String, key: String, body: Option<String>) -> Result<Reply, &'static str> {
    let url = Url::parse(&url).map_err(|_| "url")?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    let suffix = if body.is_some() { "/chat/completions" } else { "/models" };
    if !(url.scheme() == "https" || (url.scheme() == "http" && local))
        || !url.username().is_empty() || url.password().is_some() || url.query().is_some()
        || url.fragment().is_some() || !url.path().ends_with(suffix) || key.is_empty() {
        return Err("url");
    }
    let (send, cancel) = oneshot::channel();
    {
        let mut active = ACTIVE.lock().map_err(|_| "busy")?;
        if active.contains_key(&id) { return Err("busy"); }
        active.insert(id.clone(), send);
    }
    let result = tokio::select! {
        _ = cancel => Err("cancelled"),
        result = exchange(url, key, body) => result,
    };
    ai_cancel(id);
    result
}

fn network_error(error: reqwest::Error) -> &'static str {
    if error.is_timeout() { "timeout" } else { "network" }
}

async fn exchange(url: Url, key: String, body: Option<String>) -> Result<Reply, &'static str> {
    let client = Client::builder().redirect(Policy::none()).no_proxy()
        .timeout(Duration::from_secs(if body.is_some() { 180 } else { 10 }))
        .build().map_err(network_error)?;
    let (request, limit) = match body {
        Some(json) => (client.post(url).header("content-type", "application/json").body(json), 1 << 20),
        None => (client.get(url), 4 << 20),
    };
    let mut response = request.bearer_auth(key).header("accept", "application/json").send().await.map_err(network_error)?;
    let status = response.status().as_u16();
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(network_error)? {
        if bytes.len() + chunk.len() > limit { return Err("size"); }
        bytes.extend_from_slice(&chunk);
    }
    Ok(Reply { status, body: String::from_utf8(bytes).map_err(|_| "size")? })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io::{Read, Write}, net::TcpListener};

    #[tokio::test(flavor = "current_thread")]
    async fn custom_transport() {
        for url in ["http://example.org/models", "https://user@example.org/models", "https://example.org/other", "https://example.org/models?q=1"] {
            assert_eq!(ai_request("invalid".into(), url.into(), "test".into(), None).await.err(), Some("url"));
        }
        for (path, body, status) in [("models", None, 302), ("chat/completions", Some("{}".into()), 200)] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}/v1/{path}", listener.local_addr().unwrap());
            let server = std::thread::spawn(move || {
                let (mut socket, _) = listener.accept().unwrap();
                let mut bytes = Vec::new();
                while !bytes.ends_with(b"\r\n\r\n") {
                    let mut byte = [0];
                    socket.read_exact(&mut byte).unwrap();
                    bytes.push(byte[0]);
                }
                let headers = String::from_utf8(bytes).unwrap().to_lowercase();
                assert!(headers.contains("authorization: bearer test"));
                if status == 200 {
                    assert!(headers.starts_with("post /v1/chat/completions "));
                    let mut json = [0; 2];
                    socket.read_exact(&mut json).unwrap();
                    assert_eq!(&json, b"{}");
                } else { assert!(headers.starts_with("get /v1/models ")); }
                write!(socket, "HTTP/1.1 {status} Test\r\nLocation: /other\r\nContent-Length: 2\r\n\r\n{{}}").unwrap();
            });
            let reply = ai_request(path.into(), url, "test".into(), body).await.unwrap();
            assert_eq!(reply.status, status);
            server.join().unwrap();
        }
    }
}
