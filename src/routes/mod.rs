pub mod admin;
pub mod auth;
pub mod boards;
pub mod health;
pub mod media;
pub mod photos;
pub mod share;
pub mod users;

use axum::routing::{get, post};
use axum::Router;
use tower_http::limit::RequestBodyLimitLayer;
use tower_http::trace::TraceLayer;

use crate::state::AppState;

/// Uploads are capped at 25 MB + multipart overhead, enforced before decode.
const MAX_UPLOAD_BYTES: usize = 26 * 1024 * 1024;

pub fn router(state: AppState) -> Router {
    let api = Router::new()
        .route("/me", get(auth::me).patch(users::update_me))
        .route("/me/password", post(users::change_password))
        .route("/users/{id}", get(users::get_user))
        .route("/auth/login", post(auth::login))
        .route("/auth/logout", post(auth::logout))
        .route("/auth/accept-invite", post(auth::accept_invite))
        .route("/admin/invites", post(admin::create_invite))
        .route("/photos", get(photos::feed).post(photos::upload))
        .route("/photos/{id}", get(photos::detail).delete(photos::delete))
        .route("/boards", get(boards::list).post(boards::create))
        .route(
            "/boards/{id}",
            get(boards::detail).patch(boards::update).delete(boards::delete),
        )
        .route("/boards/{id}/photos", post(boards::add_photo))
        .route(
            "/boards/{id}/photos/{photo_id}",
            axum::routing::delete(boards::remove_photo),
        )
        .route("/share-links", post(share::create))
        .route("/share/{token}", get(share::view));

    Router::new()
        .route("/healthz", get(health::healthz))
        .route("/readyz", get(health::readyz))
        .route("/media/{aa}/{sha}", get(media::original))
        .route("/media/{aa}/{sha}/{file}", get(media::derivative))
        .route("/s/{token}/{aa}/{sha}/{file}", get(share::media))
        .nest("/api", api)
        .layer(RequestBodyLimitLayer::new(MAX_UPLOAD_BYTES))
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}
