//! Google's device authorization flow («TVs y dispositivos de entrada
//! limitada»): the app asks Google for a short code, the user types it at
//! google.com/device in any browser (the phone's own, or another device), and
//! the app polls until Google hands over the tokens.
//!
//! It needs no redirect, which is the whole point: the same client works on
//! Windows, macOS, Android, iPhone and iPad, so every device signs in to the
//! same Google Cloud project and sees the same `drive.file` files.

use std::time::Duration;

use serde::Deserialize;

use super::{client_config, DRIVE_SCOPE, TOKEN_ENDPOINT};
use crate::oauth::TokenResponse;
use crate::token::{now_unix, StoredToken};
use crate::CloudError;

/// Where a device sign-in starts.
pub const DEVICE_CODE_ENDPOINT: &str = "https://oauth2.googleapis.com/device/code";

const GRANT_TYPE: &str = "urn:ietf:params:oauth:grant-type:device_code";

/// What Google answers when a device sign-in starts.
#[derive(Debug, Clone, Deserialize)]
pub struct DeviceCode {
    pub device_code: String,
    /// What the user types, e.g. `ABCD-EFGH`.
    pub user_code: String,
    /// Where they type it (Google sends `verification_url`; RFC 8628 calls it
    /// `verification_uri`).
    #[serde(alias = "verification_uri")]
    pub verification_url: String,
    pub expires_in: u64,
    #[serde(default = "default_interval")]
    pub interval: u64,
}

fn default_interval() -> u64 {
    5
}

/// One answer of the polling loop.
#[derive(Debug, PartialEq, Eq)]
pub enum PollAnswer {
    /// Not approved yet: ask again after `interval`.
    Pending,
    /// Asked too often: wait longer.
    SlowDown,
    /// The user said no, or the code expired.
    Failed(String),
}

/// Classify an error body from the token endpoint.
pub fn classify_error(body: &str) -> PollAnswer {
    #[derive(Deserialize)]
    struct ErrorBody {
        error: String,
    }
    match serde_json::from_str::<ErrorBody>(body).map(|e| e.error) {
        Ok(code) if code == "authorization_pending" => PollAnswer::Pending,
        Ok(code) if code == "slow_down" => PollAnswer::SlowDown,
        Ok(code) if code == "access_denied" => {
            PollAnswer::Failed("se rechazó el acceso en Google".to_string())
        }
        Ok(code) if code == "expired_token" => {
            PollAnswer::Failed("el código caducó; vuelve a intentarlo".to_string())
        }
        Ok(code) => PollAnswer::Failed(format!("Google respondió: {code}")),
        Err(_) => PollAnswer::Failed(format!("Google respondió: {body}")),
    }
}

/// The form that starts a device sign-in.
pub fn start_form() -> Vec<(&'static str, String)> {
    vec![
        ("client_id", client_config::client_id()),
        ("scope", DRIVE_SCOPE.to_string()),
    ]
}

/// The form of each poll.
pub fn poll_form(device_code: &str) -> Vec<(&'static str, String)> {
    let mut form = vec![
        ("client_id", client_config::client_id()),
        ("device_code", device_code.to_string()),
        ("grant_type", GRANT_TYPE.to_string()),
    ];
    if let Some(secret) = client_config::client_secret() {
        form.push(("client_secret", secret));
    }
    form
}

fn http() -> Result<reqwest::Client, CloudError> {
    reqwest::Client::builder()
        .build()
        .map_err(|e| CloudError::Network(e.to_string()))
}

/// Ask Google for a code to show the user.
pub async fn start() -> Result<DeviceCode, CloudError> {
    let response = http()?
        .post(DEVICE_CODE_ENDPOINT)
        .form(&start_form())
        .send()
        .await
        .map_err(|e| CloudError::Network(e.to_string()))?;
    if !response.status().is_success() {
        let status = response.status().as_u16();
        let body = response.text().await.unwrap_or_default();
        return Err(CloudError::Provider {
            provider: "Google Drive",
            status,
            body,
        });
    }
    response
        .json()
        .await
        .map_err(|e| CloudError::Network(e.to_string()))
}

/// Poll until the user approves (or refuses, or the code expires).
/// `cancelled` is checked between polls.
pub async fn wait_for_approval(
    code: &DeviceCode,
    cancelled: impl Fn() -> bool,
) -> Result<StoredToken, CloudError> {
    let http = http()?;
    let deadline = now_unix() + code.expires_in;
    let mut interval = code.interval.max(1);
    loop {
        tokio::time::sleep(Duration::from_secs(interval)).await;
        if cancelled() {
            return Err(CloudError::Network("inicio de sesión cancelado".to_string()));
        }
        if now_unix() > deadline {
            return Err(CloudError::Network(
                "el código caducó; vuelve a intentarlo".to_string(),
            ));
        }
        let response = match http
            .post(TOKEN_ENDPOINT)
            .form(&poll_form(&code.device_code))
            .send()
            .await
        {
            Ok(response) => response,
            // A dropped connection on a phone is not a refusal: try again.
            Err(_) => continue,
        };
        if response.status().is_success() {
            let parsed: TokenResponse = response
                .json()
                .await
                .map_err(|e| CloudError::Network(e.to_string()))?;
            return StoredToken::from_response(&parsed, now_unix());
        }
        let body = response.text().await.unwrap_or_default();
        match classify_error(&body) {
            PollAnswer::Pending => {}
            PollAnswer::SlowDown => interval += 5,
            PollAnswer::Failed(reason) => return Err(CloudError::Network(reason)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn google_device_code_answer_parses() {
        let code: DeviceCode = serde_json::from_str(
            r#"{"device_code":"dc","user_code":"ABCD-EFGH","expires_in":1800,"interval":5,"verification_url":"https://www.google.com/device"}"#,
        )
        .unwrap();
        assert_eq!(code.user_code, "ABCD-EFGH");
        assert_eq!(code.verification_url, "https://www.google.com/device");
        let rfc: DeviceCode = serde_json::from_str(
            r#"{"device_code":"dc","user_code":"X","expires_in":10,"verification_uri":"https://g/d"}"#,
        )
        .unwrap();
        assert_eq!(rfc.verification_url, "https://g/d");
        assert_eq!(rfc.interval, 5);
    }

    #[test]
    fn poll_errors_are_classified() {
        assert_eq!(classify_error(r#"{"error":"authorization_pending"}"#), PollAnswer::Pending);
        assert_eq!(classify_error(r#"{"error":"slow_down"}"#), PollAnswer::SlowDown);
        assert!(matches!(classify_error(r#"{"error":"access_denied"}"#), PollAnswer::Failed(_)));
        assert!(matches!(classify_error("oops"), PollAnswer::Failed(_)));
    }

    #[test]
    fn poll_form_is_a_device_code_grant() {
        let form: std::collections::HashMap<_, _> = poll_form("dc").into_iter().collect();
        assert_eq!(form["grant_type"], GRANT_TYPE);
        assert_eq!(form["device_code"], "dc");
        let start: std::collections::HashMap<_, _> = start_form().into_iter().collect();
        assert_eq!(start["scope"], DRIVE_SCOPE);
    }
}
