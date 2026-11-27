import React, { useState } from 'react';
import { useAuth } from '../../context/AuthContext.tsx';
import type { Shop } from '../../types/index.ts';
import { QrCode, Upload, Check, X, Trash2, IndianRupee, Store } from 'lucide-react';

interface ShopScannerModalProps {
  shop: Shop;
  onClose: () => void;
  onSaved: () => Promise<void> | void;
}

export function resizeQrImageToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!file.type.startsWith('image/')) {
      reject(new Error('Please select a valid image file (PNG, JPG, WebP)'));
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      reject(new Error('Image size must be under 10MB'));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to read image file'));
    reader.onload = (ev) => {
      const dataUrl = ev.target?.result as string;
      const img = new Image();
      img.onerror = () => reject(new Error('Invalid image format'));
      img.onload = () => {
        const maxDim = 500;
        let w = img.width;
        let h = img.height;
        if (w > maxDim || h > maxDim) {
          if (w > h) {
            h = Math.round((h * maxDim) / w);
            w = maxDim;
          } else {
            w = Math.round((w * maxDim) / h);
            h = maxDim;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(dataUrl);
          return;
        }
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/png', 0.92));
      };
      img.src = dataUrl;
    };
    reader.readAsDataURL(file);
  });
}

export const ShopScannerModal: React.FC<ShopScannerModalProps> = ({ shop, onClose, onSaved }) => {
  const { token, refreshShops } = useAuth();
  const [qrPreview, setQrPreview] = useState<string>(shop.payment_qr || '');
  const [upiId, setUpiId] = useState<string>(shop.upi_id || '');
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const compressed = await resizeQrImageToDataUrl(file);
      setQrPreview(compressed);
      setStatusMsg(null);
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err?.message || 'Failed to load QR image' });
    }
  };

  const handleSave = async () => {
    try {
      setSaving(true);
      setStatusMsg(null);
      const res = await fetch(`/api/shops/${shop.id}/payment-qr`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({
          payment_qr: qrPreview || null,
          upi_id: upiId.trim() || null
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to save payment scanner');

      await refreshShops();
      await onSaved();
      setStatusMsg({ type: 'success', text: 'Shop Payment Scanner & UPI ID saved! It will appear on all PDF bills for this branch.' });
      setTimeout(() => onClose(), 800);
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err?.message || 'Error saving payment scanner' });
    } finally {
      setSaving(false);
    }
  };

  const handleRemoveQr = async () => {
    try {
      setSaving(true);
      setStatusMsg(null);
      const res = await fetch(`/api/shops/${shop.id}/payment-qr`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({
          payment_qr: null,
          upi_id: upiId.trim() || null
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to remove scanner');
      setQrPreview('');
      await refreshShops();
      await onSaved();
      setStatusMsg({ type: 'success', text: 'Payment scanner image removed for this branch.' });
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err?.message || 'Error removing scanner' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/65 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
      <div className="bg-white rounded-3xl shadow-2xl max-w-md w-full border border-sky-100 overflow-hidden my-6">
        <div className="bg-gradient-to-r from-sky-700 to-slate-900 p-5 text-white flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-white/15 flex items-center justify-center">
              <QrCode className="w-5 h-5 text-sky-200" />
            </div>
            <div>
              <h3 className="text-base font-black tracking-tight">Shop Payment Scanner (QR)</h3>
              <p className="text-xs text-sky-200 flex items-center gap-1 mt-0.5">
                <Store className="w-3 h-3" />
                <span className="truncate max-w-[230px]">{shop.name}</span>
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-white/80 hover:text-white p-1.5 rounded-xl hover:bg-white/10"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 space-y-4 text-xs">
          {statusMsg && (
            <div
              className={`p-3 rounded-xl font-semibold flex items-center gap-2 ${
                statusMsg.type === 'success'
                  ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                  : 'bg-rose-50 text-rose-800 border border-rose-200'
              }`}
            >
              {statusMsg.type === 'success' ? (
                <Check className="w-4 h-4 shrink-0 text-emerald-600" />
              ) : (
                <X className="w-4 h-4 shrink-0 text-rose-600" />
              )}
              <span>{statusMsg.text}</span>
            </div>
          )}

          {/* QR Preview Box */}
          <div className="bg-sky-50/70 border border-sky-200 rounded-2xl p-4 flex flex-col items-center text-center space-y-2">
            <span className="text-[10px] font-black uppercase tracking-wider text-sky-800">
              Scan &amp; Pay Preview on Customer PDF Bill
            </span>
            {qrPreview ? (
              <div className="bg-white p-2.5 rounded-2xl border border-sky-200 shadow-xs">
                <img
                  src={qrPreview}
                  alt={`${shop.name} Payment QR`}
                  className="w-44 h-44 object-contain rounded-xl"
                />
              </div>
            ) : (
              <div className="w-44 h-44 rounded-2xl border-2 border-dashed border-sky-300 bg-white flex flex-col items-center justify-center p-4 text-slate-400">
                <QrCode className="w-10 h-10 text-sky-300 mb-2" />
                <span className="text-[11px] font-semibold text-slate-500">
                  No custom scanner uploaded yet
                </span>
                {upiId && (
                  <span className="text-[10px] text-sky-700 font-bold mt-1">
                    Auto UPI QR will be generated from UPI ID
                  </span>
                )}
              </div>
            )}
          </div>

          {/* Upload Scanner Input */}
          <div>
            <label className="block font-bold text-slate-800 mb-1.5">
              Upload Shop QR Scanner (PhonePe / GPay / Paytm / BharatPe)
            </label>
            <label className="border-2 border-dashed border-sky-300 hover:border-sky-500 rounded-2xl p-4 flex flex-col items-center justify-center cursor-pointer bg-sky-50/40 hover:bg-sky-50 transition-colors">
              <Upload className="w-6 h-6 text-sky-600 mb-1.5" />
              <span className="text-xs font-bold text-sky-900">
                Click to upload Payment Scanner photo
              </span>
              <span className="text-[11px] text-slate-500 mt-0.5">
                PNG / JPG / Screenshot (saved permanently for this branch)
              </span>
              <input type="file" accept="image/*" className="hidden" onChange={handleFileChange} />
            </label>
          </div>

          {/* UPI ID Input */}
          <div>
            <label className="block font-bold text-slate-800 mb-1">Branch UPI ID (Printed below QR)</label>
            <div className="relative">
              <IndianRupee className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
              <input
                type="text"
                value={upiId}
                onChange={(e) => setUpiId(e.target.value)}
                placeholder="e.g. friendslaundry@okaxis"
                className="w-full pl-8 pr-3 py-2 rounded-xl border border-slate-300 font-mono text-xs focus:ring-2 focus:ring-sky-600"
              />
            </div>
          </div>
        </div>

        <div className="p-4 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-2">
          {qrPreview ? (
            <button
              type="button"
              onClick={handleRemoveQr}
              disabled={saving}
              className="flex items-center gap-1 px-3 py-2 text-rose-600 hover:bg-rose-50 text-xs font-bold rounded-xl"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Remove QR</span>
            </button>
          ) : (
            <div />
          )}

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-800 rounded-xl"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleSave}
              disabled={saving}
              className="flex items-center gap-1.5 px-5 py-2 bg-sky-700 hover:bg-sky-800 text-white text-xs font-bold rounded-xl shadow-xs disabled:opacity-50"
            >
              <Check className="w-3.5 h-3.5" />
              <span>{saving ? 'Saving...' : 'Save Scanner & UPI'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
