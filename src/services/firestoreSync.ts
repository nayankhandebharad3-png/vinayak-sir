import { 
  collection, 
  doc, 
  setDoc, 
  deleteDoc, 
  getDocs, 
  query,
  limit
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../firebase.ts';
import type { Order, Customer, User, ClothingCategory, Shop } from '../types/index.ts';

// Sanitize document IDs to prevent Firestore invalid characters
function sanitizeDocId(id: string): string {
  return String(id).replace(/[^a-zA-Z0-9_\-]/g, '_');
}

let isClientQuotaExhausted = false;
let clientQuotaResetTime = 0;

function canSync(): boolean {
  if (isClientQuotaExhausted) {
    if (Date.now() > clientQuotaResetTime) {
      isClientQuotaExhausted = false;
      return true;
    }
    return false;
  }
  return true;
}

function handleClientQuotaError(err: any) {
  const msg = err?.message || String(err);
  if (msg.includes('RESOURCE_EXHAUSTED') || msg.includes('Quota limit exceeded') || err?.code === 'resource-exhausted' || err?.code === 8) {
    isClientQuotaExhausted = true;
    clientQuotaResetTime = Date.now() + 30 * 60 * 1000;
    console.warn('[Firestore] Daily free write quota reached. System is running securely on local database backend.');
  }
}

/**
 * Persist an Order record directly to Firebase Firestore
 */
export async function syncOrderToFirestore(order: Partial<Order> & { id: string }) {
  if (!canSync()) return;
  try {
    const docRef = doc(db, 'orders', sanitizeDocId(order.id));
    const payload: any = {
      id: order.id,
      order_number: order.order_number || '',
      customer_name: order.customer_name || '',
      customer_mobile: order.customer_mobile || '',
      shop_name: order.shop_name || 'Friends Laundry',
      status: order.status || 'pending',
      order_type: order.order_type || 'pickup',
      pickup_address: order.pickup_address || '',
      delivery_address: order.delivery_address || '',
      area: order.area || 'Pune',
      pickup_weight_kg: Number(order.pickup_weight_kg) || 0,
      pickup_weight_grams: Number(order.pickup_weight_grams) || 0,
      pickup_weight_total_grams: Number(order.pickup_weight_total_grams) || 0,
      pickup_weight_rate: Number(order.pickup_weight_rate) || 0,
      pickup_photos: order.pickup_photos || [],
      final_total: Number(order.final_total) || 0,
      amount_paid: Number(order.amount_paid) || 0,
      outstanding_amount: Number(order.outstanding_amount) || 0,
      payment_status: order.payment_status || 'unpaid',
      assigned_delivery_boy_id: order.assigned_delivery_boy_id || null,
      delivery_boy_name: order.delivery_boy_name || null,
      created_at: order.created_at || new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    await setDoc(docRef, payload, { merge: true });
    console.log(`[Firestore] Order ${order.id} synced successfully`);
  } catch (error) {
    handleClientQuotaError(error);
    console.warn(`[Firestore] Order ${order.id} saved to primary backend:`, (error as any)?.message || error);
  }
}

/**
 * Persist a Customer record to Firestore
 */
export async function syncCustomerToFirestore(customer: Partial<Customer> & { id: string }) {
  if (!canSync()) return;
  try {
    const docRef = doc(db, 'customers', sanitizeDocId(customer.id));
    const payload: any = {
      id: customer.id,
      name: customer.name || '',
      mobile: customer.mobile || '',
      email: customer.email || null,
      area: customer.area || 'Pune',
      pickup_address: customer.pickup_address || '',
      delivery_address: customer.delivery_address || customer.pickup_address || '',
      building_name: customer.building_name || null,
      flat_number: customer.flat_number || null,
      notes: customer.notes || null,
      created_at: customer.created_at || new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    await setDoc(docRef, payload, { merge: true });
    console.log(`[Firestore] Customer ${customer.id} synced successfully`);
  } catch (error) {
    handleClientQuotaError(error);
    console.warn(`[Firestore] Customer ${customer.id} saved to primary backend:`, (error as any)?.message || error);
  }
}

/**
 * Persist a Delivery Boy account to Firestore
 */
export async function syncDeliveryBoyToFirestore(boy: Partial<User> & { id: string }) {
  if (!canSync()) return;
  try {
    const docRef = doc(db, 'delivery_boys', sanitizeDocId(boy.id));
    const payload: any = {
      id: boy.id,
      name: boy.name || '',
      email_or_phone: boy.email_or_phone || '',
      role: 'delivery',
      shop_id: boy.shop_id || null,
      shop_name: boy.shop_name || null,
      service_area_id: boy.service_area_id || null,
      area_name: boy.area_name || null,
      status: boy.status || 'active',
      is_deleted: 0,
      is_online: Number(boy.is_online) || 0,
      is_busy: Number(boy.is_busy) || 0,
      created_at: boy.created_at || new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    await setDoc(docRef, payload, { merge: true });
    console.log(`[Firestore] Delivery boy ${boy.id} synced successfully`);
  } catch (error) {
    handleClientQuotaError(error);
    console.warn(`[Firestore] Delivery boy ${boy.id} saved to primary backend:`, (error as any)?.message || error);
  }
}

/**
 * Permanently remove a Delivery Boy document from Firestore
 */
export async function deleteDeliveryBoyFromFirestore(boyId: string) {
  if (!canSync()) return;
  try {
    const docRef = doc(db, 'delivery_boys', sanitizeDocId(boyId));
    await deleteDoc(docRef);
    console.log(`[Firestore] Delivery boy ${boyId} deleted permanently`);
  } catch (error) {
    handleClientQuotaError(error);
  }
}

/**
 * Persist a Payment transaction to Firestore
 */
export async function syncPaymentToFirestore(payment: {
  id: string;
  order_id: string;
  customer_id?: string;
  amount: number;
  payment_method: string;
  transaction_reference?: string | null;
  collected_by_delivery_boy_id?: string | null;
  created_at?: string;
}) {
  if (!canSync()) return;
  try {
    const docRef = doc(db, 'payments', sanitizeDocId(payment.id));
    const payload: any = {
      id: payment.id,
      order_id: payment.order_id,
      customer_id: payment.customer_id || '',
      amount: Number(payment.amount) || 0,
      payment_method: payment.payment_method,
      transaction_reference: payment.transaction_reference || null,
      collected_by_delivery_boy_id: payment.collected_by_delivery_boy_id || null,
      created_at: payment.created_at || new Date().toISOString()
    };
    await setDoc(docRef, payload, { merge: true });
    console.log(`[Firestore] Payment ${payment.id} synced successfully`);
  } catch (error) {
    handleClientQuotaError(error);
    console.warn(`[Firestore] Payment ${payment.id} saved to primary backend:`, (error as any)?.message || error);
  }
}

/**
 * Persist Clothing Category to Firestore
 */
export async function syncCategoryToFirestore(category: Partial<ClothingCategory> & { id: string }) {
  if (!canSync()) return;
  try {
    const docRef = doc(db, 'clothing_categories', sanitizeDocId(category.id));
    const payload: any = {
      id: category.id,
      name: category.name || '',
      name_mr: category.name_mr || '',
      default_rate: Number(category.default_rate) || 0,
      unit: category.unit || 'piece',
      is_active: category.is_active ? 1 : 0,
      sort_order: category.sort_order || 0
    };
    await setDoc(docRef, payload, { merge: true });
    console.log(`[Firestore] Category ${category.id} synced successfully`);
  } catch (error) {
    handleClientQuotaError(error);
    console.warn(`[Firestore] Category ${category.id} saved to primary backend:`, (error as any)?.message || error);
  }
}

export async function deleteCategoryFromFirestore(categoryId: string) {
  if (!canSync()) return;
  try {
    const docRef = doc(db, 'clothing_categories', sanitizeDocId(categoryId));
    await deleteDoc(docRef);
    console.log(`[Firestore] Category ${categoryId} removed`);
  } catch (error) {
    handleClientQuotaError(error);
  }
}

export async function syncSettingsToFirestore(key: string, value: string) {
  if (!canSync()) return;
  try {
    const docRef = doc(db, 'app_settings', sanitizeDocId(key));
    await setDoc(docRef, { key, value, updated_at: new Date().toISOString() }, { merge: true });
  } catch (error) {
    handleClientQuotaError(error);
  }
}

/**
 * Fetch backup records from Firestore if needed
 */
export async function fetchFirestoreOrders(): Promise<any[]> {
  try {
    const snapshot = await getDocs(query(collection(db, 'orders'), limit(100)));
    return snapshot.docs.map(d => ({ ...d.data(), id: d.id }));
  } catch (e) {
    console.warn('[Firestore] fetch orders error:', e);
    return [];
  }
}

export async function fetchFirestoreCustomers(): Promise<any[]> {
  try {
    const snapshot = await getDocs(query(collection(db, 'customers'), limit(100)));
    return snapshot.docs.map(d => ({ ...d.data(), id: d.id }));
  } catch (e) {
    console.warn('[Firestore] fetch customers error:', e);
    return [];
  }
}
