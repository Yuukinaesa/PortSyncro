// components/ProtectedRoute.js
import { useState, useEffect } from 'react';
import { useRouter } from 'next/router';
import { useAuth } from '../lib/authContext';
import { secureLogger } from './../lib/security';
import { useLanguage } from '../lib/languageContext';

export default function ProtectedRoute({ children, authPage = false, dashboardPage = false }) {
  const { user, loading } = useAuth();
  const router = useRouter();
  const [isChecking, setIsChecking] = useState(true);
  const { t } = useLanguage();

  useEffect(() => {
    const checkAuth = async () => {
      if (!loading) {
        if (authPage && user) {
          router.replace('/');
          return;
        }

        if (!authPage && !user) {
          router.replace('/login');
          return;
        }

        setIsChecking(false);
      }
    };

    checkAuth();

    // Timeout jaga-jaga jika loading auth macet
    const timeoutId = setTimeout(() => {
      if (loading) {
        secureLogger.log("Auth check timed out");
        if (authPage) {
          setIsChecking(false);
        } else {
          router.replace('/login');
        }
      }
    }, 5000);

    return () => clearTimeout(timeoutId);
  }, [user, loading, router, authPage, dashboardPage]);

  if (loading || isChecking || (!authPage && !user) || (authPage && user)) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-gray-900 to-gray-800 flex items-center justify-center">
        <div className="text-center text-white">
          <div className="inline-block animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-indigo-500 mb-4"></div>
          <p>{t('loading')}</p>
        </div>
      </div>
    );
  }

  return <>{children}</>;
}