use uuid::Uuid;

/// Application-generated UUIDv7: time-sortable and independent of the Postgres
/// version (portable across DB providers).
pub fn new_id() -> Uuid {
    Uuid::now_v7()
}
