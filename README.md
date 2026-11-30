# Friends Laundry & Dry Cleaners - Laundry Flow Management System

A high-performance laundry and dry cleaning operations management application for **Friends Laundry & Dry Cleaners (फ्रेंड्स लॉन्ड्री अँड ड्राय क्लीनर्स)**. Built with React, TypeScript, Tailwind CSS, Express, SQLite WAL, and Cloud Firestore.

## 🌟 Key Features

- **Shop Branch Segregation (शॉप-वाईज ऑपरेशन्स)**:
  - Supports all 4 main branches:
    1. **Warje (Main Branch)** - Shop No. 7, Prestige Point, Atul Nagar Phase 1, Warje, Pune.
    2. **Kothrud Branch** - Shop No. 3, Swapnamandir Society, Paud Road, Kothrud, Pune.
    3. **Karve Nagar Branch** - Shop No. 12, Rahul Complex, Near Cummins College, Karve Nagar, Pune.
    4. **Bavdhan Branch** - Shop No. 5, Crystal Empire, Near Chandani Chowk, NDA Road, Bavdhan, Pune.
  - Shop-wise isolated and combined views for **Due Orders (बाकी रक्कम)**, **Orders List**, **Dashboard Metrics**, and **Customer Directory**.

- **Due Payments & Ledger Management**:
  - Full tracking of customer balances, partial cash/UPI/card collections, outstanding invoices, and printable receipts.

- **Delivery Boy Mobile Workspace**:
  - Order assignment, GPS routing, delivery confirmation, partial payment collections, real-time invoice generation, and WhatsApp billing.

- **Dual-Persistence Architecture**:
  - Local **SQLite with Write-Ahead Logging (WAL)** and full synchronous commits for durable offline-first operations.
  - A SQLite-backed sync queue retries failed Firestore writes automatically and on server startup.
  - Shops, settlements, WhatsApp logs, and audit logs are also queued for server-side Firestore sync; failed attempts remain in SQLite for retry.
  - Cloud restore starts during startup; if it is slow or unavailable, the local API starts with SQLite data and restore continues in the background.
  - Pending local changes are protected from stale cloud copies.
  - Order sync includes invoice and item data plus pickup/delivery fields and order-status/assignment history. Explicit order deletion is queued and removes its related Firestore records when connectivity returns.
  - Editing a payment recalculates the order and invoice balances from the saved transactions.

- **Responsive & Sturdy Mobile Layout**:
  - Slide-out Options Menu Drawer (`OptionsMenuDrawer`).
  - Rock-solid zero-wobble viewport (`touch-action: pan-y`, `overscroll-behavior-x: none`).
  - Fixed mobile bottom navigation.

## 🚀 Getting Started

```bash
# 1. Install dependencies
npm install

# 2. Run development server (runs on port 3000)
npm run dev

# 3. Build for production
npm run build
npm start
```

## Persistent server storage

SQLite data and uploaded photo files are stored in `./data` and `./uploads` by default. Photo metadata and URLs are included with order sync, but image bytes remain in the uploads directory; Firestore does not store those binaries. Set `SQLITE_DATA_DIR` and `UPLOADS_DIR` to durable storage paths in production. SQLite uses WAL, so its database, `-wal`, and `-shm` files must remain together on persistent local block storage; do not put `SQLITE_DATA_DIR` on Cloud Storage FUSE or another shared/network filesystem. Cloud Run's writable container filesystem is ephemeral, and this repository does not include a production volume/host configuration. A single host with a persistent local disk is required to retain SQLite as the primary database; Cloud Run needs a different persistent database architecture. Photo binaries need durable file/object storage independent of Firestore.

The server uses Firebase Admin SDK with Application Default Credentials (ADC), not a client API key, for Firestore access. In production, assign the runtime service identity least-privilege Firestore access and configure `FIREBASE_PROJECT_ID` and, when needed, `FIRESTORE_DATABASE_ID`. Never commit service-account private keys. `firestore.rules` denies client access; the server's Admin SDK bypasses those rules. Updating the local rules file does not change deployed rules until they are explicitly deployed.

The SQLite-backed sync queue retries failed Firestore writes automatically and on server startup. Firestore restore continues in the background if it is slow or unavailable. Uploaded photo bytes remain on `UPLOADS_DIR` and must have their own durable storage configuration.

### Production preparation

- **SQLite/WAL:** Use one app host (for example, a VM) with a persistent local block disk mounted at a stable path. Set `SQLITE_DATA_DIR` to a directory on that disk and keep the database, `-wal`, and `-shm` files together. Keep the service single-host; do not share the WAL database between replicas. Before starting the app, verify the disk is mounted and writable, and take tested backups/snapshots. Cloud Run has no persistent local block disk for this SQLite setup; its writable filesystem is ephemeral.
- **Photos:** The current upload routes write local files and the server serves them from `UPLOADS_DIR`. On a single VM, put that directory on durable disk. For Cloud Run or multiple app instances, use private object storage with an application-level upload/read adapter and authorized access; the adapter is not implemented yet. Do not treat Firestore as photo-byte storage.
- **Firestore identity:** Create a dedicated runtime service account and attach it to the chosen host. Use ADC; on Google Cloud, credentials are supplied by the workload identity. Grant only Firestore data-plane permissions needed by this service: `datastore.entities.get`, `datastore.entities.list`, `datastore.entities.create`, `datastore.entities.update`, and `datastore.entities.delete`. Do not grant Owner, Editor, or database/index administration for routine sync. Set `FIREBASE_PROJECT_ID`; set `FIRESTORE_DATABASE_ID` only when using a named database. For local development, use `gcloud auth application-default login` with an account authorized for a non-production test project.
- **Cloud Run alternative:** If Cloud Run is required, first migrate the primary database from SQLite to a managed database and implement durable object-storage uploads. A Cloud Storage volume mount is not a substitute for SQLite WAL storage: it uses Cloud Storage FUSE, which is not fully POSIX-compliant and does not provide same-file write locking.
