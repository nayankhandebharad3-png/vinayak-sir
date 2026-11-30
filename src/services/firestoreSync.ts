import { collection, getDocs, limit, query } from 'firebase/firestore';
import { db } from '../firebase.ts';

export async function fetchFirestoreOrders(): Promise<any[]> {
  try {
    const snapshot = await getDocs(query(collection(db, 'orders'), limit(100)));
    return snapshot.docs.map(document => ({ ...document.data(), id: document.id }));
  } catch (error) {
    console.warn('[Firestore] Fetch orders error:', error);
    return [];
  }
}

export async function fetchFirestoreCustomers(): Promise<any[]> {
  try {
    const snapshot = await getDocs(query(collection(db, 'customers'), limit(100)));
    return snapshot.docs.map(document => ({ ...document.data(), id: document.id }));
  } catch (error) {
    console.warn('[Firestore] Fetch customers error:', error);
    return [];
  }
}
