//! Storage is disk-first, with optional asynchronous replication to S3-compatible
//! object storage (Cloudflare R2). The `object_store` crate gives us both backends
//! behind one trait, so there is no bespoke abstraction to maintain.
//!
//! Read path  : always the local disk (fast, and the point of being disk-first).
//! Write path : `put_primary` on upload; the worker calls `replicate` afterwards.
//! Restore    : `get_replica` pulls originals back when rebuilding.

use std::sync::Arc;

use bytes::Bytes;
use object_store::aws::AmazonS3Builder;
use object_store::local::LocalFileSystem;
use object_store::path::Path as ObjectPath;
use object_store::{ObjectStore, ObjectStoreExt, PutPayload};

use crate::config::R2Config;

/// Content-addressed key for the untouched original.
pub fn original_key(sha_hex: &str) -> String {
    format!("blobs/{}/{}/original", &sha_hex[..2], sha_hex)
}

/// Content-addressed key for a derived variant.
pub fn derivative_key(sha_hex: &str, variant: &str) -> String {
    format!("blobs/{}/{}/{}.webp", &sha_hex[..2], sha_hex, variant)
}

pub struct Storage {
    primary: Arc<dyn ObjectStore>,
    replica: Option<Arc<dyn ObjectStore>>,
}

impl Storage {
    pub fn new(media_root: &str, r2: Option<&R2Config>) -> anyhow::Result<Self> {
        std::fs::create_dir_all(media_root)?;
        let primary: Arc<dyn ObjectStore> =
            Arc::new(LocalFileSystem::new_with_prefix(media_root)?);

        let replica: Option<Arc<dyn ObjectStore>> = match r2 {
            Some(cfg) => {
                let store = AmazonS3Builder::new()
                    .with_bucket_name(&cfg.bucket)
                    .with_endpoint(&cfg.endpoint)
                    .with_region("auto")
                    .with_access_key_id(&cfg.access_key_id)
                    .with_secret_access_key(&cfg.secret_access_key)
                    .build()?;
                Some(Arc::new(store))
            }
            None => None,
        };

        Ok(Self { primary, replica })
    }

    pub fn replica_enabled(&self) -> bool {
        self.replica.is_some()
    }

    pub async fn put_primary(&self, key: &str, bytes: Bytes) -> anyhow::Result<()> {
        self.primary
            .put(&ObjectPath::from(key), PutPayload::from_bytes(bytes))
            .await?;
        Ok(())
    }

    pub async fn replicate(&self, key: &str, bytes: Bytes) -> anyhow::Result<()> {
        if let Some(replica) = &self.replica {
            replica
                .put(&ObjectPath::from(key), PutPayload::from_bytes(bytes))
                .await?;
        }
        Ok(())
    }

    pub async fn get_primary(&self, key: &str) -> anyhow::Result<Bytes> {
        Ok(self
            .primary
            .get(&ObjectPath::from(key))
            .await?
            .bytes()
            .await?)
    }

    pub async fn get_replica(&self, key: &str) -> anyhow::Result<Bytes> {
        let replica = self
            .replica
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("replication is not configured"))?;
        Ok(replica.get(&ObjectPath::from(key)).await?.bytes().await?)
    }

    pub async fn exists_primary(&self, key: &str) -> bool {
        self.primary.head(&ObjectPath::from(key)).await.is_ok()
    }

    pub async fn delete_primary(&self, key: &str) -> anyhow::Result<()> {
        self.primary.delete(&ObjectPath::from(key)).await?;
        Ok(())
    }

    pub async fn delete_replica(&self, key: &str) -> anyhow::Result<()> {
        if let Some(replica) = &self.replica {
            // Tolerate "not found" during GC.
            match replica.delete(&ObjectPath::from(key)).await {
                Ok(()) => {}
                Err(object_store::Error::NotFound { .. }) => {}
                Err(e) => return Err(e.into()),
            }
        }
        Ok(())
    }
}
