import { useState, useEffect, useCallback } from 'react';
import { sendEmailVerification } from 'firebase/auth';
import { useAuth } from '../lib/authContext';
import { useLanguage } from '../lib/languageContext';
import { FiAlertTriangle, FiMail, FiRefreshCw, FiX } from 'react-icons/fi';

export default function EmailVerificationBanner() {
  const { user } = useAuth();
  const { language } = useLanguage();
  const [sending, setSending] = useState(false);
  const [checking, setChecking] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');
  const [dismissed, setDismissed] = useState(false);
  const [verifiedNow, setVerifiedNow] = useState(false);

  const refreshVerificationStatus = useCallback(async () => {
    if (!user || user.emailVerified || verifiedNow) return;
    setChecking(true);
    try {
      await user.reload();
      if (user.emailVerified) {
        setVerifiedNow(true);
      }
    } catch {
      /* ignore transient reload errors */
    } finally {
      setChecking(false);
    }
  }, [user, verifiedNow]);

  useEffect(() => {
    setVerifiedNow(false);
  }, [user?.uid]);

  useEffect(() => {
    if (!user || user.emailVerified || verifiedNow || dismissed) return undefined;

    const handleResume = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        refreshVerificationStatus();
      }
    };

    window.addEventListener('focus', handleResume);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleResume);
    }
    return () => {
      window.removeEventListener('focus', handleResume);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleResume);
      }
    };
  }, [user, verifiedNow, dismissed, refreshVerificationStatus]);

  if (!user || user.emailVerified !== false || verifiedNow || dismissed) {
    return null;
  }

  const handleResend = async () => {
    if (sending || sent) return;
    setSending(true);
    setError('');
    try {
      await sendEmailVerification(user);
      setSent(true);
    } catch {
      setError(
        language === 'en'
          ? 'Failed to send verification email. Try again later.'
          : 'Gagal mengirim email verifikasi. Coba lagi nanti.'
      );
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      role="status"
      className="w-full bg-amber-500/15 border-b border-amber-500/30 text-amber-900 dark:text-amber-200 px-4 py-2 text-xs flex flex-wrap items-center justify-between gap-2"
    >
      <div className="flex items-center gap-2">
        <FiAlertTriangle className="shrink-0 text-amber-600 dark:text-amber-400" size={14} />
        <span>
          {language === 'en'
            ? 'Your email address is not verified yet. Please verify it to secure your account.'
            : 'Email Anda belum diverifikasi. Verifikasi email untuk menjaga keamanan akun.'}
        </span>
      </div>
      <div className="flex items-center gap-2">
        {sent ? (
          <span className="font-medium text-emerald-700 dark:text-emerald-300">
            {language === 'en' ? 'Verification email sent!' : 'Email verifikasi terkirim!'}
          </span>
        ) : (
          <button
            type="button"
            onClick={handleResend}
            disabled={sending}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-amber-600 hover:bg-amber-700 text-white font-medium transition-colors disabled:opacity-60"
          >
            <FiMail size={12} />
            {sending
              ? (language === 'en' ? 'Sending...' : 'Mengirim...')
              : (language === 'en' ? 'Send Verification' : 'Kirim Verifikasi')}
          </button>
        )}
        <button
          type="button"
          onClick={refreshVerificationStatus}
          disabled={checking}
          className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-amber-500/40 hover:bg-amber-500/20 font-medium transition-colors disabled:opacity-60"
        >
          <FiRefreshCw size={12} className={checking ? 'animate-spin' : ''} />
          {language === 'en' ? 'Check Status' : 'Cek Status'}
        </button>
        {error && <span className="text-red-600 dark:text-red-400">{error}</span>}
        <button
          type="button"
          onClick={() => setDismissed(true)}
          aria-label={language === 'en' ? 'Dismiss' : 'Tutup'}
          className="p-1 rounded hover:bg-amber-500/20 transition-colors"
        >
          <FiX size={14} />
        </button>
      </div>
    </div>
  );
}
