import React, { useState } from 'react';
import { useAuth } from '../../context/AuthContext.tsx';
import { 
  X, 
  GitBranch, 
  CheckCircle2, 
  AlertCircle, 
  UploadCloud, 
  Key, 
  ExternalLink, 
  Download, 
  Copy, 
  Check 
} from 'lucide-react';

interface GitHubPushModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const GitHubPushModal: React.FC<GitHubPushModalProps> = ({ isOpen, onClose }) => {
  const { token, language } = useAuth();
  const [githubToken, setGithubToken] = useState<string>(() => localStorage.getItem('friends_laundry_github_pat') || '');
  const [rememberToken, setRememberToken] = useState<boolean>(true);
  const [pushing, setPushing] = useState<boolean>(false);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState<boolean>(false);

  if (!isOpen) return null;

  const handlePush = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!githubToken.trim()) {
      setErrorMsg('कृपया तुमचा GitHub Personal Access Token टाका.');
      return;
    }

    try {
      setPushing(true);
      setErrorMsg(null);
      setSuccessMsg(null);

      if (rememberToken) {
        localStorage.setItem('friends_laundry_github_pat', githubToken.trim());
      } else {
        localStorage.removeItem('friends_laundry_github_pat');
      }

      const res = await fetch('/api/admin/git-push', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ githubToken: githubToken.trim() })
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'GitHub push failed');
      }

      setSuccessMsg(data.message || 'सर्व अपडेट्स यशस्वीरीत्या GitHub वर पुश झाले!');
    } catch (err: any) {
      console.error(err);
      setErrorMsg(err.message || 'GitHub वर कोड पुश करण्यात त्रुटी आली. कृपया टोकन आणि Permissions तपासा.');
    } finally {
      setPushing(false);
    }
  };

  const copyUrl = () => {
    navigator.clipboard.writeText('https://github.com/pratikkhajinkar/Laundry_app.git');
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs overflow-y-auto">
      <div className="bg-white rounded-3xl max-w-lg w-full p-6 shadow-2xl border border-sky-100 my-8">
        {/* Header */}
        <div className="flex items-center justify-between pb-4 border-b border-slate-100">
          <div className="flex items-center gap-2.5">
            <div className="w-10 h-10 rounded-2xl bg-gradient-to-tr from-sky-600 to-sky-400 flex items-center justify-center text-white shadow-sm shadow-sky-500/20">
              <GitBranch className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-black text-slate-900 tracking-tight">
                {language === 'mr' ? 'GitHub रिपॉझिटरी सिंक' : 'GitHub Repository Sync'}
              </h3>
              <p className="text-xs text-slate-500">
                pratikkhajinkar/Laundry_app (branch: main)
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="p-2 text-slate-400 hover:text-slate-600 rounded-xl hover:bg-slate-100 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content */}
        <form onSubmit={handlePush} className="py-4 space-y-4">
          {/* Target Repo Info */}
          <div className="bg-sky-50/70 p-3.5 rounded-2xl border border-sky-100 flex items-center justify-between text-xs">
            <div className="truncate mr-2">
              <span className="text-[10px] uppercase font-black text-sky-700 tracking-wider block">Target Remote:</span>
              <span className="font-mono font-bold text-slate-800 text-[11px] truncate block">
                https://github.com/pratikkhajinkar/Laundry_app.git
              </span>
            </div>
            <button
              type="button"
              onClick={copyUrl}
              className="px-2.5 py-1 bg-white text-sky-800 font-bold rounded-lg border border-sky-200 hover:bg-sky-50 transition-colors flex items-center gap-1 shrink-0"
              title="Copy Repo URL"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copied ? 'Copied' : 'Copy'}</span>
            </button>
          </div>

          {/* Token Input */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label className="text-xs font-black text-slate-800 flex items-center gap-1">
                <Key className="w-3.5 h-3.5 text-sky-600" />
                <span>GitHub Personal Access Token (PAT):</span>
              </label>
              <a
                href="https://github.com/settings/tokens/new?scopes=repo&description=LaundryAppPush"
                target="_blank"
                rel="noreferrer"
                className="text-[11px] font-bold text-sky-600 hover:text-sky-800 flex items-center gap-0.5 hover:underline"
              >
                <span>टोकन तयार करा</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            </div>

            <input
              type="password"
              value={githubToken}
              onChange={(e) => setGithubToken(e.target.value)}
              placeholder="ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxx"
              className="w-full px-4 py-2.5 bg-slate-50 border border-slate-200 rounded-2xl text-xs font-mono font-medium text-slate-900 focus:outline-hidden focus:ring-2 focus:ring-sky-500 shadow-2xs"
            />
            <p className="text-[10px] text-slate-500">
              टोकन बनवताना <strong>'repo'</strong> (Full control of private repositories) चे टिकमार्क निवडा.
            </p>
          </div>

          {/* Remember Token Checkbox */}
          <label className="flex items-center gap-2 cursor-pointer select-none text-xs text-slate-600">
            <input
              type="checkbox"
              checked={rememberToken}
              onChange={(e) => setRememberToken(e.target.checked)}
              className="rounded-md text-sky-600 focus:ring-sky-500 h-4 w-4"
            />
            <span>पुढील वेळेसाठी हा टोकन या ब्राऊझरमध्ये लक्षात ठेवा</span>
          </label>

          {/* Status Messages */}
          {errorMsg && (
            <div className="p-3 bg-rose-50 border border-rose-200 rounded-2xl flex items-start gap-2 text-xs text-rose-800">
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <div className="leading-relaxed">{errorMsg}</div>
            </div>
          )}

          {successMsg && (
            <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-2xl flex items-start gap-2 text-xs text-emerald-800">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
              <div className="leading-relaxed font-bold">{successMsg}</div>
            </div>
          )}

          {/* Primary Push Button */}
          <button
            type="submit"
            disabled={pushing}
            className={`w-full py-3 px-4 rounded-2xl font-black text-xs text-white shadow-md flex items-center justify-center gap-2 transition-all active:scale-98 ${
              pushing
                ? 'bg-slate-400 cursor-not-allowed'
                : 'bg-gradient-to-r from-sky-600 to-sky-700 hover:from-sky-700 hover:to-sky-800 shadow-sky-600/30'
            }`}
          >
            <UploadCloud className={`w-4 h-4 ${pushing ? 'animate-bounce' : ''}`} />
            <span>{pushing ? 'GitHub वर कोड पुश करत आहे...' : '🚀 आता GitHub वर कोड पुश करा (Push to GitHub)'}</span>
          </button>
        </form>

        {/* Alternative: Direct Code Download */}
        <div className="pt-3 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500">
          <span>पर्यायी पर्याय:</span>
          <div className="flex items-center gap-2">
            <a
              href="/laundry_app_code.tar.gz"
              download="laundry_app_code.tar.gz"
              className="px-2.5 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-bold flex items-center gap-1 transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Download .tar.gz</span>
            </a>
            <a
              href="/laundry_app_latest.bundle"
              download="laundry_app_latest.bundle"
              className="px-2.5 py-1.5 bg-sky-50 hover:bg-sky-100 text-sky-800 rounded-xl font-bold flex items-center gap-1 transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Git Bundle</span>
            </a>
          </div>
        </div>
      </div>
    </div>
  );
};
