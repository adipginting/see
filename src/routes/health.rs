use axum::extract::State;
use axum::http::StatusCode;

use crate::state::AppState;

/// Liveness: is the process up?
pub async fn healthz() -> StatusCode {
    StatusCode::OK
}

/// Readiness: can we serve traffic (database reachable)?
pub async fn readyz(State(state): State<AppState>) -> StatusCode {
    match crate::db::ping(&state.db).await {
        Ok(()) => StatusCode::OK,
        Err(e) => {
            tracing::warn!(error = %e, "readiness check failed");
            StatusCode::SERVICE_UNAVAILABLE
        }
    }
}
