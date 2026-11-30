import { applicationDefault, initializeApp } from 'firebase-admin/app';
import {
  getFirestore,
  type CollectionReference,
  type DocumentData,
  type DocumentReference,
  type Firestore,
  type Query,
  type SetOptions
} from 'firebase-admin/firestore';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { db as sqliteDb, backupDatabase, uploadsDir } from './db.ts';
import { hashPassword } from './auth.ts';

// Load config
const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
let firebaseConfig: { projectId?: string; firestoreDatabaseId?: string } = {};
try {
  firebaseConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
} catch (e) {
  if (!process.env.FIREBASE_PROJECT_ID && !process.env.GOOGLE_CLOUD_PROJECT) {
    console.warn('[Firestore Service] Set FIREBASE_PROJECT_ID or GOOGLE_CLOUD_PROJECT when firebase-applet-config.json is unavailable.');
  }
}

const projectId = process.env.FIREBASE_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || firebaseConfig.projectId;
const firestoreDatabaseId = process.env.FIRESTORE_DATABASE_ID || firebaseConfig.firestoreDatabaseId || '(default)';
const firebaseCredential = applicationDefault();
const firebaseApp = initializeApp({
  credential: firebaseCredential,
  ...(projectId ? { projectId } : {})
}, 'friends-laundry-server');
export const firestore = getFirestore(firebaseApp, firestoreDatabaseId);

let firestoreCredentialsAvailable = true;

function getLocalAdcCredentialsPath(): string | null {
  const explicitPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const credentialsPath = explicitPath
    ? path.resolve(explicitPath)
    : path.join(
      process.env.CLOUDSDK_CONFIG ||
        (process.env.APPDATA
          ? path.join(process.env.APPDATA, 'gcloud')
          : path.join(os.homedir(), '.config', 'gcloud')),
      'application_default_credentials.json'
    );

  return fs.existsSync(credentialsPath) ? credentialsPath : null;
}

export async function checkLocalFirestoreCredentials(): Promise<boolean> {
  const credentialsPath = getLocalAdcCredentialsPath();
  if (!credentialsPath) {
    firestoreCredentialsAvailable = false;
    console.warn(
      '[Cloud Firestore] ADC credentials are unavailable. Using local SQLite; Firestore restore and sync are paused, and queued changes will be retained.'
    );
    return false;
  }

  try {
    await firebaseCredential.getAccessToken();
    firestoreCredentialsAvailable = true;
    return true;
  } catch (error) {
    firestoreCredentialsAvailable = false;
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      '[Cloud Firestore] ADC credentials could not be used. Using local SQLite; Firestore restore and sync are paused, and queued changes will be retained:',
      message
    );
    return false;
  }
}

function assertFirestoreCredentialsAvailable() {
  if (!firestoreCredentialsAvailable) {
    throw new Error('Firestore sync is paused because Application Default Credentials are unavailable.');
  }
}

function collection(store: Firestore, collectionName: string): CollectionReference {
  return store.collection(collectionName);
}

function doc(store: Firestore, collectionName: string, documentId: string): DocumentReference {
  return store.collection(collectionName).doc(documentId);
}

function setDoc(
  reference: DocumentReference,
  data: DocumentData,
  options?: SetOptions
) {
  assertFirestoreCredentialsAvailable();
  return options ? reference.set(data, options) : reference.set(data);
}

function getDocs(reference: Query) {
  assertFirestoreCredentialsAvailable();
  return reference.get();
}

function deleteDoc(reference: DocumentReference) {
  assertFirestoreCredentialsAvailable();
  return reference.delete();
}

let lastSyncTimestamp: string | null = null;
let isFirestoreQuotaExhausted = false;
let quotaExhaustedResetTime = 0;
let cloudSyncTimer: NodeJS.Timeout | null = null;
let isRetryingCloudSync = false;
const cloudSyncTails = new Map<string, Promise<void>>();

export function checkQuotaState(): boolean {
  if (isFirestoreQuotaExhausted) {
    if (Date.now() > quotaExhaustedResetTime) {
      isFirestoreQuotaExhausted = false;
      return true;
    }
    return false;
  }
  return true;
}

export function handleQuotaError(err: any) {
  const errMsg = err?.message || String(err);
  if (errMsg.includes('RESOURCE_EXHAUSTED') || errMsg.includes('Quota limit exceeded') || err?.code === 8 || err?.code === 'resource-exhausted') {
    isFirestoreQuotaExhausted = true;
    quotaExhaustedResetTime = Date.now() + 30 * 60 * 1000; // back off for 30 minutes
    console.warn('[Cloud Firestore] Free daily write quota reached. Local SQLite WAL is securely persisting all data.');
  }
}

// Helper to sanitize document ID
function sanitizeId(id: string): string {
  return String(id).replace(/[^a-zA-Z0-9_\-]/g, '_');
}

type CloudEntityType =
  | 'order'
  | 'customer'
  | 'payment'
  | 'delivery_boy'
  | 'category'
  | 'app_setting'
  | 'shop'
  | 'settlement'
  | 'whatsapp_log'
  | 'audit_log';
type CloudOperation = 'upsert' | 'delete';

function enqueueCloudSync(
  entityType: CloudEntityType,
  entityId: string,
  operation: CloudOperation = 'upsert',
  preserveRetrySchedule = false
) {
  const now = new Date().toISOString();
  const syncVersion = `${now}:${crypto.randomUUID()}`;
  sqliteDb.prepare(`
    INSERT INTO cloud_sync_queue (id, entity_type, entity_id, operation, next_attempt_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(entity_type, entity_id) DO UPDATE SET
      attempts = CASE WHEN cloud_sync_queue.operation = excluded.operation
        THEN cloud_sync_queue.attempts ELSE 0 END,
      next_attempt_at = CASE
        WHEN cloud_sync_queue.operation = excluded.operation AND ? = 1
        THEN cloud_sync_queue.next_attempt_at ELSE excluded.next_attempt_at END,
      last_error = CASE
        WHEN cloud_sync_queue.operation = excluded.operation AND ? = 1
        THEN cloud_sync_queue.last_error ELSE NULL END,
      operation = excluded.operation,
      updated_at = excluded.updated_at
  `).run(
    `${entityType}:${entityId}`,
    entityType,
    entityId,
    operation,
    now,
    now,
    syncVersion,
    preserveRetrySchedule ? 1 : 0,
    preserveRetrySchedule ? 1 : 0
  );
  return syncVersion;
}

function completeCloudSync(
  entityType: CloudEntityType,
  entityId: string,
  operation?: CloudOperation,
  syncVersion?: string
) {
  sqliteDb.prepare(`
    DELETE FROM cloud_sync_queue
    WHERE entity_type = ? AND entity_id = ?
      AND (? IS NULL OR operation = ?)
      AND (? IS NULL OR updated_at = ?)
  `).run(
    entityType,
    entityId,
    operation || null,
    operation || null,
    syncVersion || null,
    syncVersion || null
  );
}

function hasPendingCloudSync(entityType: CloudEntityType, entityId: string): boolean {
  return Boolean(sqliteDb.prepare(`
    SELECT 1 FROM cloud_sync_queue WHERE entity_type = ? AND entity_id = ?
  `).get(entityType, entityId));
}

function hasPendingCloudDelete(entityType: CloudEntityType, entityId: string): boolean {
  return Boolean(sqliteDb.prepare(`
    SELECT 1 FROM cloud_sync_queue
    WHERE entity_type = ? AND entity_id = ? AND operation = 'delete'
  `).get(entityType, entityId));
}

function recordCloudSyncFailure(
  entityType: CloudEntityType,
  entityId: string,
  error: unknown,
  operation?: CloudOperation,
  syncVersion?: string
) {
  if (!firestoreCredentialsAvailable) return;

  const row = sqliteDb.prepare(`
    SELECT attempts FROM cloud_sync_queue
    WHERE entity_type = ? AND entity_id = ?
      AND (? IS NULL OR operation = ?)
      AND (? IS NULL OR updated_at = ?)
  `).get(
    entityType,
    entityId,
    operation || null,
    operation || null,
    syncVersion || null,
    syncVersion || null
  ) as { attempts: number } | undefined;
  if (!row) return;
  const attempts = (row?.attempts || 0) + 1;
  const delayMs = Math.min(30_000 * (2 ** Math.min(attempts - 1, 6)), 30 * 60_000);
  const now = new Date().toISOString();
  const nextAttemptAt = new Date(Date.now() + delayMs).toISOString();
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
  sqliteDb.prepare(`
    UPDATE cloud_sync_queue
    SET attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ?
    WHERE entity_type = ? AND entity_id = ?
      AND (? IS NULL OR operation = ?)
      AND (? IS NULL OR updated_at = ?)
  `).run(
    attempts,
    nextAttemptAt,
    message,
    now,
    entityType,
    entityId,
    operation || null,
    operation || null,
    syncVersion || null,
    syncVersion || null
  );
}

function serializeCloudSync<T>(entityType: CloudEntityType, entityId: string, sync: () => Promise<T>): Promise<T> {
  const key = `${entityType}:${entityId}`;
  const previous = cloudSyncTails.get(key) || Promise.resolve();
  const current = previous.then(sync);
  const tail = current.then(() => undefined, () => undefined);
  cloudSyncTails.set(key, tail);
  void tail.then(() => {
    if (cloudSyncTails.get(key) === tail) cloudSyncTails.delete(key);
  });
  return current;
}

/**
 * Sync an individual order and its items/invoice to Cloud Firestore
 */
export async function syncOrderToCloud(orderId: string): Promise<boolean> {
  return serializeCloudSync('order', orderId, () => syncOrderToCloudNow(orderId));
}

async function syncOrderToCloudNow(orderId: string): Promise<boolean> {
  const order = sqliteDb.prepare(`
      SELECT o.*, c.name as customer_name, c.mobile as customer_mobile, s.name as shop_name
      FROM orders o
      LEFT JOIN customers c ON c.id = o.customer_id
      LEFT JOIN shops s ON s.id = o.shop_id
      WHERE o.id = ?
    `).get(orderId) as any;

  if (!order) return syncOrderDeleteToCloudNow(orderId);

  const syncVersion = enqueueCloudSync('order', orderId, 'upsert');
  if (!checkQuotaState()) {
    recordCloudSyncFailure('order', orderId, 'Firestore quota backoff is active', 'upsert', syncVersion);
    return false;
  }

  try {

    const items = sqliteDb.prepare('SELECT * FROM order_items WHERE order_id = ?').all(orderId) as any[];
    const invoice = sqliteDb.prepare('SELECT * FROM invoices WHERE order_id = ?').get(orderId) as any;
    const photos = sqliteDb.prepare('SELECT * FROM order_photos WHERE order_id = ?').all(orderId) as any[];
    const statusHistory = sqliteDb.prepare('SELECT * FROM order_status_history WHERE order_id = ? ORDER BY created_at ASC').all(orderId) as any[];
    const assignmentHistory = sqliteDb.prepare('SELECT * FROM assignment_history WHERE order_id = ? ORDER BY assigned_at ASC').all(orderId) as any[];

    let photoUrls: string[] = [];
    if (order.pickup_photos) {
      try {
        const parsed = JSON.parse(order.pickup_photos);
        if (Array.isArray(parsed)) photoUrls = parsed;
      } catch {
        photoUrls = [order.pickup_photos];
      }
    }
    if (photos.length > 0) {
      photoUrls = [...new Set([...photoUrls, ...photos.map(p => p.file_url)])];
    }

    const payload: any = {
      id: order.id,
      order_number: order.order_number,
      shop_id: order.shop_id,
      shop_name: order.shop_name || 'Friends Laundry',
      customer_id: order.customer_id,
      customer_name: order.customer_name || '',
      customer_mobile: order.customer_mobile || '',
      pickup_address: order.pickup_address || '',
      delivery_address: order.delivery_address || order.pickup_address || '',
      area: order.area || 'Pune',
      pickup_date: order.pickup_date,
      pickup_time_slot: order.pickup_time_slot || null,
      assigned_delivery_boy_id: order.assigned_delivery_boy_id || null,
      assigned_at: order.assigned_at || null,
      assigned_by_user_id: order.assigned_by_user_id || null,
      delivery_boy_name: order.delivery_boy_name || null,
      status: order.status,
      order_type: order.order_type || 'pickup',
      special_instructions: order.special_instructions || null,
      subtotal: Number(order.subtotal) || 0,
      delivery_charge: Number(order.delivery_charge) || 0,
      tax_amount: Number(order.tax_amount) || 0,
      discount_amount: Number(order.discount_amount) || 0,
      final_total: Number(order.final_total) || 0,
      amount_paid: Number(order.amount_paid) || 0,
      outstanding_amount: Number(order.outstanding_amount) || 0,
      payment_status: order.payment_status || 'unpaid',
      delivery_type: order.delivery_type || 'normal',
      expected_payment_date: order.expected_payment_date || null,
      credit_notes: order.credit_notes || null,
      pickup_weight_kg: Number(order.pickup_weight_kg) || 0,
      pickup_weight_grams: Number(order.pickup_weight_grams) || 0,
      pickup_weight_total_grams: Number(order.pickup_weight_total_grams) || 0,
      pickup_weight_rate: Number(order.pickup_weight_rate) || 0,
      pickup_photos: photoUrls,
      photo_records: photos.map(photo => ({
        id: photo.id,
        photo_type: photo.photo_type,
        file_url: photo.file_url,
        uploaded_by_user_id: photo.uploaded_by_user_id,
        created_at: photo.created_at,
        caption: photo.caption || null
      })),
      pickup_proof_notes: order.pickup_proof_notes || null,
      clothes_summary: order.clothes_summary || null,
      iron_count: Number(order.iron_count) || 0,
      dryclean_count: Number(order.dryclean_count) || 0,
      wash_count: Number(order.wash_count) || 0,
      total_pieces: Number(order.total_pieces) || 0,
      invoice_id: invoice?.id || null,
      items: items.map(it => ({
        id: it.id,
        item_name: it.item_name,
        category_id: it.category_id || null,
        quantity: it.quantity,
        rate: it.rate,
        line_total: it.line_total,
        notes: it.notes || null,
        unit: it.unit || 'piece',
        weight_kg: it.weight_kg || null,
        weight_display: it.weight_display || null,
        weight_grams_total: it.weight_grams_total || 0,
        sq_ft: it.sq_ft || null,
        sq_ft_length: it.sq_ft_length || null,
        sq_ft_width: it.sq_ft_width || null
      })),
      status_history: statusHistory.map(entry => ({
        id: entry.id,
        status: entry.status,
        changed_by_user_id: entry.changed_by_user_id || null,
        notes: entry.notes || null,
        created_at: entry.created_at
      })),
      assignment_history: assignmentHistory.map(entry => ({
        id: entry.id,
        delivery_boy_id: entry.delivery_boy_id,
        assigned_by_user_id: entry.assigned_by_user_id || null,
        stage: entry.stage || null,
        assigned_at: entry.assigned_at,
        notes: entry.notes || null
      })),
      invoice_number: invoice?.invoice_number || null,
      created_at: order.created_at || new Date().toISOString(),
      updated_at: new Date().toISOString(),
      cloud_synced_at: new Date().toISOString()
    };

    const docRef = doc(firestore, 'orders', sanitizeId(order.id));
    await setDoc(docRef, payload, { merge: true });

    if (invoice) {
      await setDoc(doc(firestore, 'invoices', sanitizeId(invoice.id)), {
        ...invoice,
        cloud_synced_at: new Date().toISOString()
      }, { merge: true });
    }

    // Also sync each item to order_items collection
    for (const it of items) {
      const itemRef = doc(firestore, 'order_items', sanitizeId(it.id));
      await setDoc(itemRef, {
        id: it.id,
        order_id: order.id,
        category_id: it.category_id || null,
        item_name: it.item_name,
        quantity: it.quantity,
        rate: it.rate,
        line_total: it.line_total,
        notes: it.notes || null,
        unit: it.unit || 'piece',
        weight_kg: it.weight_kg || null,
        weight_display: it.weight_display || null,
        weight_grams_total: it.weight_grams_total || 0,
        sq_ft: it.sq_ft || null,
        sq_ft_length: it.sq_ft_length || null,
        sq_ft_width: it.sq_ft_width || null,
        updated_at: new Date().toISOString()
      }, { merge: true });
    }

    completeCloudSync('order', orderId, 'upsert', syncVersion);
    lastSyncTimestamp = new Date().toISOString();
    console.log(`[Cloud Firestore] Order ${order.order_number} (${order.id}) synced successfully.`);
    return true;
  } catch (err) {
    handleQuotaError(err);
    recordCloudSyncFailure('order', orderId, err, 'upsert', syncVersion);
    console.warn(`[Cloud Firestore] Order ${orderId} saved locally in SQLite:`, (err as any)?.message || err);
    return false;
  }
}

export function enqueueOrderDeletion(orderId: string) {
  enqueueCloudSync('order', orderId, 'delete');
}

export function syncOrderDeleteToCloud(orderId: string): Promise<boolean> {
  return serializeCloudSync('order', orderId, () => syncOrderDeleteToCloudNow(orderId));
}

async function syncOrderDeleteToCloudNow(orderId: string): Promise<boolean> {
  const syncVersion = enqueueCloudSync('order', orderId, 'delete');
  if (!checkQuotaState()) {
    recordCloudSyncFailure('order', orderId, 'Firestore quota backoff is active', 'delete', syncVersion);
    return false;
  }

  try {
    for (const collectionName of ['invoices', 'payments', 'order_items']) {
      const relatedDocs = await getDocs(
        collection(firestore, collectionName).where('order_id', '==', orderId)
      );
      for (const relatedDoc of relatedDocs.docs) {
        await deleteDoc(relatedDoc.ref);
      }
    }

    await deleteDoc(doc(firestore, 'orders', sanitizeId(orderId)));
    completeCloudSync('order', orderId, 'delete', syncVersion);
    lastSyncTimestamp = new Date().toISOString();
    console.log(`[Cloud Firestore] Order ${orderId} and related records deleted successfully.`);
    return true;
  } catch (err) {
    handleQuotaError(err);
    recordCloudSyncFailure('order', orderId, err, 'delete', syncVersion);
    console.warn(`[Cloud Firestore] Order ${orderId} deletion queued:`, (err as any)?.message || err);
    return false;
  }
}

/**
 * Sync an individual customer to Cloud Firestore
 */
export function syncCustomerToCloud(customerId: string): Promise<boolean> {
  return serializeCloudSync('customer', customerId, () => syncCustomerToCloudNow(customerId));
}

async function syncCustomerToCloudNow(customerId: string): Promise<boolean> {
  const cust = sqliteDb.prepare('SELECT * FROM customers WHERE id = ?').get(customerId) as any;
  if (!cust) return syncCustomerDeleteToCloudNow(customerId);

  const syncVersion = enqueueCloudSync('customer', customerId);
  if (!checkQuotaState()) {
    recordCloudSyncFailure('customer', customerId, 'Firestore quota backoff is active', 'upsert', syncVersion);
    return false;
  }
  try {
    const payload = {
      id: cust.id,
      shop_id: cust.shop_id || null,
      name: cust.name,
      mobile: cust.mobile,
      email: cust.email || null,
      pickup_address: cust.pickup_address,
      delivery_address: cust.delivery_address || cust.pickup_address,
      area: cust.area,
      building_name: cust.building_name || null,
      flat_number: cust.flat_number || null,
      notes: cust.notes || null,
      created_at: cust.created_at || new Date().toISOString(),
      updated_at: new Date().toISOString(),
      cloud_synced_at: new Date().toISOString()
    };

    const docRef = doc(firestore, 'customers', sanitizeId(cust.id));
    await setDoc(docRef, payload, { merge: true });
    completeCloudSync('customer', customerId, 'upsert', syncVersion);
    lastSyncTimestamp = new Date().toISOString();
    console.log(`[Cloud Firestore] Customer ${cust.name} (${cust.mobile}) synced successfully.`);
    return true;
  } catch (err) {
    handleQuotaError(err);
    recordCloudSyncFailure('customer', customerId, err, 'upsert', syncVersion);
    console.warn(`[Cloud Firestore] Customer ${customerId} saved locally in SQLite:`, (err as any)?.message || err);
    return false;
  }
}

export function enqueueCustomerUpsert(customerId: string) {
  enqueueCloudSync('customer', customerId);
}

export function enqueueCustomerDeletion(customerId: string) {
  enqueueCloudSync('customer', customerId, 'delete');
}

export function syncCustomerDeleteToCloud(customerId: string): Promise<boolean> {
  return serializeCloudSync('customer', customerId, () => syncCustomerDeleteToCloudNow(customerId));
}

async function syncCustomerDeleteToCloudNow(customerId: string): Promise<boolean> {
  const syncVersion = enqueueCloudSync('customer', customerId, 'delete');
  if (!checkQuotaState()) {
    recordCloudSyncFailure('customer', customerId, 'Firestore quota backoff is active', 'delete', syncVersion);
    return false;
  }

  try {
    await deleteDoc(doc(firestore, 'customers', sanitizeId(customerId)));
    completeCloudSync('customer', customerId, 'delete', syncVersion);
    lastSyncTimestamp = new Date().toISOString();
    console.log(`[Cloud Firestore] Customer ${customerId} deleted successfully.`);
    return true;
  } catch (err) {
    handleQuotaError(err);
    recordCloudSyncFailure('customer', customerId, err, 'delete', syncVersion);
    console.warn(`[Cloud Firestore] Customer ${customerId} deletion queued:`, (err as any)?.message || err);
    return false;
  }
}

/**
 * Sync payment transaction to Cloud Firestore
 */
export async function syncPaymentToCloud(paymentId: string): Promise<boolean> {
  enqueueCloudSync('payment', paymentId);
  if (!checkQuotaState()) {
    recordCloudSyncFailure('payment', paymentId, 'Firestore quota backoff is active');
    return false;
  }
  try {
    const pay = sqliteDb.prepare('SELECT * FROM payment_transactions WHERE id = ?').get(paymentId) as any;
    if (!pay) {
      completeCloudSync('payment', paymentId);
      return false;
    }

    const payload = {
      id: pay.id,
      order_id: pay.order_id,
      invoice_id: pay.invoice_id || null,
      customer_id: pay.customer_id,
      shop_id: pay.shop_id,
      amount: Number(pay.amount) || 0,
      payment_method: pay.payment_method,
      transaction_reference: pay.transaction_reference || null,
      collected_by_delivery_boy_id: pay.collected_by_delivery_boy_id || null,
      recorded_by_user_id: pay.recorded_by_user_id || null,
      recorded_by_name: pay.recorded_by_name || null,
      is_settled_with_shop: Number(pay.is_settled_with_shop) || 0,
      settlement_id: pay.settlement_id || null,
      is_credit_settlement: Number(pay.is_credit_settlement) || 0,
      notes: pay.notes || null,
      created_at: pay.created_at || new Date().toISOString(),
      updated_at: pay.updated_at || new Date().toISOString(),
      cloud_synced_at: new Date().toISOString()
    };

    const docRef = doc(firestore, 'payments', sanitizeId(pay.id));
    await setDoc(docRef, payload, { merge: true });
    completeCloudSync('payment', paymentId);
    lastSyncTimestamp = new Date().toISOString();
    console.log(`[Cloud Firestore] Payment ₹${pay.amount} for order ${pay.order_id} synced successfully.`);
    return true;
  } catch (err) {
    handleQuotaError(err);
    recordCloudSyncFailure('payment', paymentId, err);
    console.warn(`[Cloud Firestore] Payment ${paymentId} saved locally in SQLite:`, (err as any)?.message || err);
    return false;
  }
}

interface DeletedDeliveryBoyTombstone {
  id: string;
  email_or_phone: string;
  deleted_at: string;
}

export function getDeletedDeliveryBoysTombstones(): DeletedDeliveryBoyTombstone[] {
  try {
    const row = sqliteDb.prepare("SELECT value FROM app_settings WHERE key = 'deleted_delivery_boys'").get() as { value: string } | undefined;
    if (!row?.value) return [];
    const parsed = JSON.parse(row.value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function addDeletedDeliveryBoyTombstone(id: string, emailOrPhone: string) {
  try {
    const now = new Date().toISOString();
    const list = getDeletedDeliveryBoysTombstones().filter(
      item => item.id !== id && item.email_or_phone.toLowerCase() !== emailOrPhone.trim().toLowerCase()
    );
    list.push({ id, email_or_phone: emailOrPhone.trim(), deleted_at: now });
    const serialized = JSON.stringify(list);
    sqliteDb.prepare(`
      INSERT INTO app_settings (key, value) VALUES ('deleted_delivery_boys', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(serialized);
    syncAppSettingsToCloud('deleted_delivery_boys', serialized).catch(() => {});
  } catch (e) {
    console.warn('[Tombstone] Failed to record deleted delivery boy:', e);
  }
}

export function removeDeletedDeliveryBoyTombstone(id: string, emailOrPhone: string) {
  try {
    const list = getDeletedDeliveryBoysTombstones().filter(
      item => item.id !== id && item.email_or_phone.toLowerCase() !== emailOrPhone.trim().toLowerCase()
    );
    const serialized = JSON.stringify(list);
    sqliteDb.prepare(`
      INSERT INTO app_settings (key, value) VALUES ('deleted_delivery_boys', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(serialized);
    syncAppSettingsToCloud('deleted_delivery_boys', serialized).catch(() => {});
  } catch (e) {
    console.warn('[Tombstone] Failed to clear deleted delivery boy:', e);
  }
}

/**
 * Sync individual delivery boy account to Cloud Firestore (preserves password hash, salt & branch attachment)
 */
export async function syncDeliveryBoyToCloud(boyId: string): Promise<boolean> {
  enqueueCloudSync('delivery_boy', boyId);
  if (!checkQuotaState()) {
    recordCloudSyncFailure('delivery_boy', boyId, 'Firestore quota backoff is active');
    return false;
  }
  try {
    const boy = sqliteDb.prepare(`
      SELECT u.id, u.name, u.email_or_phone, u.password_hash, u.salt, u.role, u.shop_id, u.service_area_id,
             u.status, COALESCE(u.is_deleted, 0) as is_deleted, u.is_online, u.is_busy, u.created_at, u.updated_at,
             a.name as area_name, s.name as shop_name
      FROM users u
      LEFT JOIN service_areas a ON a.id = u.service_area_id
      LEFT JOIN shops s ON s.id = u.shop_id
      WHERE u.id = ? AND u.role = 'delivery'
    `).get(boyId) as any;

    if (!boy) {
      completeCloudSync('delivery_boy', boyId);
      return false;
    }

    const payload = {
      id: boy.id,
      name: boy.name,
      email_or_phone: boy.email_or_phone,
      password_hash: boy.password_hash,
      salt: boy.salt,
      role: 'delivery',
      shop_id: boy.shop_id || null,
      shop_name: boy.shop_name || null,
      service_area_id: boy.service_area_id || null,
      area_name: boy.area_name || null,
      status: boy.status || 'active',
      is_deleted: boy.status === 'deleted' || Number(boy.is_deleted) === 1 ? 1 : 0,
      is_online: Number(boy.is_online) || 0,
      is_busy: Number(boy.is_busy) || 0,
      created_at: boy.created_at || new Date().toISOString(),
      updated_at: boy.updated_at || new Date().toISOString(),
      cloud_synced_at: new Date().toISOString()
    };

    const docRef = doc(firestore, 'delivery_boys', sanitizeId(boy.id));
    await setDoc(docRef, payload, { merge: true });
    completeCloudSync('delivery_boy', boyId);
    lastSyncTimestamp = new Date().toISOString();
    console.log(`[Cloud Firestore] Delivery Boy ${boy.name} (${boy.email_or_phone}) synced successfully.`);
    return true;
  } catch (err) {
    handleQuotaError(err);
    recordCloudSyncFailure('delivery_boy', boyId, err);
    console.warn(`[Cloud Firestore] Delivery boy ${boyId} saved locally in SQLite:`, (err as any)?.message || err);
    return false;
  }
}

/**
 * Remove delivery boy document(s) from Cloud Firestore on hard delete
 */
export async function syncDeliveryBoyDeleteToCloud(boyId: string, phone?: string): Promise<boolean> {
  enqueueCloudSync('delivery_boy', boyId, 'delete');
  if (!checkQuotaState()) {
    recordCloudSyncFailure('delivery_boy', boyId, 'Firestore quota backoff is active');
    return false;
  }
  try {
    const docRef = doc(firestore, 'delivery_boys', sanitizeId(boyId));
    await deleteDoc(docRef);

    // Also remove any legacy duplicate docs in Firestore matching the same phone/ID
    if (phone) {
      const normalized = phone.trim().toLowerCase();
      const snap = await getDocs(collection(firestore, 'delivery_boys'));
      for (const d of snap.docs) {
        const data = d.data() as any;
        if (d.id === sanitizeId(boyId) || data.id === boyId || String(data.email_or_phone || '').trim().toLowerCase() === normalized) {
          await deleteDoc(doc(firestore, 'delivery_boys', d.id));
        }
      }
    }

    completeCloudSync('delivery_boy', boyId);
    console.log(`[Cloud Firestore] Delivery Boy ${boyId} removed from Firestore.`);
    return true;
  } catch (err) {
    handleQuotaError(err);
    recordCloudSyncFailure('delivery_boy', boyId, err);
    return false;
  }
}

/**
 * Sync individual clothing category to Cloud Firestore (Guarantees customized rates stick)
 */
export async function syncCategoryToCloud(categoryId: string): Promise<boolean> {
  enqueueCloudSync('category', categoryId);
  if (!checkQuotaState()) {
    recordCloudSyncFailure('category', categoryId, 'Firestore quota backoff is active');
    return false;
  }
  try {
    const cat = sqliteDb.prepare('SELECT * FROM clothing_categories WHERE id = ?').get(categoryId) as any;
    if (!cat) {
      completeCloudSync('category', categoryId);
      return false;
    }

    const payload = {
      id: cat.id,
      name: cat.name,
      name_mr: cat.name_mr || null,
      default_rate: Number(cat.default_rate) || 0,
      unit: cat.unit || 'piece',
      is_active: Number(cat.is_active) || 1,
      sort_order: Number(cat.sort_order) || 0,
      created_at: cat.created_at || new Date().toISOString(),
      updated_at: cat.updated_at || new Date().toISOString()
    };

    const docRef = doc(firestore, 'clothing_categories', sanitizeId(cat.id));
    await setDoc(docRef, payload, { merge: true });
    completeCloudSync('category', categoryId);
    lastSyncTimestamp = new Date().toISOString();
    console.log(`[Cloud Firestore] Clothing Category ${cat.name} (₹${cat.default_rate}) synced successfully.`);
    return true;
  } catch (err) {
    handleQuotaError(err);
    recordCloudSyncFailure('category', categoryId, err);
    console.warn(`[Cloud Firestore] Category ${categoryId} sync notice:`, (err as any)?.message || err);
    return false;
  }
}

/**
 * Remove clothing category from Cloud Firestore
 */
export async function syncCategoryDeleteToCloud(categoryId: string): Promise<boolean> {
  enqueueCloudSync('category', categoryId, 'delete');
  if (!checkQuotaState()) {
    recordCloudSyncFailure('category', categoryId, 'Firestore quota backoff is active');
    return false;
  }
  try {
    const docRef = doc(firestore, 'clothing_categories', sanitizeId(categoryId));
    await deleteDoc(docRef);
    completeCloudSync('category', categoryId);
    console.log(`[Cloud Firestore] Category ${categoryId} deleted from Firestore.`);
    return true;
  } catch (err) {
    handleQuotaError(err);
    recordCloudSyncFailure('category', categoryId, err);
    return false;
  }
}

/**
 * Sync app setting (e.g. laundry logo) to Cloud Firestore
 */
export async function syncAppSettingsToCloud(key: string, value: string): Promise<boolean> {
  enqueueCloudSync('app_setting', key);
  if (!checkQuotaState()) {
    recordCloudSyncFailure('app_setting', key, 'Firestore quota backoff is active');
    return false;
  }
  try {
    const docRef = doc(firestore, 'app_settings', sanitizeId(key));
    await setDoc(docRef, { key, value, updated_at: new Date().toISOString() }, { merge: true });
    completeCloudSync('app_setting', key);
    console.log(`[Cloud Firestore] App setting '${key}' synced to Firestore.`);
    return true;
  } catch (err) {
    handleQuotaError(err);
    recordCloudSyncFailure('app_setting', key, err);
    console.warn(`[Cloud Firestore] App setting '${key}' sync deferred:`, (err as any)?.message || err);
    return false;
  }
}

/**
 * Sync an individual shop branch (including UPI ID & Payment Scanner QR) to Cloud Firestore
 */
export async function syncShopToCloud(shopId: string): Promise<boolean> {
  enqueueCloudSync('shop', shopId);
  if (!checkQuotaState()) {
    recordCloudSyncFailure('shop', shopId, 'Firestore quota backoff is active');
    return false;
  }
  try {
    const shop = sqliteDb.prepare(`
      SELECT s.*, a.name AS service_area_name
      FROM shops s
      LEFT JOIN service_areas a ON a.id = s.service_area_id
      WHERE s.id = ?
    `).get(shopId) as any;
    if (!shop) {
      completeCloudSync('shop', shopId);
      return false;
    }

    const now = new Date().toISOString();
    const payload = {
      id: shop.id,
      name: shop.name,
      code: shop.code,
      service_area_id: shop.service_area_id || null,
      service_area_name: shop.service_area_name || null,
      address: shop.address,
      phone: shop.phone,
      gst_number: shop.gst_number || null,
      upi_id: shop.upi_id || null,
      payment_qr: shop.payment_qr || null,
      updated_at: shop.updated_at || now,
      cloud_synced_at: now
    };

    const docRef = doc(firestore, 'shops', sanitizeId(shop.code || shop.id));
    await setDoc(docRef, payload, { merge: true });
    let settingsSynced = true;

    // Mirror payment_qr & upi_id into app_settings keyed by shop code so even fresh DB rehydrations preserve scanner QR
    if (shop.code) {
      const qrSynced = await syncAppSettingsToCloud(`shop_payment_qr_code_${shop.code}`, shop.payment_qr || '');
      const upiSynced = await syncAppSettingsToCloud(`shop_upi_code_${shop.code}`, shop.upi_id || '');
      settingsSynced = qrSynced && upiSynced;
    }

    if (!settingsSynced) throw new Error('Shop payment settings sync is pending');
    completeCloudSync('shop', shopId);
    lastSyncTimestamp = now;
    console.log(`[Cloud Firestore] Shop ${shop.name} (${shop.code}) synced successfully.`);
    return true;
  } catch (err) {
    handleQuotaError(err);
    recordCloudSyncFailure('shop', shopId, err);
    console.warn(`[Cloud Firestore] Shop ${shopId} saved locally in SQLite:`, (err as any)?.message || err);
    return false;
  }
}

type SimpleCloudEntity = 'settlement' | 'whatsapp_log' | 'audit_log';

const simpleCloudEntityConfig: Record<SimpleCloudEntity, { table: string; collection: string }> = {
  settlement: { table: 'shop_settlements', collection: 'shop_settlements' },
  whatsapp_log: { table: 'whatsapp_logs', collection: 'whatsapp_logs' },
  audit_log: { table: 'audit_logs', collection: 'audit_logs' }
};

async function syncSimpleRecordToCloud(
  entityType: SimpleCloudEntity,
  entityId: string
): Promise<boolean> {
  enqueueCloudSync(entityType, entityId);
  if (!checkQuotaState()) {
    recordCloudSyncFailure(entityType, entityId, 'Firestore quota backoff is active');
    return false;
  }

  const config = simpleCloudEntityConfig[entityType];
  try {
    const row = sqliteDb.prepare(`SELECT * FROM ${config.table} WHERE id = ?`).get(entityId) as
      | DocumentData
      | undefined;
    if (!row) {
      completeCloudSync(entityType, entityId);
      return false;
    }

    await setDoc(doc(firestore, config.collection, sanitizeId(entityId)), row, { merge: true });
    completeCloudSync(entityType, entityId);
    lastSyncTimestamp = new Date().toISOString();
    return true;
  } catch (err) {
    handleQuotaError(err);
    recordCloudSyncFailure(entityType, entityId, err);
    console.warn(`[Cloud Firestore] ${entityType} ${entityId} saved locally and queued for retry:`, err);
    return false;
  }
}

export function enqueueSettlementSync(settlementId: string) {
  enqueueCloudSync('settlement', settlementId);
}

export function enqueueWhatsAppLogSync(logId: string) {
  enqueueCloudSync('whatsapp_log', logId);
}

export function enqueueAuditLogSync(logId: string) {
  enqueueCloudSync('audit_log', logId);
}

export function enqueueLocalRecordsBeforeCloudRestore() {
  const deliveryBoys = sqliteDb.prepare("SELECT id FROM users WHERE role = 'delivery'").all() as { id: string }[];
  const customers = sqliteDb.prepare('SELECT id FROM customers').all() as { id: string }[];
  const orders = sqliteDb.prepare('SELECT id FROM orders').all() as { id: string }[];
  const payments = sqliteDb.prepare('SELECT id FROM payment_transactions').all() as { id: string }[];
  const settings = sqliteDb.prepare('SELECT key FROM app_settings').all() as { key: string }[];
  const settlements = sqliteDb.prepare('SELECT id FROM shop_settlements').all() as { id: string }[];
  const whatsappLogs = sqliteDb.prepare('SELECT id FROM whatsapp_logs').all() as { id: string }[];
  const auditLogs = sqliteDb.prepare('SELECT id FROM audit_logs').all() as { id: string }[];

  for (const row of deliveryBoys) enqueueCloudSync('delivery_boy', row.id, 'upsert', true);
  for (const row of customers) enqueueCloudSync('customer', row.id, 'upsert', true);
  for (const row of orders) enqueueCloudSync('order', row.id, 'upsert', true);
  for (const row of payments) enqueueCloudSync('payment', row.id, 'upsert', true);
  for (const row of settings) enqueueCloudSync('app_setting', row.key, 'upsert', true);
  for (const row of settlements) enqueueCloudSync('settlement', row.id, 'upsert', true);
  for (const row of whatsappLogs) enqueueCloudSync('whatsapp_log', row.id, 'upsert', true);
  for (const row of auditLogs) enqueueCloudSync('audit_log', row.id, 'upsert', true);
}

export function enqueueAllLocalRecordsForSync() {
  enqueueLocalRecordsBeforeCloudRestore();

  const categories = sqliteDb.prepare('SELECT id FROM clothing_categories').all() as { id: string }[];
  const shops = sqliteDb.prepare('SELECT id FROM shops').all() as { id: string }[];

  for (const row of categories) enqueueCloudSync('category', row.id, 'upsert', true);
  for (const row of shops) enqueueCloudSync('shop', row.id, 'upsert', true);
}

export async function retryPendingCloudSync(limit = 50): Promise<{
  processed: number;
  synced: number;
  failed: number;
  pending: number;
}> {
  if (!firestoreCredentialsAvailable || isRetryingCloudSync || !checkQuotaState()) {
    const pending = (sqliteDb.prepare('SELECT COUNT(*) AS count FROM cloud_sync_queue').get() as { count: number }).count;
    return { processed: 0, synced: 0, failed: 0, pending };
  }

  isRetryingCloudSync = true;
  let processed = 0;
  let synced = 0;
  let failed = 0;
  try {
    const dueRows = sqliteDb.prepare(`
      SELECT entity_type, entity_id, operation
      FROM cloud_sync_queue
      WHERE next_attempt_at <= ?
      ORDER BY created_at ASC
      LIMIT ?
    `).all(new Date().toISOString(), limit) as {
      entity_type: CloudEntityType;
      entity_id: string;
      operation: CloudOperation;
    }[];

    for (const row of dueRows) {
      processed++;
      let success = false;
      try {
        if (row.operation === 'delete') {
          success = row.entity_type === 'customer'
            ? await syncCustomerDeleteToCloud(row.entity_id)
            : row.entity_type === 'order'
              ? await syncOrderDeleteToCloud(row.entity_id)
            : row.entity_type === 'delivery_boy'
            ? await syncDeliveryBoyDeleteToCloud(row.entity_id)
            : row.entity_type === 'category'
              ? await syncCategoryDeleteToCloud(row.entity_id)
              : false;
        } else {
          switch (row.entity_type) {
            case 'order': success = await syncOrderToCloud(row.entity_id); break;
            case 'customer': success = await syncCustomerToCloud(row.entity_id); break;
            case 'payment': success = await syncPaymentToCloud(row.entity_id); break;
            case 'delivery_boy': success = await syncDeliveryBoyToCloud(row.entity_id); break;
            case 'category': success = await syncCategoryToCloud(row.entity_id); break;
            case 'shop': success = await syncShopToCloud(row.entity_id); break;
            case 'settlement': success = await syncSimpleRecordToCloud('settlement', row.entity_id); break;
            case 'whatsapp_log': success = await syncSimpleRecordToCloud('whatsapp_log', row.entity_id); break;
            case 'audit_log': success = await syncSimpleRecordToCloud('audit_log', row.entity_id); break;
            case 'app_setting': {
              const setting = sqliteDb.prepare('SELECT value FROM app_settings WHERE key = ?')
                .get(row.entity_id) as { value: string } | undefined;
              if (!setting) {
                completeCloudSync('app_setting', row.entity_id);
                success = true;
              } else {
                success = await syncAppSettingsToCloud(row.entity_id, setting.value);
              }
              break;
            }
          }
        }
      } catch (err) {
        recordCloudSyncFailure(row.entity_type, row.entity_id, err);
        console.error(`[Cloud Firestore] Retry failed for ${row.entity_type} ${row.entity_id}:`, err);
      }

      if (success) synced++;
      else failed++;
    }
  } finally {
    isRetryingCloudSync = false;
  }

  const pending = (sqliteDb.prepare('SELECT COUNT(*) AS count FROM cloud_sync_queue').get() as { count: number }).count;
  return { processed, synced, failed, pending };
}

export function startCloudSyncWorker() {
  if (!firestoreCredentialsAvailable || cloudSyncTimer) return;
  cloudSyncTimer = setInterval(() => {
    retryPendingCloudSync().catch(err => console.error('[Cloud Firestore] Retry worker error:', err));
  }, 30_000);
  cloudSyncTimer.unref();
  retryPendingCloudSync().catch(err => console.error('[Cloud Firestore] Initial retry error:', err));
}

export function stopCloudSyncWorker() {
  if (cloudSyncTimer) clearInterval(cloudSyncTimer);
  cloudSyncTimer = null;
}

/**
 * Rehydrate all data from Cloud Firestore into SQLite (Runs on server startup and on demand)
 * This guarantees that ANY data ever saved in Firestore is preserved and restored immediately.
 */
export async function rehydrateFromFirestore(): Promise<{
  restoredDeliveryBoys: number;
  restoredCustomers: number;
  restoredOrders: number;
  restoredPayments: number;
  restoredCategories: number;
}> {
  if (!firestoreCredentialsAvailable) {
    return {
      restoredDeliveryBoys: 0,
      restoredCustomers: 0,
      restoredOrders: 0,
      restoredPayments: 0,
      restoredCategories: 0
    };
  }

  console.log('[Cloud Firestore] Starting full database rehydration check...');
  let restoredDeliveryBoys = 0;
  let restoredCustomers = 0;
  let restoredOrders = 0;
  let restoredPayments = 0;
  let restoredCategories = 0;

  try {
    // -1. REHYDRATE APP SETTINGS FIRST (loads deletion tombstones, logo & config before entity sync)
    try {
      const settingsSnap = await getDocs(collection(firestore, 'app_settings'));
      for (const docItem of settingsSnap.docs) {
        const data = docItem.data();
        const key = data.key || docItem.id;
        const value = data.value;
        if (key && value !== undefined) {
          if (hasPendingCloudSync('app_setting', key)) continue;
          if (key === 'deleted_delivery_boys') {
            // Merge cloud & local tombstones so no deletion from either side is ever lost
            let cloudList: DeletedDeliveryBoyTombstone[] = [];
            try { cloudList = JSON.parse(String(value)); } catch {}
            const localList = getDeletedDeliveryBoysTombstones();
            const mergedMap = new Map<string, DeletedDeliveryBoyTombstone>();
            for (const t of [...localList, ...(Array.isArray(cloudList) ? cloudList : [])]) {
              if (!t?.email_or_phone) continue;
              const k = t.email_or_phone.toLowerCase();
              const prev = mergedMap.get(k);
              if (!prev || new Date(t.deleted_at).getTime() > new Date(prev.deleted_at).getTime()) {
                mergedMap.set(k, t);
              }
            }
            sqliteDb.prepare(`
              INSERT INTO app_settings (key, value) VALUES (?, ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value
            `).run(key, JSON.stringify(Array.from(mergedMap.values())));
          } else {
            sqliteDb.prepare(`
              INSERT INTO app_settings (key, value) VALUES (?, ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value
            `).run(key, String(value));
          }
        }
      }
    } catch (setErr) {
      console.warn('[Cloud Firestore] App settings pre-rehydration notice:', setErr);
    }

    // Keep branch IDs stable before restoring customers and orders that reference them.
    try {
      const shopsSnap = await getDocs(collection(firestore, 'shops'));
      const hasLocalBusinessData = Boolean(
        (sqliteDb.prepare('SELECT 1 FROM customers LIMIT 1').get()) ||
        (sqliteDb.prepare('SELECT 1 FROM orders LIMIT 1').get())
      );
      for (const shopDoc of shopsSnap.docs) {
        const data = shopDoc.data() as any;
        const code = data.code || shopDoc.id;
        const area = data.service_area_name
          ? sqliteDb.prepare('SELECT id FROM service_areas WHERE name = ?').get(data.service_area_name) as { id: string } | undefined
          : undefined;
        const existing = sqliteDb.prepare('SELECT id, updated_at, service_area_id FROM shops WHERE id = ? OR code = ?')
          .get(data.id || '', code) as any;
        const cloudId = data.id || shopDoc.id;
        const idConflict = sqliteDb.prepare('SELECT id FROM shops WHERE id = ? AND code != ?')
          .get(cloudId, code) as any;
        if (existing) {
          const hasPendingShopSync = hasPendingCloudSync('shop', existing.id);
          const canRestoreCloud = !hasPendingShopSync && (!hasLocalBusinessData ||
              new Date(data.updated_at || 0).getTime() > new Date(existing.updated_at || 0).getTime());
          const nextId = !hasPendingShopSync && !hasLocalBusinessData && !idConflict ? cloudId : existing.id;
          if (canRestoreCloud || nextId !== existing.id) {
            sqliteDb.prepare(`
              UPDATE shops
              SET id = ?, name = ?, code = ?, service_area_id = ?, address = ?, phone = ?,
                  gst_number = ?, upi_id = ?, payment_qr = ?, updated_at = ?
              WHERE id = ?
            `).run(
              nextId,
              data.name || 'Friends Laundry',
              code,
              area?.id || (!hasLocalBusinessData ? existing.service_area_id : null) || data.service_area_id || null,
              data.address || '',
              data.phone || '',
              data.gst_number || null,
              data.upi_id || null,
              data.payment_qr || null,
              data.updated_at || new Date().toISOString(),
              existing.id
            );
            if (nextId !== existing.id) {
              sqliteDb.prepare('UPDATE users SET shop_id = ? WHERE shop_id = ?').run(nextId, existing.id);
              sqliteDb.prepare('UPDATE shop_settlements SET shop_id = ? WHERE shop_id = ?').run(nextId, existing.id);
            }
          }
        } else if (data.name && data.address && data.phone && !idConflict) {
          sqliteDb.prepare(`
            INSERT INTO shops (id, name, code, service_area_id, address, phone, gst_number, upi_id, payment_qr, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            cloudId,
            data.name,
            code,
            area?.id || data.service_area_id || null,
            data.address,
            data.phone,
            data.gst_number || null,
            data.upi_id || null,
            data.payment_qr || null,
            data.created_at || new Date().toISOString(),
            data.updated_at || new Date().toISOString()
          );
        }
      }
    } catch (shopErr) {
      console.warn('[Cloud Firestore] Branch ID rehydration notice:', shopErr);
    }

    // 0. REHYDRATE DELIVERY BOYS (Preserves passwords, branch attachment, and respects permanent deletions)
    try {
      const boysSnap = await getDocs(collection(firestore, 'delivery_boys'));
      const tombstones = getDeletedDeliveryBoysTombstones();

      // Sort docs so newest updated_at / created_at wins if duplicate phone numbers exist
      const boyDocs = boysSnap.docs.map(d => ({ docId: d.id, ...d.data() as any }));
      boyDocs.sort((a, b) => {
        const ta = new Date(a.updated_at || a.created_at || 0).getTime();
        const tb = new Date(b.updated_at || b.created_at || 0).getTime();
        return tb - ta;
      });

      const seenPhones = new Set<string>();

      for (const data of boyDocs) {
        const id = data.id || data.docId;
        const phone = data.email_or_phone?.trim();
        const name = data.name?.trim();
        if (!name || !phone) continue;

        const normPhone = phone.toLowerCase();
        // Skip duplicates from legacy attempts
        if (seenPhones.has(normPhone)) continue;
        seenPhones.add(normPhone);

        const cloudTime = new Date(data.updated_at || data.created_at || 0).getTime();
        const matchingTombstone = tombstones.find(
          t => t.id === id || t.email_or_phone.toLowerCase() === normPhone
        );
        const isTombstoned = Boolean(
          matchingTombstone && new Date(matchingTombstone.deleted_at).getTime() >= cloudTime
        );
        const isCloudDeleted = data.status === 'deleted' || Number(data.is_deleted) === 1 || data.is_deleted === true;

        // Check if user already exists by ID or by email_or_phone
        const existing = sqliteDb.prepare('SELECT id, role, status, is_deleted, password_hash, salt, shop_id, service_area_id, updated_at FROM users WHERE id = ? OR LOWER(email_or_phone) = LOWER(?)').get(id, phone) as any;
        if (existing && hasPendingCloudSync('delivery_boy', existing.id)) continue;
        const area = data.area_name
          ? sqliteDb.prepare('SELECT id FROM service_areas WHERE name = ?').get(data.area_name) as { id: string } | undefined
          : undefined;
        const serviceAreaId = area?.id || data.service_area_id || null;

        if (isTombstoned || isCloudDeleted) {
          // Keep the historical user row; deletion state should not erase persisted records.
          if (existing) {
            sqliteDb.prepare("UPDATE users SET status = 'deleted', is_deleted = 1, is_online = 0, is_busy = 0, updated_at = ? WHERE id = ?")
              .run(matchingTombstone?.deleted_at || data.updated_at || new Date().toISOString(), existing.id);
          }
          continue;
        }

        if (!existing) {
          // Restore saved password_hash & salt if present in Firestore; only fallback if legacy doc had none
          const creds = (data.password_hash && data.salt)
            ? { hash: data.password_hash, salt: data.salt }
            : hashPassword('delivery123');

          sqliteDb.prepare(`
            INSERT INTO users (id, name, email_or_phone, password_hash, salt, role, shop_id, service_area_id, status, is_deleted, is_online, is_busy, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, 'delivery', ?, ?, ?, 0, 0, 0, ?, ?)
          `).run(
            id,
            name,
            phone,
            creds.hash,
            creds.salt,
            data.shop_id || null,
            serviceAreaId,
            data.status || 'active',
            data.created_at || new Date().toISOString(),
            data.updated_at || new Date().toISOString()
          );
          restoredDeliveryBoys++;
        } else {
          // If locally deleted more recently, do NOT resurrect
          if ((existing.status === 'deleted' || Number(existing.is_deleted) === 1) && new Date(existing.updated_at || 0).getTime() >= cloudTime) {
            continue;
          }

          // Preserve local password unless cloud has a strictly newer password_hash & salt
          const localTime = new Date(existing.updated_at || 0).getTime();
          const shouldUpdateCreds = Boolean(data.password_hash && data.salt && cloudTime > localTime);

          if (shouldUpdateCreds) {
            sqliteDb.prepare(`
              UPDATE users
              SET name = COALESCE(?, name),
                  role = 'delivery',
                  shop_id = COALESCE(?, shop_id),
                  service_area_id = COALESCE(?, service_area_id),
                  status = COALESCE(?, status),
                  is_deleted = 0,
                  password_hash = ?,
                  salt = ?,
                  updated_at = ?
              WHERE id = ?
            `).run(
              name,
              data.shop_id || null,
              serviceAreaId,
              data.status || 'active',
              data.password_hash,
              data.salt,
              data.updated_at || new Date().toISOString(),
              existing.id
            );
          } else if (cloudTime > localTime) {
            sqliteDb.prepare(`
              UPDATE users
              SET name = COALESCE(?, name),
                  role = 'delivery',
                  shop_id = COALESCE(?, shop_id),
                  service_area_id = COALESCE(?, service_area_id),
                  status = COALESCE(?, status),
                  is_deleted = 0,
                  updated_at = ?
              WHERE id = ?
            `).run(
              name,
              data.shop_id || null,
              serviceAreaId,
              data.status || 'active',
              data.updated_at || new Date().toISOString(),
              existing.id
            );
          }
        }
      }
      console.log(`[Cloud Firestore] Delivery boys rehydrated: ${restoredDeliveryBoys} new boy(s) added to SQLite.`);
    } catch (boyErr) {
      console.warn('[Cloud Firestore] Delivery boys rehydration notice:', boyErr);
    }

    // 1. REHYDRATE CUSTOMERS
    const customersSnap = await getDocs(collection(firestore, 'customers'));
    const defaultShop = sqliteDb.prepare('SELECT id FROM shops LIMIT 1').get() as { id: string } | undefined;
    const defaultShopId = defaultShop?.id || null;

    for (const docItem of customersSnap.docs) {
      const data = docItem.data();
      const id = data.id || docItem.id;
      if (!data.name || !data.mobile) continue;

      if (hasPendingCloudDelete('customer', id)) continue;
      const existing = sqliteDb.prepare('SELECT id, updated_at FROM customers WHERE id = ? OR mobile = ?').get(id, data.mobile) as any;
      if (existing && hasPendingCloudDelete('customer', existing.id)) continue;
      if (existing && hasPendingCloudSync('customer', existing.id)) continue;
      if (!existing) {
        sqliteDb.prepare(`
          INSERT INTO customers (id, shop_id, name, mobile, email, pickup_address, delivery_address, area, building_name, flat_number, notes, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id,
          data.shop_id || defaultShopId,
          data.name,
          data.mobile,
          data.email || null,
          data.pickup_address || data.delivery_address || 'Pune',
          data.delivery_address || data.pickup_address || 'Pune',
          data.area || 'Warje',
          data.building_name || null,
          data.flat_number || null,
          data.notes || null,
          data.created_at || new Date().toISOString(),
          data.updated_at || new Date().toISOString()
        );
        restoredCustomers++;
      } else if (new Date(data.updated_at || data.created_at || 0).getTime() >
        new Date(existing.updated_at || existing.created_at || 0).getTime()) {
        sqliteDb.prepare(`
          UPDATE customers
          SET name = ?, mobile = ?, email = ?, pickup_address = ?, delivery_address = ?,
              area = ?, building_name = ?, flat_number = ?, notes = ?, shop_id = ?,
              updated_at = ?
          WHERE id = ?
        `).run(
          data.name,
          data.mobile,
          data.email || null,
          data.pickup_address || data.delivery_address || 'Pune',
          data.delivery_address || data.pickup_address || 'Pune',
          data.area || 'Warje',
          data.building_name || null,
          data.flat_number || null,
          data.notes || null,
          data.shop_id || defaultShopId,
          data.updated_at || new Date().toISOString(),
          existing.id
        );
      }
    }

    // 2. REHYDRATE ORDERS (Collision-free with safe per-record handling)
    const ordersSnap = await getDocs(collection(firestore, 'orders'));
    for (const docItem of ordersSnap.docs) {
      try {
        const data = docItem.data();
        const id = data.id || docItem.id;

        // Skip invalid/empty order documents
        if (!id || hasPendingCloudDelete('order', id) ||
          (sqliteDb.prepare('SELECT id FROM orders WHERE id = ?').get(id) && hasPendingCloudSync('order', id)) ||
          (data.final_total === 0 && !data.customer_name && !data.customer_mobile)) {
          continue;
        }

        // Resolve customer_id
        let customerId = data.customer_id;
        if (!customerId && data.customer_mobile) {
          const found = sqliteDb.prepare('SELECT id FROM customers WHERE mobile = ?').get(data.customer_mobile) as any;
          if (found) {
            customerId = found.id;
          } else {
            // Auto create customer from order
            const newCustId = crypto.randomUUID();
            sqliteDb.prepare(`
              INSERT INTO customers (id, shop_id, name, mobile, email, pickup_address, delivery_address, area, building_name, flat_number, notes, created_at, updated_at)
              VALUES (?, ?, ?, ?, NULL, ?, ?, ?, NULL, NULL, NULL, ?, ?)
            `).run(
              newCustId,
              data.shop_id || defaultShopId,
              data.customer_name || 'Valued Customer',
              data.customer_mobile,
              data.pickup_address || 'Pune',
              data.delivery_address || data.pickup_address || 'Pune',
              data.area || 'Pune',
              data.created_at || new Date().toISOString(),
              new Date().toISOString()
            );
            customerId = newCustId;
          }
        }

        if (!customerId) {
          const anyCust = sqliteDb.prepare('SELECT id FROM customers LIMIT 1').get() as any;
          customerId = anyCust?.id || null;
        }

        // Guaranteed collision-free unique order number
        let orderNumber = (data.order_number && String(data.order_number).trim()) || '';
        if (!orderNumber) {
          const countRow = sqliteDb.prepare("SELECT COUNT(*) as count FROM orders").get() as { count: number };
          orderNumber = `ORD-2026-${String(countRow.count + 1).padStart(4, '0')}`;
        }

        // Loop until guaranteed no collision with another order
        let candidateOrderNumber = orderNumber;
        let dedupAttempt = 1;
        while (true) {
          const conflict = sqliteDb.prepare('SELECT id FROM orders WHERE order_number = ?').get(candidateOrderNumber) as any;
          if (!conflict || conflict.id === id) {
            break;
          }
          candidateOrderNumber = `${orderNumber}-${id.slice(0, 4)}${dedupAttempt > 1 ? `-${dedupAttempt}` : ''}`;
          dedupAttempt++;
        }
        orderNumber = candidateOrderNumber;

        const existingOrder = sqliteDb.prepare('SELECT id, updated_at FROM orders WHERE id = ?').get(id) as any;
        const subtotal = Number(data.subtotal) || Number(data.final_total) || 0;
        const deliveryCharge = Number(data.delivery_charge) || 0;
        const discount = Number(data.discount_amount) || 0;
        const finalTotal = Number(data.final_total) || 0;
        const amountPaid = Number(data.amount_paid) || 0;
        const outstanding = Number(data.outstanding_amount) !== undefined 
          ? Number(data.outstanding_amount) 
          : Math.max(0, finalTotal - amountPaid);
        const paymentStatus = data.payment_status || (amountPaid >= finalTotal && finalTotal > 0 ? 'paid' : (amountPaid > 0 ? 'partially_paid' : 'unpaid'));
        const status = data.status || 'delivered';

        const photoJson = Array.isArray(data.pickup_photos) 
          ? JSON.stringify(data.pickup_photos) 
          : (data.pickup_photos || '[]');

        if (!existingOrder) {
          sqliteDb.prepare(`
            INSERT INTO orders (
              id, order_number, shop_id, customer_id, pickup_address, delivery_address,
              area, pickup_date, pickup_time_slot, assigned_delivery_boy_id, assigned_at,
              assigned_by_user_id, status, special_instructions, subtotal, delivery_charge,
              tax_amount, discount_amount, final_total, amount_paid, outstanding_amount,
              payment_status, delivery_type, expected_payment_date,
              credit_notes, pickup_weight_kg, pickup_weight_grams, pickup_weight_total_grams,
              pickup_weight_rate, pickup_photos, pickup_proof_notes, clothes_summary,
              iron_count, dryclean_count, wash_count, total_pieces, created_at, updated_at
            ) VALUES (
              ?, ?, ?, ?, ?, ?,
              ?, ?, ?, ?, ?, ?, ?, ?,
              ?, ?, ?, ?,
              ?, ?, ?, ?, ?, ?,
              ?, ?, ?, ?,
              ?, ?, ?, ?,
              ?, ?, ?, ?, ?, ?
            )
          `).run(
            id,
            orderNumber,
            data.shop_id || defaultShopId,
            customerId,
            data.pickup_address || '',
            data.delivery_address || data.pickup_address || '',
            data.area || 'Pune',
            data.pickup_date || (data.created_at ? data.created_at.split('T')[0] : new Date().toISOString().split('T')[0]),
            data.pickup_time_slot || null,
            data.assigned_delivery_boy_id || null,
            data.assigned_at || null,
            data.assigned_by_user_id || null,
            status,
            data.special_instructions || null,
            subtotal,
            deliveryCharge,
            Number(data.tax_amount) || 0,
            discount,
            finalTotal,
            amountPaid,
            outstanding,
            paymentStatus,
            data.delivery_type || 'normal',
            data.expected_payment_date || null,
            data.credit_notes || null,
            Number(data.pickup_weight_kg) || 0,
            Number(data.pickup_weight_grams) || 0,
            Number(data.pickup_weight_total_grams) || 0,
            Number(data.pickup_weight_rate) || 0,
            photoJson,
            data.pickup_proof_notes || null,
            data.clothes_summary || null,
            Number(data.iron_count) || 0,
            Number(data.dryclean_count) || 0,
            Number(data.wash_count) || 0,
            Number(data.total_pieces) || 0,
            data.created_at || new Date().toISOString(),
            data.updated_at || new Date().toISOString()
          );
          restoredOrders++;
        } else if (!hasPendingCloudSync('order', id) &&
          new Date(data.updated_at || data.created_at || 0).getTime() >
          new Date(existingOrder.updated_at || 0).getTime()) {
          sqliteDb.prepare(`
            UPDATE orders
            SET order_number = ?, shop_id = ?, customer_id = ?, pickup_address = ?, delivery_address = ?,
                area = ?, pickup_date = ?, pickup_time_slot = ?, assigned_delivery_boy_id = ?,
                assigned_at = ?, assigned_by_user_id = ?,
                status = ?, special_instructions = ?, subtotal = ?, delivery_charge = ?, tax_amount = ?,
                discount_amount = ?, final_total = ?, amount_paid = ?, outstanding_amount = ?,
                payment_status = ?, delivery_type = ?, expected_payment_date = ?, credit_notes = ?,
                pickup_weight_kg = ?, pickup_weight_grams = ?, pickup_weight_total_grams = ?,
                pickup_weight_rate = ?, pickup_photos = ?, pickup_proof_notes = ?, clothes_summary = ?,
                iron_count = ?, dryclean_count = ?, wash_count = ?, total_pieces = ?, updated_at = ?
            WHERE id = ?
          `).run(
            orderNumber,
            data.shop_id || defaultShopId,
            customerId,
            data.pickup_address || '',
            data.delivery_address || data.pickup_address || '',
            data.area || 'Pune',
            data.pickup_date || (data.created_at ? data.created_at.split('T')[0] : new Date().toISOString().split('T')[0]),
            data.pickup_time_slot || null,
            data.assigned_delivery_boy_id || null,
            data.assigned_at || null,
            data.assigned_by_user_id || null,
            status,
            data.special_instructions || null,
            subtotal,
            deliveryCharge,
            Number(data.tax_amount) || 0,
            discount,
            finalTotal,
            amountPaid,
            outstanding,
            paymentStatus,
            data.delivery_type || 'normal',
            data.expected_payment_date || null,
            data.credit_notes || null,
            Number(data.pickup_weight_kg) || 0,
            Number(data.pickup_weight_grams) || 0,
            Number(data.pickup_weight_total_grams) || 0,
            Number(data.pickup_weight_rate) || 0,
            photoJson,
            data.pickup_proof_notes || null,
            data.clothes_summary || null,
            Number(data.iron_count) || 0,
            Number(data.dryclean_count) || 0,
            Number(data.wash_count) || 0,
            Number(data.total_pieces) || 0,
            data.updated_at || new Date().toISOString(),
            id
          );
        }

        // Ensure invoice exists in invoices table without number collision
        const existingInv = sqliteDb.prepare('SELECT id FROM invoices WHERE order_id = ?').get(id) as any;
        if (!existingInv && finalTotal > 0) {
          let invNum = data.invoice_number || `INV-${orderNumber.replace('ORD-', '')}`;
          let invAttempt = 1;
          let candidateInv = invNum;
          while (true) {
            const conflictInv = sqliteDb.prepare('SELECT id, order_id FROM invoices WHERE invoice_number = ?').get(candidateInv) as any;
            if (!conflictInv || conflictInv.order_id === id) {
              break;
            }
            candidateInv = `${invNum}-${id.slice(0, 4)}${invAttempt > 1 ? `-${invAttempt}` : ''}`;
            invAttempt++;
          }
          invNum = candidateInv;

          sqliteDb.prepare(`
            INSERT INTO invoices (
              id, invoice_number, order_id, shop_id, customer_id, date,
              subtotal, delivery_charge, tax_amount, discount_amount, final_total,
              amount_paid, outstanding_balance, payment_status, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            data.invoice_id || crypto.randomUUID(),
            invNum,
            id,
            data.shop_id || defaultShopId,
            customerId,
            data.pickup_date || (data.created_at ? data.created_at.split('T')[0] : new Date().toISOString().split('T')[0]),
            subtotal,
            deliveryCharge,
            Number(data.tax_amount) || 0,
            discount,
            finalTotal,
            amountPaid,
            outstanding,
            paymentStatus,
            data.created_at || new Date().toISOString()
          );
        } else if (existingInv && new Date(data.updated_at || data.created_at || 0).getTime() >
          new Date(existingOrder?.updated_at || 0).getTime()) {
          sqliteDb.prepare(`
            UPDATE invoices
            SET subtotal = ?, delivery_charge = ?, tax_amount = ?, discount_amount = ?, final_total = ?,
                amount_paid = ?, outstanding_balance = ?, payment_status = ?
            WHERE order_id = ?
          `).run(subtotal, deliveryCharge, Number(data.tax_amount) || 0, discount, finalTotal, amountPaid, outstanding, paymentStatus, id);
        }

        // Rehydrate items if embedded in order document
        if (Array.isArray(data.items) && data.items.length > 0) {
          for (const item of data.items) {
            const existingItem = sqliteDb.prepare('SELECT id FROM order_items WHERE id = ?').get(item.id) as any;
            if (!existingItem) {
              sqliteDb.prepare(`
                INSERT INTO order_items (id, order_id, category_id, item_name, quantity, rate, line_total, notes, unit, weight_kg, weight_display, weight_grams_total, sq_ft, sq_ft_length, sq_ft_width)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              `).run(
                item.id || crypto.randomUUID(),
                id,
                item.category_id || null,
                item.item_name || 'Clothing Item',
                item.quantity || 1,
                item.rate || 0,
                item.line_total || 0,
                item.notes || null,
                item.unit || 'piece',
                item.weight_kg || null,
                item.weight_display || null,
                Number(item.weight_grams_total) || 0,
                item.sq_ft || null,
                item.sq_ft_length || null,
                item.sq_ft_width || null
              );
            }
          }

          if (Array.isArray(data.status_history)) {
            for (const entry of data.status_history) {
              if (!entry.id || !entry.status || !entry.created_at) continue;
              sqliteDb.prepare(`
                INSERT OR IGNORE INTO order_status_history
                  (id, order_id, status, changed_by_user_id, notes, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
              `).run(
                entry.id,
                id,
                entry.status,
                entry.changed_by_user_id || null,
                entry.notes || null,
                entry.created_at
              );
            }
          }

          if (Array.isArray(data.assignment_history)) {
            for (const entry of data.assignment_history) {
              if (!entry.id || !entry.delivery_boy_id || !entry.assigned_at) continue;
              sqliteDb.prepare(`
                INSERT OR IGNORE INTO assignment_history
                  (id, order_id, delivery_boy_id, assigned_by_user_id, stage, assigned_at, notes)
                VALUES (?, ?, ?, ?, ?, ?, ?)
              `).run(
                entry.id,
                id,
                entry.delivery_boy_id,
                entry.assigned_by_user_id || null,
                entry.stage || null,
                entry.assigned_at,
                entry.notes || null
              );
            }
          }

          if (Array.isArray(data.photo_records)) {
            for (const photo of data.photo_records) {
              if (!photo.id || !photo.photo_type || !photo.file_url || !photo.uploaded_by_user_id) continue;
              sqliteDb.prepare(`
                INSERT OR IGNORE INTO order_photos
                  (id, order_id, photo_type, file_path, file_url, uploaded_by_user_id, created_at, caption)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
              `).run(
                photo.id,
                id,
                photo.photo_type,
                path.join(uploadsDir, path.basename(String(photo.file_url))),
                photo.file_url,
                photo.uploaded_by_user_id,
                photo.created_at || data.created_at || new Date().toISOString(),
                photo.caption || null
              );
            }
          }
        }
      } catch (orderErr) {
        console.warn(`[Cloud Firestore] Order rehydration skipped for document:`, orderErr);
      }
    }

    // Restore complete invoice records as well as their order-level totals.
    try {
      const invoicesSnap = await getDocs(collection(firestore, 'invoices'));
      for (const invoiceDoc of invoicesSnap.docs) {
        const data = invoiceDoc.data() as any;
        if (!data.order_id || hasPendingCloudSync('order', data.order_id)) continue;
        const order = sqliteDb.prepare('SELECT * FROM orders WHERE id = ?').get(data.order_id) as any;
        if (!order) continue;

        const invoice = sqliteDb.prepare('SELECT id FROM invoices WHERE order_id = ?').get(data.order_id) as any;
        if (!invoice) {
          let invoiceNumber = data.invoice_number || `INV-${String(data.order_id).slice(0, 8)}`;
          const collision = sqliteDb.prepare('SELECT id FROM invoices WHERE invoice_number = ?').get(invoiceNumber) as any;
          if (collision) invoiceNumber = `${invoiceNumber}-${String(data.order_id).slice(0, 4)}`;
          sqliteDb.prepare(`
            INSERT INTO invoices (
              id, invoice_number, order_id, shop_id, customer_id, date, subtotal,
              delivery_charge, tax_amount, discount_amount, final_total, amount_paid,
              outstanding_balance, payment_status, created_at, expected_payment_date,
              credit_notes, pickup_weight_display
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            data.id || invoiceDoc.id,
            invoiceNumber,
            data.order_id,
            data.shop_id || order.shop_id,
            data.customer_id || order.customer_id,
            data.date || order.pickup_date,
            Number(data.subtotal) || 0,
            Number(data.delivery_charge) || 0,
            Number(data.tax_amount) || 0,
            Number(data.discount_amount) || 0,
            Number(data.final_total) || 0,
            Number(data.amount_paid) || 0,
            Number(data.outstanding_balance) || 0,
            data.payment_status || 'unpaid',
            data.created_at || new Date().toISOString(),
            data.expected_payment_date || null,
            data.credit_notes || null,
            data.pickup_weight_display || null
          );
        } else {
          const targetInvoiceId = data.id || invoiceDoc.id;
          const idConflict = sqliteDb.prepare('SELECT id FROM invoices WHERE id = ? AND order_id != ?')
            .get(targetInvoiceId, data.order_id) as any;
          const numberConflict = data.invoice_number
            ? sqliteDb.prepare('SELECT id FROM invoices WHERE invoice_number = ? AND order_id != ?')
              .get(data.invoice_number, data.order_id)
            : null;
          const invoiceNumber = numberConflict ? null : (data.invoice_number || null);
          sqliteDb.prepare(`
            UPDATE invoices
            SET id = ?, invoice_number = COALESCE(?, invoice_number),
                shop_id = COALESCE(?, shop_id), customer_id = COALESCE(?, customer_id),
                date = COALESCE(?, date), subtotal = ?, delivery_charge = ?, tax_amount = ?,
                discount_amount = ?, final_total = ?, amount_paid = ?, outstanding_balance = ?,
                payment_status = ?, expected_payment_date = ?, credit_notes = ?, pickup_weight_display = ?
            WHERE order_id = ?
          `).run(
            idConflict ? invoice.id : targetInvoiceId,
            invoiceNumber,
            data.shop_id || order.shop_id,
            data.customer_id || order.customer_id,
            data.date || order.pickup_date,
            Number(data.subtotal) || 0,
            Number(data.delivery_charge) || 0,
            Number(data.tax_amount) || 0,
            Number(data.discount_amount) || 0,
            Number(data.final_total) || 0,
            Number(data.amount_paid) || 0,
            Number(data.outstanding_balance) || 0,
            data.payment_status || 'unpaid',
            data.expected_payment_date || null,
            data.credit_notes || null,
            data.pickup_weight_display || null,
            data.order_id
          );
          if (!idConflict && invoice.id !== targetInvoiceId) {
            sqliteDb.prepare('UPDATE payment_transactions SET invoice_id = ? WHERE order_id = ?')
              .run(targetInvoiceId, data.order_id);
          }
        }
      }
    } catch (invoiceErr) {
      console.warn('[Cloud Firestore] Invoice rehydration notice:', invoiceErr);
    }

    // 3. REHYDRATE PAYMENTS
    try {
      const paymentsSnap = await getDocs(collection(firestore, 'payments'));
      for (const docItem of paymentsSnap.docs) {
        try {
          const data = docItem.data();
          const id = data.id || docItem.id;
          if (!data.order_id || hasPendingCloudDelete('order', data.order_id)) continue;

          const existingPay = sqliteDb.prepare('SELECT id, updated_at, created_at FROM payment_transactions WHERE id = ?').get(id) as any;
          const cloudTime = new Date(data.updated_at || data.cloud_synced_at || data.created_at || 0).getTime();
          if (!existingPay && data.order_id) {
            sqliteDb.prepare(`
              INSERT INTO payment_transactions (
                id, order_id, invoice_id, customer_id, shop_id, amount, payment_method,
                transaction_reference, collected_by_delivery_boy_id, recorded_by_user_id,
                recorded_by_name, is_settled_with_shop, settlement_id, is_credit_settlement,
                notes, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              id,
              data.order_id,
              data.invoice_id || null,
              data.customer_id || '',
              data.shop_id || defaultShopId,
              Number(data.amount) || 0,
              data.payment_method || 'cash',
              data.transaction_reference || null,
              data.collected_by_delivery_boy_id || null,
              data.recorded_by_user_id || null,
              data.recorded_by_name || null,
              Number(data.is_settled_with_shop) || 0,
              data.settlement_id || null,
              Number(data.is_credit_settlement) || 0,
              data.notes || null,
              data.created_at || new Date().toISOString(),
              data.updated_at || data.cloud_synced_at || data.created_at || new Date().toISOString()
            );
            restoredPayments++;
          } else if (existingPay && cloudTime > new Date(existingPay.updated_at || existingPay.created_at || 0).getTime() &&
            !hasPendingCloudSync('payment', id)) {
            sqliteDb.prepare(`
              UPDATE payment_transactions
              SET order_id = ?, invoice_id = ?, customer_id = ?, shop_id = ?, amount = ?,
                  payment_method = ?, transaction_reference = ?, collected_by_delivery_boy_id = ?,
                  recorded_by_user_id = ?, recorded_by_name = ?, is_settled_with_shop = ?,
                  settlement_id = ?, is_credit_settlement = ?, notes = ?, updated_at = ?
              WHERE id = ?
            `).run(
              data.order_id,
              data.invoice_id || null,
              data.customer_id || '',
              data.shop_id || defaultShopId,
              Number(data.amount) || 0,
              data.payment_method || 'cash',
              data.transaction_reference || null,
              data.collected_by_delivery_boy_id || null,
              data.recorded_by_user_id || null,
              data.recorded_by_name || null,
              Number(data.is_settled_with_shop) || 0,
              data.settlement_id || null,
              Number(data.is_credit_settlement) || 0,
              data.notes || null,
              data.updated_at || data.cloud_synced_at || data.created_at || new Date().toISOString(),
              id
            );
          }
        } catch (payItemErr) {
          console.warn('[Cloud Firestore] Payment item rehydration notice:', payItemErr);
        }
      }
    } catch (payErr) {
      console.warn('[Cloud Firestore] Payments snapshot fetch notice:', payErr);
    }

    // 4. REHYDRATE CLOTHING CATEGORIES (Guarantees user customized rates & added items never reset)
    try {
      const catsSnap = await getDocs(collection(firestore, 'clothing_categories'));
      for (const docItem of catsSnap.docs) {
        const data = docItem.data();
        const id = data.id || docItem.id;
        if (!data.name) continue;

        const existing = sqliteDb.prepare('SELECT id, updated_at FROM clothing_categories WHERE id = ? OR name = ?').get(id, data.name) as any;
        if (!existing) {
          sqliteDb.prepare(`
            INSERT INTO clothing_categories (id, name, name_mr, default_rate, unit, is_active, sort_order, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            id,
            data.name,
            data.name_mr || null,
            Number(data.default_rate) || 0,
            data.unit || 'piece',
            data.is_active !== undefined ? (data.is_active ? 1 : 0) : 1,
            data.sort_order || 0,
            data.created_at || new Date().toISOString(),
            data.updated_at || data.created_at || new Date().toISOString()
          );
          restoredCategories++;
        } else if (!hasPendingCloudSync('category', existing.id) &&
          new Date(data.updated_at || data.created_at || 0).getTime() >
          new Date(existing.updated_at || 0).getTime()) {
          sqliteDb.prepare(`
            UPDATE clothing_categories
            SET name = ?, name_mr = ?, default_rate = ?, unit = ?, is_active = ?, sort_order = ?, updated_at = ?
            WHERE id = ?
          `).run(
            data.name,
            data.name_mr || null,
            Number(data.default_rate) || 0,
            data.unit || 'piece',
            data.is_active !== undefined ? (data.is_active ? 1 : 0) : 1,
            data.sort_order || 0,
            data.updated_at || data.created_at || new Date().toISOString(),
            existing.id
          );
        }
      }
      console.log(`[Cloud Firestore] Rehydrated clothing categories: ${restoredCategories} new category(ies) restored from Firestore.`);
    } catch (catErr) {
      console.warn('[Cloud Firestore] Clothing categories rehydration notice:', catErr);
    }

    // 5. REHYDRATE APP SETTINGS & SHOP PAYMENT SCANNERS
    try {
      const settingsSnap = await getDocs(collection(firestore, 'app_settings'));
      for (const docItem of settingsSnap.docs) {
        const data = docItem.data();
        const key = data.key || docItem.id;
        const value = data.value;
        if (key && value !== undefined) {
          if (hasPendingCloudSync('app_setting', key)) continue;
          sqliteDb.prepare(`
            INSERT INTO app_settings (key, value) VALUES (?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
          `).run(key, String(value));

          if (key.startsWith('shop_payment_qr_code_')) {
            const shopCode = key.replace('shop_payment_qr_code_', '');
            sqliteDb.prepare('UPDATE shops SET payment_qr = ? WHERE code = ?').run(String(value) || null, shopCode);
          } else if (key.startsWith('shop_upi_code_')) {
            const shopCode = key.replace('shop_upi_code_', '');
            if (String(value).trim()) {
              sqliteDb.prepare('UPDATE shops SET upi_id = ? WHERE code = ?').run(String(value).trim(), shopCode);
            }
          }
        }
      }
    } catch (setErr) {
      console.warn('[Cloud Firestore] App settings rehydration notice:', setErr);
    }

    // 6. REHYDRATE SHOPS (preserves branch UPI ID, Payment Scanner QR, GST & address)
    try {
      const shopsSnap = await getDocs(collection(firestore, 'shops'));
      for (const docItem of shopsSnap.docs) {
        const data = docItem.data() as any;
        const code = data.code || docItem.id;
        const existing = sqliteDb.prepare('SELECT id, updated_at, payment_qr FROM shops WHERE id = ? OR code = ?').get(data.id || '', code) as any;
        if (existing) {
          if (hasPendingCloudSync('shop', existing.id)) continue;
          const cloudTime = new Date(data.updated_at || 0).getTime();
          const localTime = new Date(existing.updated_at || 0).getTime();
          if (cloudTime > localTime || (!existing.payment_qr && data.payment_qr)) {
            sqliteDb.prepare(`
              UPDATE shops
              SET upi_id = COALESCE(?, upi_id),
                  gst_number = COALESCE(?, gst_number),
                  payment_qr = CASE WHEN ? IS NOT NULL THEN ? ELSE payment_qr END,
                  updated_at = COALESCE(?, updated_at)
              WHERE id = ?
            `).run(
              data.upi_id || null,
              data.gst_number || null,
              data.payment_qr !== undefined ? data.payment_qr : null,
              data.payment_qr !== undefined ? (data.payment_qr || null) : null,
              data.updated_at || null,
              existing.id
            );
          }
        }
      }
    } catch (shopErr) {
      console.warn('[Cloud Firestore] Shops rehydration notice:', shopErr);
    }

    // Flush WAL to disk
    backupDatabase();
    lastSyncTimestamp = new Date().toISOString();
    console.log(`[Cloud Firestore] Rehydration complete: Restored ${restoredDeliveryBoys} delivery boy(s), ${restoredCustomers} customer(s), ${restoredOrders} order(s), ${restoredPayments} payment(s), ${restoredCategories} category(ies).`);
  } catch (err) {
    console.error('[Cloud Firestore] Rehydration failed:', err);
  }

  return { restoredDeliveryBoys, restoredCustomers, restoredOrders, restoredPayments, restoredCategories };
}

/**
 * Push all local records to Cloud Firestore (bulk synchronization)
 */
export async function pushAllToFirestore(): Promise<{
  deliveryBoysSynced: number;
  ordersSynced: number;
  customersSynced: number;
  paymentsSynced: number;
  categoriesSynced: number;
}> {
  if (!firestoreCredentialsAvailable) {
    return {
      deliveryBoysSynced: 0,
      ordersSynced: 0,
      customersSynced: 0,
      paymentsSynced: 0,
      categoriesSynced: 0
    };
  }

  console.log('[Cloud Firestore] Starting full push to Cloud Firestore...');
  let deliveryBoysSynced = 0;
  let ordersSynced = 0;
  let customersSynced = 0;
  let paymentsSynced = 0;
  let categoriesSynced = 0;

  try {
    // 0. Push all active/inactive (non-deleted) delivery boys
    const boys = sqliteDb.prepare("SELECT id FROM users WHERE role = 'delivery'").all() as any[];
    for (const b of boys) {
      const ok = await syncDeliveryBoyToCloud(b.id);
      if (ok) deliveryBoysSynced++;
    }

    // 1. Push all customers
    const customers = sqliteDb.prepare('SELECT * FROM customers').all() as any[];
    for (const cust of customers) {
      const ok = await syncCustomerToCloud(cust.id);
      if (ok) customersSynced++;
    }

    // 2. Push all orders
    const orders = sqliteDb.prepare('SELECT id FROM orders').all() as any[];
    for (const ord of orders) {
      const ok = await syncOrderToCloud(ord.id);
      if (ok) ordersSynced++;
    }

    // 3. Push all payments
    const payments = sqliteDb.prepare('SELECT id FROM payment_transactions').all() as any[];
    for (const pay of payments) {
      const ok = await syncPaymentToCloud(pay.id);
      if (ok) paymentsSynced++;
    }

    // 4. Push all clothing categories
    const categories = sqliteDb.prepare('SELECT id FROM clothing_categories').all() as any[];
    for (const cat of categories) {
      const ok = await syncCategoryToCloud(cat.id);
      if (ok) categoriesSynced++;
    }

    // 5. Push app settings
    const settings = sqliteDb.prepare('SELECT * FROM app_settings').all() as any[];
    for (const s of settings) {
      await syncAppSettingsToCloud(s.key, s.value);
    }

    // 6. Push shops (including per-branch UPI & Payment Scanner QR)
    const shopsList = sqliteDb.prepare('SELECT id FROM shops').all() as any[];
    for (const sh of shopsList) {
      await syncShopToCloud(sh.id);
    }

    lastSyncTimestamp = new Date().toISOString();
    console.log(`[Cloud Firestore] Bulk push complete: ${deliveryBoysSynced} delivery boy(s), ${customersSynced} customer(s), ${ordersSynced} order(s), ${paymentsSynced} payment(s), ${categoriesSynced} category(ies).`);
  } catch (err) {
    console.error('[Cloud Firestore] Bulk push failed:', err);
  }

  return { deliveryBoysSynced, ordersSynced, customersSynced, paymentsSynced, categoriesSynced };
}

/**
 * Get current sync health status
 */
export async function getSyncStatus(): Promise<any> {
  let cloudOrdersCount = 0;
  let cloudCustomersCount = 0;
  let cloudPaymentsCount = 0;
  let cloudDeliveryBoysCount = 0;
  let isConnected = false;

  if (firestoreCredentialsAvailable) {
    try {
      const [ordersSnap, custSnap, paySnap, boysSnap] = await Promise.all([
        getDocs(collection(firestore, 'orders')),
        getDocs(collection(firestore, 'customers')),
        getDocs(collection(firestore, 'payments')),
        getDocs(collection(firestore, 'delivery_boys'))
      ]);
      cloudOrdersCount = ordersSnap.size;
      cloudCustomersCount = custSnap.size;
      cloudPaymentsCount = paySnap.size;
      cloudDeliveryBoysCount = boysSnap.docs.filter(d => {
        const data = d.data() as any;
        return data.status !== 'deleted' && Number(data.is_deleted) !== 1 && data.is_deleted !== true;
      }).length;
      isConnected = true;
    } catch (e: any) {
      console.warn('[Cloud Firestore] Health check notice:', e.message);
    }
  }

  const localOrdersCount = (sqliteDb.prepare('SELECT count(*) as c FROM orders').get() as any)?.c || 0;
  const localCustomersCount = (sqliteDb.prepare('SELECT count(*) as c FROM customers').get() as any)?.c || 0;
  const localPaymentsCount = (sqliteDb.prepare('SELECT count(*) as c FROM payment_transactions').get() as any)?.c || 0;
  const localDeliveryBoysCount = (sqliteDb.prepare("SELECT count(*) as c FROM users WHERE role = 'delivery' AND COALESCE(is_deleted, 0) = 0 AND status != 'deleted'").get() as any)?.c || 0;
  const pendingSyncCount = (sqliteDb.prepare('SELECT COUNT(*) AS c FROM cloud_sync_queue').get() as any)?.c || 0;
  const failedSyncCount = (sqliteDb.prepare('SELECT COUNT(*) AS c FROM cloud_sync_queue WHERE attempts > 0').get() as any)?.c || 0;
  const pendingSyncItems = sqliteDb.prepare(`
    SELECT entity_type AS entityType, entity_id AS entityId, operation, attempts, next_attempt_at AS nextAttemptAt, last_error AS lastError
    FROM cloud_sync_queue
    ORDER BY created_at ASC
    LIMIT 20
  `).all();

  return {
    connected: isConnected,
    databaseId: firestoreDatabaseId,
    projectId: projectId || null,
    cloudCounts: {
      deliveryBoys: cloudDeliveryBoysCount,
      orders: cloudOrdersCount,
      customers: cloudCustomersCount,
      payments: cloudPaymentsCount
    },
    localCounts: {
      deliveryBoys: localDeliveryBoysCount,
      orders: localOrdersCount,
      customers: localCustomersCount,
      payments: localPaymentsCount
    },
    pendingSyncCount,
    failedSyncCount,
    pendingSyncItems,
    lastSyncTimestamp: lastSyncTimestamp || new Date().toISOString()
  };
}
