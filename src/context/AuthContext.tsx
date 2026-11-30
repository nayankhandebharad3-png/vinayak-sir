import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import type { User, UserRole, Shop } from '../types/index.ts';
import { translations, type Language } from '../translations/index.ts';

interface SetupStatus {
  isSetupComplete: boolean;
  hasAdmin: boolean;
  shopCount: number;
  areaCount: number;
  categoryCount: number;
}

interface AuthContextType {
  user: User | null;
  token: string | null;
  language: Language;
  setLanguage: (lang: Language) => void;
  t: (key: keyof typeof translations['en']) => string;
  setupStatus: SetupStatus | null;
  isCheckingSetup: boolean;
  shops: Shop[];
  activeShopId: string;
  activeShop: Shop | null;
  setActiveShopId: (id: string) => void;
  refreshShops: () => Promise<void>;
  login: (emailOrPhone: string, password: string, role?: UserRole) => Promise<void>;
  logout: () => Promise<void>;
  initializeSystem: (payload: { adminName: string; emailOrPhone: string; password: string; includeDefaultConfig: boolean }) => Promise<void>;
  refreshUser: () => Promise<void>;
  checkSetupStatus: () => Promise<void>;
  toggleAvailability: (isBusy: boolean) => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

async function readApiResponse(response: Response, fallbackError: string): Promise<Record<string, unknown>> {
  const responseBody = await response.text();
  let payload: unknown;

  try {
    payload = JSON.parse(responseBody);
  } catch {
    const bodyState = responseBody.trim() ? 'invalid JSON' : 'an empty response';
    throw new Error(`The server returned ${bodyState} (HTTP ${response.status}). ${fallbackError}`);
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error(`The server returned an invalid response (HTTP ${response.status}). ${fallbackError}`);
  }

  const data = payload as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(typeof data.error === 'string' && data.error.trim() ? data.error : fallbackError);
  }
  return data;
}

function isAuthUser(value: unknown): value is User {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const user = value as Record<string, unknown>;
  return typeof user.id === 'string' &&
    typeof user.name === 'string' &&
    typeof user.email_or_phone === 'string' &&
    (user.role === 'admin' || user.role === 'shop' || user.role === 'delivery') &&
    (user.shop_id === null || typeof user.shop_id === 'string') &&
    (user.service_area_id === null || typeof user.service_area_id === 'string') &&
    (user.status === 'active' || user.status === 'inactive' || user.status === 'deleted') &&
    typeof user.is_online === 'number' &&
    typeof user.is_busy === 'number' &&
    (user.last_heartbeat === null || typeof user.last_heartbeat === 'string');
}

function isSetupStatus(value: Record<string, unknown>): value is Record<string, unknown> & SetupStatus {
  return typeof value.isSetupComplete === 'boolean' &&
    typeof value.hasAdmin === 'boolean' &&
    typeof value.shopCount === 'number' &&
    typeof value.areaCount === 'number' &&
    typeof value.categoryCount === 'number';
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(() => localStorage.getItem('friends_laundry_token'));
  const [shops, setShops] = useState<Shop[]>([]);
  const [activeShopIdState, setActiveShopIdState] = useState<string>(() => localStorage.getItem('friends_laundry_active_shop_id') || '');
  const [language, setLanguageState] = useState<Language>(() => {
    localStorage.setItem('friends_laundry_lang', 'en');
    return 'en';
  });
  const [setupStatus, setSetupStatus] = useState<SetupStatus | null>(null);
  const [isCheckingSetup, setIsCheckingSetup] = useState<boolean>(true);

  const setActiveShopId = (id: string) => {
    setActiveShopIdState(id);
    localStorage.setItem('friends_laundry_active_shop_id', id);
  };

  // Keep activeShopId strictly tied to user's shop if user is shop role
  const effectiveShopId = user?.role === 'shop' && user.shop_id
    ? user.shop_id
    : activeShopIdState;

  const refreshShops = useCallback(async () => {
    if (!token) return;
    try {
      const r = await fetch('/api/shops', { headers: { Authorization: `Bearer ${token}` } });
      if (!r.ok) return;
      const d = await r.json();
      const loadedShops: Shop[] = d.shops || [];
      setShops(loadedShops);
      if (loadedShops.length > 0) {
        if (!activeShopIdState || !loadedShops.some(s => s.id === activeShopIdState)) {
          const firstId = loadedShops[0].id;
          setActiveShopIdState(firstId);
          localStorage.setItem('friends_laundry_active_shop_id', firstId);
        }
      }
    } catch (err) {
      console.error('Error loading shops in AuthProvider:', err);
    }
  }, [token, activeShopIdState]);

  // Load shops list whenever token is available
  useEffect(() => {
    refreshShops();
  }, [refreshShops]);

  const activeShop = shops.find(s => s.id === effectiveShopId) || shops[0] || null;

  const setLanguage = (lang: Language) => {
    setLanguageState('en');
    localStorage.setItem('friends_laundry_lang', 'en');
  };

  const t = useCallback((key: keyof typeof translations['en']): string => {
    const langDict = translations[language] || translations.en;
    return langDict[key] || translations.en[key] || String(key);
  }, [language]);

  const checkSetupStatus = useCallback(async () => {
    try {
      setIsCheckingSetup(true);
      const res = await fetch('/api/setup/status');
      if (res.ok) {
        const data = await readApiResponse(res, 'Failed to check setup status.');
        if (!isSetupStatus(data)) {
          throw new Error('The server returned invalid setup status data.');
        }
        setSetupStatus(data);
      }
    } catch (err) {
      console.error('Failed to check setup status:', err);
    } finally {
      setIsCheckingSetup(false);
    }
  }, []);

  const refreshUser = useCallback(async () => {
    if (!token) {
      setUser(null);
      return;
    }
    try {
      const res = await fetch('/api/auth/me', {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (res.ok) {
        const data = await res.json();
        setUser(data.user);
      } else {
        // Token expired
        setToken(null);
        setUser(null);
        localStorage.removeItem('friends_laundry_token');
      }
    } catch (err) {
      console.error('Error fetching user profile:', err);
    }
  }, [token]);

  useEffect(() => {
    checkSetupStatus();
  }, [checkSetupStatus]);

  useEffect(() => {
    if (token) {
      refreshUser();
    }
  }, [token, refreshUser]);

  // Real-time heartbeat loop: pings every 30s when user is active without failing on transient network drops
  useEffect(() => {
    if (!token || !user) return;
    let isCancelled = false;

    const sendHeartbeat = async () => {
      if (isCancelled) return;
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8000);
      try {
        const res = await fetch('/api/auth/heartbeat', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`
          },
          signal: controller.signal
        });
        if (res.status === 401 && !isCancelled) {
          setToken(null);
          setUser(null);
          localStorage.removeItem('friends_laundry_token');
        }
      } catch (err: any) {
        // Ignore transient offline, tab suspend, AbortError, and Safari "Load failed" network errors silently
        const msg = String(err?.message || '');
        if (
          err?.name === 'AbortError' ||
          err?.name === 'TypeError' ||
          msg.includes('Load failed') ||
          msg.includes('Failed to fetch')
        ) {
          return;
        }
      } finally {
        clearTimeout(timeoutId);
      }
    };

    const interval = setInterval(sendHeartbeat, 30000);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void sendHeartbeat();
      }
    };
    const handleOnline = () => {
      void sendHeartbeat();
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('online', handleOnline);

    return () => {
      isCancelled = true;
      clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('online', handleOnline);
    };
  }, [token, user]);

  const login = async (emailOrPhone: string, password: string, role?: UserRole) => {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ emailOrPhone, password, role })
    });

    const data = await readApiResponse(res, 'Login failed.');
    if (typeof data.token !== 'string' || !isAuthUser(data.user)) {
      throw new Error('The server returned an incomplete login response. Please try again.');
    }

    setToken(data.token);
    setUser(data.user);
    localStorage.setItem('friends_laundry_token', data.token);
  };

  const logout = async () => {
    if (token) {
      try {
        await fetch('/api/auth/logout', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` }
        });
      } catch (err) {
        console.error('Logout error:', err);
      }
    }
    setToken(null);
    setUser(null);
    localStorage.removeItem('friends_laundry_token');
  };

  const initializeSystem = async (payload: { adminName: string; emailOrPhone: string; password: string; includeDefaultConfig: boolean }) => {
    const res = await fetch('/api/setup/initialize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    const data = await readApiResponse(res, 'System initialization failed.');
    if (typeof data.token !== 'string' || !isAuthUser(data.user)) {
      throw new Error('The server returned an incomplete registration response. Please try again.');
    }

    setToken(data.token);
    setUser(data.user);
    localStorage.setItem('friends_laundry_token', data.token);
    await checkSetupStatus();
  };

  const toggleAvailability = async (isBusy: boolean) => {
    if (!token) return;
    const res = await fetch('/api/auth/toggle-availability', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ is_busy: isBusy })
    });
    if (res.ok) {
      setUser((prev) => prev ? { ...prev, is_busy: isBusy ? 1 : 0 } : null);
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        language,
        setLanguage,
        t,
        setupStatus,
        isCheckingSetup,
        shops,
        activeShopId: effectiveShopId,
        activeShop,
        setActiveShopId,
        refreshShops,
        login,
        logout,
        initializeSystem,
        refreshUser,
        checkSetupStatus,
        toggleAvailability
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
