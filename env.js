// Imported first. On Railway, a mounted Volume exposes its path as RAILWAY_VOLUME_MOUNT_PATH: use it for saved data unless DATA_DIR is set.
if (!process.env.DATA_DIR && process.env.RAILWAY_VOLUME_MOUNT_PATH) process.env.DATA_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH;
